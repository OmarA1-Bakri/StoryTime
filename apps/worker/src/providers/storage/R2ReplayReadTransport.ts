import type {
  PrivateReplayReadRequest,
  PrivateReplayReadResponse,
  PrivateReplayReadTransport,
} from "./ObjectReplayReader";
import type { PrivateReplayObject } from "./PrivateReplayStorage";

type R2ReplayObject = {
  key: string;
  version: string;
  size: number;
  httpEtag: string;
  checksums: { sha256?: ArrayBuffer };
  httpMetadata?: { contentEncoding?: string };
  range?: { offset?: number; length?: number; suffix?: number };
  body?: ReadableStream<Uint8Array>;
};

/** Read-only structural subset of a server-injected Cloudflare Workers R2 bucket binding. */
export interface PrivateR2ReplayBucket {
  head(key: string): Promise<R2ReplayObject | null>;
  get(
    key: string,
    options: { onlyIf: { etagMatches: string }; range: { offset: number; length: number } },
  ): Promise<R2ReplayObject | null>;
}

// R2 object validators use an unquoted value in onlyIf and a quoted value in httpEtag.
const httpEtag = /^"([A-Za-z0-9_-]+)"$/;

function abortIfNeeded(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error("PRIVATE_REPLAY_ABORTED");
  error.name = "AbortError";
  throw error;
}

function readMetadata(object: R2ReplayObject, key: string): PrivateReplayObject {
  // Publication must provide a whole-object SHA-256 that R2 records in checksums on HEAD and GET.
  // Objects without that native checksum are ineligible, including keys with only custom metadata.
  const checksum = object.checksums?.sha256;
  const encoding = object.httpMetadata?.contentEncoding;
  if (
    object.key !== key ||
    typeof object.version !== "string" ||
    !object.version ||
    object.version === "null" ||
    !Number.isSafeInteger(object.size) ||
    object.size < 0 ||
    typeof object.httpEtag !== "string" ||
    !httpEtag.test(object.httpEtag) ||
    (encoding !== undefined &&
      (typeof encoding !== "string" || encoding.toLowerCase() !== "identity")) ||
    !(checksum instanceof ArrayBuffer) ||
    checksum.byteLength !== 32
  ) {
    throw new Error("PRIVATE_REPLAY_CORRUPT");
  }
  const sha256 = Array.from(new Uint8Array(checksum), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return { key: object.key, version: object.version, byteLength: object.size, sha256 };
}

export class R2ReplayReadTransport implements PrivateReplayReadTransport {
  constructor(private readonly bucket: PrivateR2ReplayBucket) {}

  async request(input: PrivateReplayReadRequest): Promise<PrivateReplayReadResponse> {
    const { key, signal } = input;
    abortIfNeeded(signal);
    const object = await (input.method === "HEAD" ? this.bucket.head(key) : this.get(input));
    const body = object?.body;
    const headers = new Headers();
    let acceptedBody = false;
    try {
      abortIfNeeded(signal);
      if (object === null) return { status: 404, headers };
      // R2 returns metadata alone when a conditional GET fails.
      if (input.method === "GET" && body === undefined) return { status: 412, headers };

      const metadata = readMetadata(object, key);
      headers.set("etag", object.httpEtag);
      if (input.method === "HEAD") {
        if (body !== undefined || object.range !== undefined) {
          throw new Error("PRIVATE_REPLAY_CORRUPT");
        }
        headers.set("content-length", String(metadata.byteLength));
        return { status: 200, headers, metadata };
      }

      // A replacement can have identical bytes and ETag. R2 GET selects the current object.
      if (metadata.version !== input.version) return { status: 412, headers };

      const { offset, length, suffix } = object.range ?? {};
      if (
        !(body instanceof ReadableStream) ||
        body.locked ||
        object.httpEtag !== input.ifMatch ||
        suffix !== undefined ||
        offset !== input.offset ||
        length !== input.length ||
        length > metadata.byteLength - offset
      ) {
        throw new Error("PRIVATE_REPLAY_CORRUPT");
      }
      headers.set("content-length", String(length));
      headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${metadata.byteLength}`);
      acceptedBody = true;
      return { status: 206, headers, metadata, body };
    } finally {
      if (!acceptedBody && body instanceof ReadableStream) void body.cancel().catch(() => {});
    }
  }

  private get({
    key,
    ifMatch,
    offset,
    length,
  }: Extract<PrivateReplayReadRequest, { method: "GET" }>) {
    const validator = httpEtag.exec(ifMatch)?.[1];
    if (
      !validator ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      length > Number.MAX_SAFE_INTEGER - offset
    ) {
      throw new Error("PRIVATE_REPLAY_INVALID_REQUEST");
    }
    return this.bucket.get(key, { onlyIf: { etagMatches: validator }, range: { offset, length } });
  }
}
