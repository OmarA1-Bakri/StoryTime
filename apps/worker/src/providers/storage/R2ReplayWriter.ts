import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { ObjectReplayReader } from "./ObjectReplayReader";
import { R2ReplayReadTransport, type PrivateR2ReplayBucket } from "./R2ReplayReadTransport";
import type { PrivateReplayStorage } from "./PrivateReplayStorage";

type ReplayWriter = Pick<PrivateReplayStorage, "createImmutable">;
type WriteOptions = Parameters<ReplayWriter["createImmutable"]>[2];
type R2Object = NonNullable<Awaited<ReturnType<PrivateR2ReplayBucket["head"]>>>;

/** Structural subset of a private, server-injected R2 bucket binding. */
export interface PrivateR2ReplayWriteBucket extends PrivateR2ReplayBucket {
  put(
    key: string,
    value: Uint8Array<ArrayBuffer>,
    options: { onlyIf: Headers; sha256: string },
  ): Promise<R2Object | null>;
}

// Verify all bytes before issuing a single conditional PUT. Bound its in-memory snapshot.
const maxObjectBytes = 64 * 1024 ** 2;

function abortError(): Error {
  const error = new Error("PRIVATE_REPLAY_ABORTED");
  error.name = "AbortError";
  return error;
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function usesEtagAsVersion(object: R2Object): boolean {
  return (
    typeof object.httpEtag === "string" &&
    (object.version === object.httpEtag || object.version === object.httpEtag.slice(1, -1))
  );
}

export class R2ReplayWriter implements ReplayWriter {
  private readonly reader: ObjectReplayReader;

  constructor(private readonly bucket: PrivateR2ReplayWriteBucket) {
    this.reader = new ObjectReplayReader(
      new R2ReplayReadTransport({
        head: async (key) => {
          const object = await bucket.head(key);
          if (object && usesEtagAsVersion(object)) throw new Error("PRIVATE_REPLAY_CORRUPT");
          return object;
        },
        get: (key, options) => bucket.get(key, options),
      }),
    );
  }

  async createImmutable(
    key: string,
    source: AsyncIterable<Uint8Array>,
    { byteLength, sha256, signal }: WriteOptions,
  ) {
    checkAbort(signal);
    if (
      typeof key !== "string" ||
      !key ||
      key.length > 1024 ||
      /[^A-Za-z0-9_./-]/.test(key) ||
      key.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new Error("PRIVATE_REPLAY_INVALID_KEY");
    }
    if (
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      byteLength > maxObjectBytes ||
      typeof sha256 !== "string" ||
      sha256.length !== 64 ||
      !/^[a-f0-9]{64}$/.test(sha256)
    ) {
      throw new Error("PRIVATE_REPLAY_INVALID_CONTENT");
    }

    if (!signal) return this.write(key, source, { byteLength, sha256 });
    let abort: ReturnType<typeof addAbortListener> | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = addAbortListener(signal, () => reject(abortError()));
    });
    try {
      return await Promise.race([aborted, this.write(key, source, { byteLength, sha256, signal })]);
    } finally {
      abort?.[Symbol.dispose]();
    }
  }

  private async write(
    key: string,
    source: AsyncIterable<Uint8Array>,
    { byteLength, sha256, signal }: WriteOptions,
  ) {
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for await (const chunk of source) {
      checkAbort(signal);
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > byteLength - offset) {
        throw new Error("PRIVATE_REPLAY_CONTENT_MISMATCH");
      }
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    checkAbort(signal);
    if (offset !== byteLength || createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new Error("PRIVATE_REPLAY_CONTENT_MISMATCH");
    }

    let receipt: R2Object | null;
    try {
      receipt = await this.bucket.put(key, bytes, {
        onlyIf: new Headers({ "if-none-match": "*" }),
        sha256,
      });
    } catch {
      checkAbort(signal);
      // A retry repeats the same conditional PUT. A lost receipt never implies success.
      throw new Error("PRIVATE_REPLAY_STORAGE_ERROR");
    }
    checkAbort(signal);
    if (receipt !== null) {
      const checksum = receipt?.checksums?.sha256;
      if (
        receipt?.key !== key ||
        typeof receipt.version !== "string" ||
        usesEtagAsVersion(receipt) ||
        receipt.size !== byteLength ||
        !(checksum instanceof ArrayBuffer) ||
        checksum.byteLength !== 32 ||
        Buffer.from(checksum).toString("hex") !== sha256
      ) {
        throw new Error("PRIVATE_REPLAY_CORRUPT");
      }
    }

    // A failed create-only precondition has no receipt to pin, so adopt only matching content.
    const object = await this.reader.head(key, receipt?.version);
    checkAbort(signal);
    if (!object && receipt) throw new Error("PRIVATE_REPLAY_VERSION_MISSING");
    if (!object || object.byteLength !== byteLength || object.sha256 !== sha256) {
      throw new Error("PRIVATE_REPLAY_KEY_CONFLICT");
    }
    return object;
  }
}
