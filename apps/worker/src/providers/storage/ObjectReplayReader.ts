import { addAbortListener } from "node:events";
import { Readable } from "node:stream";
import type { PrivateReplayObject, PrivateReplayStorage } from "./PrivateReplayStorage";

type ReplayReader = Pick<PrivateReplayStorage, "head" | "readPinned">;
type ReadOptions = Parameters<ReplayReader["readPinned"]>[1];

export type PrivateReplayReadRequest = {
  key: string;
  redirect: "error";
  signal?: AbortSignal;
} & (
  | { method: "HEAD" }
  | { method: "GET"; version: string; ifMatch: string; offset: number; length: number }
);

export type PrivateReplayReadResponse = {
  status: number;
  headers: Headers;
  redirected?: boolean;
  metadata?: Partial<Record<keyof PrivateReplayObject, unknown>>;
  body?: ReadableStream<Uint8Array>;
};

export interface PrivateReplayReadTransport {
  /**
   * Use a private origin and honor redirect, abort, and GET If-Match. Return actual response
   * metadata for the selected object, including an authoritative, immutable storage version.
   * Derive that version from the store, never from request fields or caller-controlled metadata.
   * For GET, request the specified version where supported and return the version actually served.
   * Report the stored SHA-256 and size of the whole object for both HEAD and GET.
   */
  request(input: PrivateReplayReadRequest): Promise<PrivateReplayReadResponse>;
}

const digest = /^[a-f0-9]{64}$/;
const strongValidator = /^"[\x21\x23-\x7e]+"$/;
const invalidKeyCharacter = /[^A-Za-z0-9_./-]/;
const invalidVersionCharacter = /[^A-Za-z0-9_.~+/=-]/;

function validKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    key.length > 0 &&
    key.length <= 1024 &&
    !invalidKeyCharacter.test(key) &&
    key.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function validVersion(version: unknown): version is string {
  return (
    typeof version === "string" &&
    version.length > 0 &&
    version.length <= 1024 &&
    version !== "null" &&
    !invalidVersionCharacter.test(version)
  );
}

function readMetadata(metadata: PrivateReplayReadResponse["metadata"]): PrivateReplayObject {
  const { key, version, sha256, byteLength } = metadata ?? {};
  if (
    !validKey(key) ||
    !validVersion(version) ||
    typeof sha256 !== "string" ||
    sha256.length !== 64 ||
    !digest.test(sha256) ||
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0
  ) {
    throw new Error("PRIVATE_REPLAY_CORRUPT");
  }
  return { key, version, sha256, byteLength };
}

function sameObject(a: PrivateReplayObject, b: PrivateReplayObject): boolean {
  return (
    a.key === b.key &&
    a.version === b.version &&
    a.sha256 === b.sha256 &&
    a.byteLength === b.byteLength
  );
}

function abortError(): Error {
  const error = new Error("PRIVATE_REPLAY_ABORTED");
  error.name = "AbortError";
  return error;
}

function discard(body: ReadableStream<Uint8Array> | undefined): void {
  if (body instanceof ReadableStream) void body.cancel().catch(() => {});
}

function requireUnredirectedResponse(response: PrivateReplayReadResponse): void {
  if (
    response.redirected ||
    response.headers.has("location") ||
    (response.status >= 300 && response.status < 400)
  ) {
    throw new Error("PRIVATE_REPLAY_STORAGE_ERROR");
  }
}

function identityEncoding(headers: Headers): boolean {
  const encoding = headers.get("content-encoding");
  return encoding === null || encoding.toLowerCase() === "identity";
}

function exactLengthStream(
  body: ReadableStream<Uint8Array>,
  length: number,
  signal?: AbortSignal,
): Readable {
  const reader = body.getReader();
  let remaining = length;
  let ended = false;
  const result = new Readable({
    async read() {
      try {
        while (!this.destroyed) {
          const { done, value } = await reader.read();
          if (this.destroyed) return;
          if (done) {
            ended = true;
            if (remaining === 0) this.push(null);
            else this.destroy(new Error("PRIVATE_REPLAY_LENGTH_MISMATCH"));
            return;
          }
          if (!(value instanceof Uint8Array) || value.byteLength > remaining) {
            this.destroy(new Error("PRIVATE_REPLAY_LENGTH_MISMATCH"));
            return;
          }
          remaining -= value.byteLength;
          if (value.byteLength === 0) continue;
          this.push(value);
          return;
        }
      } catch {
        this.destroy(new Error("PRIVATE_REPLAY_STORAGE_ERROR"));
      }
    },
    destroy(error, done) {
      abort?.[Symbol.dispose]();
      if (!ended) void reader.cancel().catch(() => {});
      reader.releaseLock();
      done(error);
    },
  });
  const abort = signal && addAbortListener(signal, () => result.destroy(abortError()));
  // An abort before the consumer starts iterating is still visible via stream.errored.
  result.on("error", () => {});
  return result;
}

export class ObjectReplayReader implements ReplayReader {
  constructor(private readonly transport: PrivateReplayReadTransport) {}

  private async request(input: PrivateReplayReadRequest): Promise<PrivateReplayReadResponse> {
    const { signal } = input;
    if (signal?.aborted) throw abortError();
    return new Promise((resolve, reject) => {
      const abort = signal && addAbortListener(signal, () => reject(abortError()));
      Promise.resolve()
        .then(() => {
          if (signal?.aborted) throw abortError();
          return this.transport.request(input);
        })
        .then(
          (response) => {
            abort?.[Symbol.dispose]();
            if (signal?.aborted) {
              discard(response?.body);
              reject(abortError());
            } else if (
              !response ||
              !(response.headers instanceof Headers) ||
              (response.body !== undefined && !(response.body instanceof ReadableStream))
            ) {
              discard(response?.body);
              reject(new Error("PRIVATE_REPLAY_STORAGE_ERROR"));
            } else {
              resolve(response);
            }
          },
          () => {
            abort?.[Symbol.dispose]();
            reject(signal?.aborted ? abortError() : new Error("PRIVATE_REPLAY_STORAGE_ERROR"));
          },
        );
    });
  }

  private async inspect(key: string, version?: string, signal?: AbortSignal) {
    if (!validKey(key)) throw new Error("PRIVATE_REPLAY_INVALID_KEY");
    if (version !== undefined && !validVersion(version))
      throw new Error("PRIVATE_REPLAY_INVALID_VERSION");
    const response = await this.request({ method: "HEAD", key, redirect: "error", signal });
    discard(response.body);
    if (signal?.aborted) throw abortError();
    requireUnredirectedResponse(response);
    if (response.status === 404) return null;
    if (response.status !== 200) throw new Error("PRIVATE_REPLAY_STORAGE_ERROR");

    const object = readMetadata(response.metadata);
    const validator = response.headers.get("etag");
    if (
      response.body !== undefined ||
      object.key !== key ||
      !validator ||
      !strongValidator.test(validator) ||
      response.headers.get("content-length") !== String(object.byteLength) ||
      response.headers.has("content-range") ||
      !identityEncoding(response.headers)
    ) {
      throw new Error("PRIVATE_REPLAY_CORRUPT");
    }
    return version === undefined || object.version === version ? { object, validator } : null;
  }

  async head(key: string, version?: string): Promise<PrivateReplayObject | null> {
    return (await this.inspect(key, version))?.object ?? null;
  }

  async readPinned(
    reference: PrivateReplayObject,
    { offset = 0, length, signal }: ReadOptions = {},
  ): Promise<Readable> {
    if (signal?.aborted) throw abortError();
    if (!validKey(reference.key)) throw new Error("PRIVATE_REPLAY_INVALID_KEY");
    if (!validVersion(reference.version)) throw new Error("PRIVATE_REPLAY_INVALID_VERSION");
    const expected = { ...reference };
    if (
      !Number.isSafeInteger(expected.byteLength) ||
      expected.byteLength < 0 ||
      typeof expected.sha256 !== "string" ||
      expected.sha256.length !== 64 ||
      !digest.test(expected.sha256)
    ) {
      throw new Error("PRIVATE_REPLAY_INVALID_CONTENT");
    }
    const count = length === undefined ? expected.byteLength - offset : length;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > expected.byteLength ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > expected.byteLength - offset
    ) {
      throw new Error("PRIVATE_REPLAY_INVALID_RANGE");
    }
    const pinned = await this.inspect(expected.key, expected.version, signal);
    if (signal?.aborted) throw abortError();
    if (!pinned) throw new Error("PRIVATE_REPLAY_VERSION_MISSING");
    if (!sameObject(expected, pinned.object)) throw new Error("PRIVATE_REPLAY_REFERENCE_MISMATCH");
    if (count === 0) return Readable.from([]);

    const response = await this.request({
      method: "GET",
      key: expected.key,
      version: expected.version,
      ifMatch: pinned.validator,
      offset,
      length: count,
      redirect: "error",
      signal,
    });
    try {
      if (signal?.aborted) throw abortError();
      requireUnredirectedResponse(response);
      if (response.status === 404 || response.status === 412)
        throw new Error("PRIVATE_REPLAY_VERSION_MISSING");
      if (response.status !== 206) throw new Error("PRIVATE_REPLAY_STORAGE_ERROR");
      if (
        !response.body ||
        response.body.locked ||
        !sameObject(expected, readMetadata(response.metadata)) ||
        response.headers.get("etag") !== pinned.validator ||
        response.headers.get("content-range") !==
          `bytes ${offset}-${offset + count - 1}/${expected.byteLength}` ||
        response.headers.get("content-length") !== String(count) ||
        !identityEncoding(response.headers)
      ) {
        throw new Error("PRIVATE_REPLAY_CORRUPT");
      }
      return exactLengthStream(response.body, count, signal);
    } catch (error) {
      discard(response.body);
      throw error;
    }
  }
}
