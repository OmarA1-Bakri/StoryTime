import { z } from "zod";

export type ImageProviderInput = { prompt: string; sessionId: string; turnId: string };
export type PrivateImageCandidate = {
  bytes: Buffer;
  contentType: "image/webp";
  width: number;
  height: number;
};
type MockImageOutput = { url: string; contentType: "image/webp" };
export type ImageProviderOutput = MockImageOutput | PrivateImageCandidate;

export interface ImageProvider {
  generate(input: ImageProviderInput, signal?: AbortSignal): Promise<ImageProviderOutput>;
}

export class MockImageProvider implements ImageProvider {
  async generate(input: ImageProviderInput): Promise<MockImageOutput> {
    return {
      url: `mock://illustration/${input.sessionId}/${input.turnId}`,
      contentType: "image/webp",
    };
  }
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
const MAX_RESPONSE_BYTES = MAX_BASE64_LENGTH + 4096;
const MAX_DIMENSION = 2048;
const REQUEST_TIMEOUT_MS = 8000;
const WEBP_DATA_PREFIX = "data:image/webp;base64,";
const dimension = z.number().int().min(1).max(MAX_DIMENSION);
const falOutput = z
  .object({
    images: z.tuple([
      z
        .object({
          url: z.string().max(WEBP_DATA_PREFIX.length + MAX_BASE64_LENGTH),
          content_type: z.literal("image/webp"),
          width: dimension.optional(),
          height: dimension.optional(),
          file_size: z.number().int().min(1).max(MAX_IMAGE_BYTES).optional(),
          file_name: z.string().max(256).optional(),
        })
        .strict(),
    ]),
    has_nsfw_concepts: z.tuple([z.literal(false)]),
    seed: z.number().int().optional(),
    timings: z.record(z.number().finite()).optional(),
    prompt: z.string().max(2048).optional(),
  })
  .strict();

type FailureCode =
  | "privacy_unverified"
  | "invalid_configuration"
  | "invalid_prompt"
  | "cancelled"
  | "timeout"
  | "provider_failed"
  | "invalid_output";

class FalImageError extends Error {
  constructor(readonly code: FailureCode) {
    super(code);
  }
}

export class FalImageProvider implements ImageProvider {
  constructor(
    private readonly apiKey: string,
    private readonly endpoint: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  /** Accepts an upstream-reviewed, de-identified illustration prompt. */
  async generate(
    { prompt }: ImageProviderInput,
    callerSignal?: AbortSignal,
  ): Promise<PrivateImageCandidate> {
    if (callerSignal?.aborted) throw new FalImageError("cancelled");
    if (
      process.env.FAL_PRIVATE_OUTPUT_VERIFIED !== "true" ||
      process.env.FAL_MEDIA_RETENTION_VERIFIED !== "true"
    ) {
      throw new FalImageError("privacy_unverified");
    }
    if (
      !/^https:\/\/fal\.run\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(this.endpoint) ||
      !/^[\x21-\x7e]+$/.test(this.apiKey)
    ) {
      throw new FalImageError("invalid_configuration");
    }
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 1800) {
      throw new FalImageError("invalid_prompt");
    }

    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort("cancelled");
    callerSignal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => controller.abort("timeout"), REQUEST_TIMEOUT_MS);
    try {
      return await new Promise<PrivateImageCandidate>((resolve, reject) => {
        const interrupt = () => {
          reject(new FalImageError(signal.reason === "timeout" ? "timeout" : "cancelled"));
        };
        signal.addEventListener("abort", interrupt, { once: true });
        void this.send(prompt.trim(), signal)
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", interrupt));
      });
    } catch (error) {
      if (error instanceof FalImageError) throw error;
      throw new FalImageError("provider_failed");
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", cancel);
    }
  }

  private async send(prompt: string, signal: AbortSignal): Promise<PrivateImageCandidate> {
    const response = await this.fetcher(this.endpoint, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal,
      headers: {
        Authorization: `Key ${this.apiKey}`,
        "Content-Type": "application/json",
        "X-Fal-Store-IO": "0",
      },
      body: JSON.stringify({
        prompt: `${prompt}. Child-safe storybook illustration; no text or logos.`,
        num_images: 1,
        enable_safety_checker: true,
        output_format: "webp",
        sync_mode: true,
      }),
    });
    if (signal.aborted || response.redirected || response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      throw new FalImageError("provider_failed");
    }

    const payload = falOutput.safeParse(await readJson(response, signal));
    if (!payload.success) throw new FalImageError("invalid_output");
    const [image] = payload.data.images;
    if (!image.url.startsWith(WEBP_DATA_PREFIX)) throw new FalImageError("invalid_output");
    const base64 = image.url.slice(WEBP_DATA_PREFIX.length);
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length > MAX_IMAGE_BYTES || bytes.toString("base64") !== base64) {
      throw new FalImageError("invalid_output");
    }
    const size = webpDimensions(bytes);
    if (
      !size ||
      (image.width !== undefined && image.width !== size.width) ||
      (image.height !== undefined && image.height !== size.height) ||
      (image.file_size !== undefined && image.file_size !== bytes.length)
    ) {
      throw new FalImageError("invalid_output");
    }
    return { bytes, contentType: "image/webp", ...size };
  }
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const length = response.headers.get("content-length");
  if (
    !response.body ||
    contentType !== "application/json" ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES))
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw new FalImageError("invalid_output");
  }

  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_RESPONSE_BYTES) throw new FalImageError("invalid_output");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch {
    cancel();
    throw new FalImageError("invalid_output");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

/** Accept only simple still WebP containers, without ancillary chunks, animation or metadata. */
function webpDimensions(bytes: Buffer): { width: number; height: number } | undefined {
  if (
    bytes.length < 26 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString("latin1", 8, 12) !== "WEBP"
  ) {
    return;
  }
  const chunkLength = bytes.readUInt32LE(16);
  const padding = chunkLength % 2;
  if (20 + chunkLength + padding !== bytes.length || (padding && bytes.at(-1) !== 0)) return;

  let width: number;
  let height: number;
  switch (bytes.toString("latin1", 12, 16)) {
    case "VP8 ": {
      if (chunkLength <= 10 || bytes.readUIntBE(23, 3) !== 0x9d012a) return;
      const frameTag = bytes.readUIntLE(20, 3);
      const firstPartitionLength = frameTag >>> 5;
      if (
        (frameTag & 0x11) !== 0x10 ||
        (frameTag & 0x0e) > 6 ||
        firstPartitionLength === 0 ||
        firstPartitionLength >= chunkLength - 10
      ) {
        return;
      }
      width = bytes.readUInt16LE(26);
      height = bytes.readUInt16LE(28);
      break;
    }
    case "VP8L": {
      if (chunkLength <= 5 || bytes[20] !== 0x2f) return;
      const frameHeader = bytes.readUInt32LE(21);
      if (frameHeader >>> 29) return;
      width = (frameHeader & 0x3fff) + 1;
      height = ((frameHeader >>> 14) & 0x3fff) + 1;
      break;
    }
    default:
      return;
  }
  if (width < 1 || width > MAX_DIMENSION || height < 1 || height > MAX_DIMENSION) return;
  return { width, height };
}
