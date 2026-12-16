import { createHash } from "node:crypto";
import type { VerifiedPrivateImage } from "../image/verifyPrivateImage";

export type SafetyResult = { flagged: boolean; categories: string[] };
export type PrivateImageSafetyResult = SafetyResult & { sha256: string };

export type PrivateImageReviewOptions = {
  zdrApproved: boolean;
  imageReviewApproved: boolean;
  transport: typeof fetch;
};

export interface SafetyProvider {
  moderate(text: string, signal?: AbortSignal): Promise<SafetyResult>;
}

export class MockSafetyProvider implements SafetyProvider {
  async moderate(): Promise<SafetyResult> {
    return { flagged: false, categories: [] };
  }
}

const MAX_INPUT_LENGTH = 10_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_AXIS = 2048;
const MAX_IMAGE_REQUEST_BYTES = 4 * Math.ceil(MAX_IMAGE_BYTES / 3) + MAX_REQUEST_BYTES;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_CATEGORIES = 32;
const MAX_CATEGORY_LENGTH = 64;
const REQUEST_TIMEOUT_MS = 10_000;

export class OpenAiSafetyProvider implements SafetyProvider {
  private readonly imageTransport?: typeof fetch;

  constructor(
    private readonly apiKey: string,
    private readonly model = "omni-moderation-latest",
    private readonly fetcher: typeof fetch = fetch,
    imageReview?: PrivateImageReviewOptions,
  ) {
    if (
      imageReview?.zdrApproved === true &&
      imageReview.imageReviewApproved === true &&
      typeof imageReview.transport === "function"
    ) {
      this.imageTransport = imageReview.transport;
    }
  }

  async moderate(text: string, caller?: AbortSignal): Promise<SafetyResult> {
    if (caller?.aborted) throw cancelled();
    if (
      typeof text !== "string" ||
      text.length > MAX_INPUT_LENGTH ||
      text.trim().length === 0 ||
      /[\uD800-\uDFFF]/u.test(text) ||
      text.includes("\0") ||
      this.model.length > MAX_INPUT_LENGTH
    ) {
      throw new Error("OpenAI moderation input is invalid");
    }
    const body = JSON.stringify({ model: this.model, input: text });
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
      throw new Error("OpenAI moderation input is invalid");
    }
    return this.moderateRequest(body, this.fetcher, caller);
  }

  /** Reviews a snapshot already decoded by verifyPrivateImage. */
  async moderateImage(
    image: VerifiedPrivateImage,
    caller?: AbortSignal,
  ): Promise<PrivateImageSafetyResult> {
    if (caller?.aborted) throw cancelled();
    if (!this.imageTransport) throw new Error("OpenAI moderation image review is unapproved");

    const { bytes: input, contentType, width, height, sha256 } = image ?? {};
    if (
      contentType !== "image/webp" ||
      !Buffer.isBuffer(input) ||
      input.length < 26 ||
      input.length > MAX_IMAGE_BYTES ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > MAX_IMAGE_AXIS ||
      height > MAX_IMAGE_AXIS ||
      typeof sha256 !== "string" ||
      sha256.length !== 64 ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      this.model.length > MAX_INPUT_LENGTH
    ) {
      throw new Error("OpenAI moderation image input is invalid");
    }
    const bytes = Buffer.from(input);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new Error("OpenAI moderation image input is invalid");
    }
    const body = JSON.stringify({
      model: this.model,
      input: [
        {
          type: "image_url",
          image_url: { url: `data:image/webp;base64,${bytes.toString("base64")}` },
        },
      ],
    });
    if (Buffer.byteLength(body) > MAX_IMAGE_REQUEST_BYTES) {
      throw new Error("OpenAI moderation image input is invalid");
    }
    const result = await this.moderateRequest(body, this.imageTransport, caller);
    if (caller?.aborted) throw cancelled();
    return { sha256, ...result };
  }

  private async moderateRequest(
    body: string,
    transport: typeof fetch,
    caller?: AbortSignal,
  ): Promise<SafetyResult> {
    if (caller?.aborted) throw cancelled();
    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort(cancelled());
    caller?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error("OpenAI moderation request timeout")),
      REQUEST_TIMEOUT_MS,
    );
    let interrupt: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      interrupt = () => reject(signal.reason);
      signal.addEventListener("abort", interrupt, { once: true });
    });

    try {
      return await Promise.race([aborted, this.requestModeration(body, signal, transport)]);
    } finally {
      clearTimeout(timer);
      caller?.removeEventListener("abort", cancel);
      if (interrupt) signal.removeEventListener("abort", interrupt);
    }
  }

  private async requestModeration(
    body: string,
    signal: AbortSignal,
    transport: typeof fetch,
  ): Promise<SafetyResult> {
    let response: Response;
    try {
      response = await transport("https://api.openai.com/v1/moderations", {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
        body,
        signal,
      });
    } catch {
      signal.throwIfAborted();
      throw new Error("OpenAI moderation request failed");
    }
    if (signal.aborted || response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
      throw new Error("OpenAI moderation request failed");
    }
    if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
      void response.body?.cancel().catch(() => undefined);
      throw invalidOutput();
    }

    try {
      const text = await readModerationBody(response.body, signal);
      signal.throwIfAborted();
      return parseModeration(text);
    } catch {
      signal.throwIfAborted();
      throw invalidOutput();
    }
  }
}

function cancelled(): Error {
  return new Error("OpenAI moderation request cancelled");
}

function invalidOutput(): Error {
  return new Error("OpenAI moderation returned invalid output");
}

async function readModerationBody(body: Response["body"], signal: AbortSignal): Promise<string> {
  if (!body) throw invalidOutput();
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - size) throw invalidOutput();
      bytes.set(value, size);
      size += value.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!signal.aborted) cancel();
    reader.releaseLock();
  }
}

function parseModeration(text: string): SafetyResult {
  const payload: unknown = JSON.parse(text);
  // Scan validated JSON because JSON.parse collapses repeated keys, including escaped equivalents.
  const objects: Set<string>[] = [];
  for (const [token, quoted, separator] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/gs)) {
    if (token === "{") {
      objects.push(new Set());
    } else if (token === "}") {
      objects.pop();
    } else if (quoted && separator) {
      const key: string = JSON.parse(quoted);
      const keys = objects.at(-1);
      if (keys?.has(key)) throw invalidOutput();
      keys?.add(key);
    }
  }

  if (
    !isRecord(payload) ||
    payload.error != null ||
    !Array.isArray(payload.results) ||
    payload.results.length !== 1
  ) {
    throw invalidOutput();
  }
  const result: unknown = payload.results[0];
  if (!isRecord(result) || typeof result.flagged !== "boolean" || !isRecord(result.categories)) {
    throw invalidOutput();
  }
  const entries = Object.entries(result.categories);
  if (entries.length === 0 || entries.length > MAX_CATEGORIES) throw invalidOutput();

  const categories: string[] = [];
  for (const [name, hit] of entries) {
    if (
      name.length > MAX_CATEGORY_LENGTH ||
      name.match(/^[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*/)?.[0] !== name ||
      Object.hasOwn(Object.prototype, name) ||
      typeof hit !== "boolean"
    ) {
      throw invalidOutput();
    }
    if (hit) categories.push(name);
  }
  if (result.flagged !== categories.length > 0) throw invalidOutput();
  return { flagged: result.flagged, categories };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
