import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { isStrongServiceSecret, normalizeConvexSiteUrl } from "@storytime/validators";
import { z } from "zod";
import {
  LocalPrivateReplayStorage,
  type PrivateReplayStorage,
} from "../../../../worker/src/providers/storage/PrivateReplayStorage";
import { chapterIllustrationRequests } from "../../../../../packages/validators/src/chapterIllustration";
import { syntheticChapterTurnEnvironment } from "../../../../../packages/validators/src/chapterTurnProcessing";
import { authenticate, Denial, limit } from "../replay/authority";

const maxImageBytes = 4 * 1024 * 1024;
const maxCommandBytes = 1024;
const maxDescriptorBytes = 2048;
const deadlineMs = 10_000;

const commandSchema = z
  .object({
    callId: z
      .string()
      .min(1)
      .max(256)
      .refine((id) => !/[^A-Za-z0-9_-]/.test(id)),
    participantSid: z
      .string()
      .min(4)
      .max(256)
      .startsWith("PA_")
      .refine((id) => !/[^A-Za-z0-9_-]/.test(id)),
    sceneVersion: z.number().int().safe().positive(),
  })
  .strict();
const descriptorSchema = z
  .object({ image: chapterIllustrationRequests.confirm.shape.image })
  .strict();
type Command = z.infer<typeof commandSchema>;
type Image = z.infer<typeof descriptorSchema>["image"];
type Reader = Pick<PrivateReplayStorage, "readPinned">;

const policy = {
  "Cache-Control": "private, no-store, no-transform",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

async function readJson(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted();
  if (!body) throw new Error();
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  const listener = addAbortListener(signal, cancel);
  try {
    const bytes = new Uint8Array(max);
    let offset = 0;
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done)
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)),
        ) as unknown;
      if (value.byteLength > max - offset) throw new Error();
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    listener[Symbol.dispose]();
    cancel();
    reader.releaseLock();
  }
}

async function parseCommand(req: Request, signal: AbortSignal): Promise<Command> {
  if (
    new URL(req.url).search ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers.get("content-type") ?? "")
  ) {
    throw new Denial(403);
  }
  const length = req.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxCommandBytes)) {
    throw new Denial(403);
  }
  try {
    return commandSchema.parse(await readJson(req.body, maxCommandBytes, signal));
  } catch {
    signal.throwIfAborted();
    throw new Denial(403);
  }
}

async function resolveImage(
  url: string,
  key: string,
  token: string,
  command: Command,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const response = await fetch(url, {
    method: "POST",
    body: JSON.stringify(command),
    cache: "no-store",
    redirect: "error",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
      "x-storytime-replay-gateway-key": key,
    },
  });
  if (response.status !== 200 || response.redirected) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new Denial(429);
    if ([400, 401, 403, 404, 409, 410].includes(response.status)) throw new Denial(403);
    throw new Error();
  }
  return descriptorSchema.parse(await readJson(response.body, maxDescriptorBytes, signal)).image;
}

// Publication already decoded and reviewed the pinned digest. Check the stored
// container and coded dimensions before serving the same bytes to a client.
function matchesWebP(bytes: Buffer, { width, height }: Image): boolean {
  if (
    bytes.length < 26 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString("latin1", 8, 12) !== "WEBP"
  )
    return false;
  const length = bytes.readUInt32LE(16);
  const padding = length % 2;
  if (20 + length + padding !== bytes.length || (padding && bytes.at(-1) !== 0)) return false;
  const chunk = bytes.toString("latin1", 12, 16);
  if (chunk === "VP8 ") {
    return (
      length > 10 &&
      (bytes[20]! & 1) === 0 &&
      bytes.readUIntBE(23, 3) === 0x9d012a &&
      bytes.readUInt16LE(26) === width &&
      bytes.readUInt16LE(28) === height
    );
  }
  if (chunk !== "VP8L" || length <= 5 || bytes[20] !== 0x2f) return false;
  const header = bytes.readUInt32LE(21);
  return (
    header >>> 29 === 0 &&
    (header & 0x3fff) + 1 === width &&
    ((header >>> 14) & 0x3fff) + 1 === height
  );
}

async function readImage(storage: Reader, image: Image, signal: AbortSignal) {
  const source = await storage.readPinned(image, { signal });
  const bytes = new Uint8Array(image.byteLength);
  let offset = 0;
  try {
    signal.throwIfAborted();
    for await (const chunk of source) {
      signal.throwIfAborted();
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > bytes.length - offset)
        throw new Error();
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } finally {
    source.destroy();
  }
  signal.throwIfAborted();
  if (
    offset !== bytes.length ||
    createHash("sha256").update(bytes).digest("hex") !== image.sha256 ||
    !matchesWebP(Buffer.from(bytes.buffer), image)
  )
    throw new Error();
  return bytes;
}

function createLocalReader(): Reader {
  return new LocalPrivateReplayStorage({
    rootDirectory: process.env.STORYTIME_REPLAY_ROOT ?? "",
    maxObjectBytes: maxImageBytes,
  });
}

async function handle(req: Request, signal: AbortSignal, createReader: () => Reader) {
  const { NODE_ENV, CONVEX_SITE_URL, REPLAY_GATEWAY_KEY } = process.env;
  if (
    !syntheticChapterTurnEnvironment(process.env) ||
    !["development", "test"].includes(NODE_ENV ?? "")
  )
    throw new Error();

  limit("illustration:requests", 2400);
  const site = normalizeConvexSiteUrl(CONVEX_SITE_URL, { allowLocal: true });
  if (
    !site?.startsWith("http://") ||
    !isStrongServiceSecret(REPLAY_GATEWAY_KEY) ||
    !/^[!-~]{32,256}$/.test(REPLAY_GATEWAY_KEY)
  )
    throw new Error();
  const command = await parseCommand(req, signal);
  const actor = await authenticate(
    new Request(req.url, { method: req.method, headers: req.headers, signal }),
  );
  const authorize = () => {
    signal.throwIfAborted();
    if (Date.now() >= actor.expiresAt) throw new Denial(401);
    return resolveImage(
      site + "/internal/chapter-turn/resolve-illustration",
      REPLAY_GATEWAY_KEY,
      actor.token,
      command,
      signal,
    );
  };
  const image = await authorize();
  signal.throwIfAborted();
  if (Date.now() >= actor.expiresAt) throw new Denial(401);
  const bytes = await readImage(createReader(), image, signal);
  if (!isDeepStrictEqual(image, await authorize())) throw new Denial(403);
  signal.throwIfAborted();
  if (Date.now() >= actor.expiresAt) throw new Denial(401);

  return new Response(bytes, { headers: { ...policy, "Content-Type": "image/webp" } });
}

export function createChapterIllustrationRoute(createReader = createLocalReader) {
  return async (req: Request) => {
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(deadlineMs)]);
    let listener: ReturnType<typeof addAbortListener> | undefined;
    try {
      signal.throwIfAborted();
      const cancelled = new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(new Error()));
      });
      return await Promise.race([handle(req, signal, createReader), cancelled]);
    } catch (error) {
      const status = error instanceof Denial ? error.status : 503;
      const headers = new Headers(policy);
      if (status === 429) headers.set("Retry-After", "60");
      return new Response(null, { status, headers });
    } finally {
      listener?.[Symbol.dispose]();
    }
  };
}
