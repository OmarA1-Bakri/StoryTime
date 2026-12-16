import { timingSafeEqual } from "node:crypto";
import type { PrivateReplayReadResponse } from "../../apps/worker/src/providers/storage/ObjectReplayReader";
import {
  R2ReplayReadTransport,
  type PrivateR2ReplayBucket,
} from "../../apps/worker/src/providers/storage/R2ReplayReadTransport";
import {
  replayHeader,
  replayReaderKeyPattern,
  replayReaderPath,
  replaySliceLimit,
} from "./protocol";

interface ReaderEnvironment {
  APP_ENV?: string;
  STORYTIME_REPLAY_READER_KEY?: string;
  REPLAY_BUCKET?: PrivateR2ReplayBucket;
}

const policy = { "Cache-Control": "private, no-store, no-transform" };
const objectKey = /^replays\/test\/[a-f0-9]{64}\/(replay\.mp4|captions\.vtt|thumbnail\.jpg)$/;
const nativeVersion = /^(?!null$)[A-Za-z0-9_.~+/=-]{1,1024}$/;
const etag = /^"[A-Za-z0-9_-]{1,128}"$/;
const bearer = /^Bearer ([a-f0-9]{64})$/;

function parseCount(value: string | null) {
  return value && /^(0|[1-9]\d{0,15})$/.test(value) ? Number(value) : NaN;
}

async function readExact(body: ReadableStream<Uint8Array>, length: number, signal: AbortSignal) {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  const bytes = new Uint8Array(length);
  let written = 0;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes.set(value, written);
      written += value.byteLength;
    }
    if (written !== length) throw new Error();
    return bytes;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function empty(status: number) {
  return new Response(null, { status, headers: policy });
}

function objectHeaders(result: PrivateReplayReadResponse) {
  const { key, version, sha256, byteLength } = result.metadata ?? {};
  if (
    typeof key !== "string" ||
    !objectKey.test(key) ||
    typeof version !== "string" ||
    !nativeVersion.test(version) ||
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(byteLength) ||
    byteLength <= 0
  )
    throw new Error();
  const headers = new Headers(result.headers);
  headers.set("Cache-Control", policy["Cache-Control"]);
  headers.set("Content-Type", "application/octet-stream");
  headers.set(replayHeader.key, key);
  headers.set(replayHeader.version, version);
  headers.set(replayHeader.size, String(byteLength));
  headers.set(replayHeader.sha256, sha256);
  return headers;
}

export default {
  async fetch(request: Request, env: ReaderEnvironment): Promise<Response> {
    const url = new URL(request.url);
    if (
      url.protocol !== "https:" ||
      url.pathname !== replayReaderPath ||
      url.search ||
      !["HEAD", "GET"].includes(request.method)
    )
      return empty(404);
    const secret = env.STORYTIME_REPLAY_READER_KEY;
    const bucket = env.REPLAY_BUCKET;
    if (env.APP_ENV !== "test" || !secret || !replayReaderKeyPattern.test(secret) || !bucket)
      return empty(503);
    const supplied = bearer.exec(request.headers.get("authorization") ?? "")?.[1];
    const encoder = new TextEncoder();
    if (!supplied || !timingSafeEqual(encoder.encode(supplied), encoder.encode(secret)))
      return empty(403);

    const key = request.headers.get(replayHeader.key) ?? "";
    if (!objectKey.test(key)) return empty(400);
    const version = request.headers.get(replayHeader.version);
    const ifMatch = request.headers.get("if-match");
    const offsetHeader = request.headers.get(replayHeader.offset);
    const lengthHeader = request.headers.get(replayHeader.length);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    const common = { key, signal, redirect: "error" as const };
    const reader = new R2ReplayReadTransport(bucket);
    try {
      if (request.method === "HEAD") {
        if ([version, ifMatch, offsetHeader, lengthHeader].some((value) => value !== null))
          return empty(400);
        const result = await reader.request({ ...common, method: "HEAD" });
        if (result.status !== 200) return empty(result.status);
        return new Response(null, { headers: objectHeaders(result) });
      }

      const offset = parseCount(offsetHeader);
      const length = parseCount(lengthHeader);
      if (
        !version ||
        !nativeVersion.test(version) ||
        !ifMatch ||
        !etag.test(ifMatch) ||
        !Number.isSafeInteger(offset) ||
        !(length > 0 && length <= replaySliceLimit) ||
        offset > Number.MAX_SAFE_INTEGER - length
      )
        return empty(400);

      const result = await reader.request({
        ...common,
        method: "GET",
        version,
        ifMatch,
        offset,
        length,
      });
      if (result.status !== 206) return empty(result.status);
      if (!result.body) throw new Error();
      const bytes = await readExact(result.body, length, signal);
      return new Response(bytes, { status: result.status, headers: objectHeaders(result) });
    } catch {
      return empty(503);
    }
  },
};
