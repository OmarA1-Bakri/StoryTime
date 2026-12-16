import { addAbortListener } from "node:events";
import { ObjectReplayReader } from "./ObjectReplayReader";
import type { PrivateReplayObject, PrivateReplayStorage } from "./PrivateReplayStorage";
import { R2ReplayReadTransport, type PrivateR2ReplayBucket } from "./R2ReplayReadTransport";
import { R2ReplayWriter, type PrivateR2ReplayWriteBucket } from "./R2ReplayWriter";
import {
  checkReplayMutationAbort,
  requireReplayMutationNamespace,
  type ReplayMutationAddress,
  type ReplayMutationLedger,
  type ReplayWriteAttempt,
} from "./ReplayMutationLedger";

type WriteOptions = Parameters<PrivateReplayStorage["createImmutable"]>[2];
type PurgeTarget = Parameters<PrivateReplayStorage["purgeKey"]>[0];
type PurgeAuthority = Parameters<PrivateReplayStorage["purgeKey"]>[1];
type PurgeResult = Awaited<ReturnType<PrivateReplayStorage["purgeKey"]>>;
type CleanupAuthority = Parameters<PrivateReplayStorage["deleteExact"]>[1];
type Put = PrivateR2ReplayWriteBucket["put"];
type BucketObject = NonNullable<Awaited<ReturnType<Put>>>;

/**
 * The deployment must grant exclusive mutation authority for this entire physical namespace.
 * Bind both the reads and these mutations to that namespace. Every PUT must use the same durable
 * ledger, and no credential, lifecycle rule, restore or other path may replace/recreate a key
 * outside the protocol. HEAD must report strongly consistent current state.
 */
export interface ExclusiveReplayNamespaceMutations {
  readonly mode: "exclusive-namespace";
  readonly namespace: string;
  /** One conditional PUT. Fulfillment is definitive. Unknown replies must reject. */
  put(
    attempt: ReplayWriteAttempt,
    value: Parameters<Put>[1],
    options: Parameters<Put>[2],
  ): ReturnType<Put>;
  /** Idempotent removal for the fenced key. There is no assumed R2 exact-generation DELETE. */
  delete(key: string): Promise<void>;
}

type Cleanup =
  | { kind: "missing"; key: string; authorize: () => boolean | Promise<boolean> }
  | { kind: "exact"; target: PrivateReplayObject; authorize: CleanupAuthority }
  | { kind: "purge"; target: PurgeTarget; authorize: PurgeAuthority };

function validVersion(version: unknown): version is string {
  return (
    typeof version === "string" &&
    version.length > 0 &&
    version.length <= 1024 &&
    version !== "null" &&
    !/[^A-Za-z0-9_.~+/=-]/.test(version)
  );
}

function usesEtagAsVersion(object: BucketObject): boolean {
  return (
    typeof object.httpEtag === "string" &&
    (object.version === object.httpEtag || object.version === object.httpEtag.slice(1, -1))
  );
}

function requireTarget(target: PurgeTarget, allowUnpinned: boolean): void {
  if (!(target.version === null && allowUnpinned) && !validVersion(target.version)) {
    throw new Error("PRIVATE_REPLAY_INVALID_VERSION");
  }
  if (
    !Number.isSafeInteger(target.byteLength) ||
    target.byteLength < 0 ||
    target.byteLength > 64 * 1024 ** 2 ||
    typeof target.sha256 !== "string" ||
    target.sha256.length !== 64 ||
    /[^a-f0-9]/.test(target.sha256)
  ) {
    throw new Error("PRIVATE_REPLAY_INVALID_CONTENT");
  }
}

function matches(target: PurgeTarget, object: PrivateReplayObject): boolean {
  return (
    (target.version === null || target.version === object.version) &&
    target.sha256 === object.sha256 &&
    target.byteLength === object.byteLength
  );
}

function conflict(cleanup: Cleanup, object: PrivateReplayObject | null): boolean {
  if (cleanup.kind === "missing") return object !== null;
  if (!object) return cleanup.kind === "exact";
  return !matches(cleanup.target, object);
}

async function abortable<T>(
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  checkReplayMutationAbort(signal);
  if (!signal) return operation();

  let listener: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(signal, () => {
      const error = new Error("PRIVATE_REPLAY_ABORTED");
      error.name = "AbortError";
      reject(error);
    });
  });
  try {
    return await Promise.race([aborted, operation()]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

async function authorized(
  cleanup: Cleanup,
  object: PrivateReplayObject | null,
  signal?: AbortSignal,
) {
  checkReplayMutationAbort(signal);
  let allowed;
  try {
    switch (cleanup.kind) {
      case "missing":
        allowed = await cleanup.authorize();
        break;
      case "exact":
        allowed = object !== null && (await cleanup.authorize({ ...object }));
        break;
      case "purge":
        allowed = await cleanup.authorize(object?.version ?? cleanup.target.version);
        break;
    }
  } catch {
    checkReplayMutationAbort(signal);
    throw new Error("PRIVATE_REPLAY_AUTHORIZATION_ERROR");
  }
  checkReplayMutationAbort(signal);
  return allowed === true;
}

export class CoordinatedR2ReplayStorage implements PrivateReplayStorage {
  private readonly namespace: string;
  private readonly readBucket: PrivateR2ReplayBucket;
  private readonly reader: ObjectReplayReader;

  constructor(
    bucket: PrivateR2ReplayBucket,
    private readonly mutations: ExclusiveReplayNamespaceMutations,
    private readonly ledger: ReplayMutationLedger,
  ) {
    if (mutations.mode !== "exclusive-namespace") {
      throw new Error("PRIVATE_REPLAY_MUTATION_AUTHORITY_REQUIRED");
    }
    this.namespace = mutations.namespace;
    requireReplayMutationNamespace(this.namespace);
    this.readBucket = {
      head: async (key) => {
        const object = await bucket.head(key);
        if (object && usesEtagAsVersion(object)) throw new Error("PRIVATE_REPLAY_CORRUPT");
        return object;
      },
      get: (key, options) => bucket.get(key, options),
    };
    this.reader = new ObjectReplayReader(new R2ReplayReadTransport(this.readBucket));
  }

  head(key: string, version?: string) {
    return this.reader.head(key, version);
  }

  readPinned(...args: Parameters<PrivateReplayStorage["readPinned"]>) {
    return this.reader.readPinned(...args);
  }

  async createImmutable(key: string, source: AsyncIterable<Uint8Array>, options: WriteOptions) {
    const address = { namespace: this.namespace, key };
    const { signal, sha256, byteLength } = options;
    let fenced = false;
    const writer = new R2ReplayWriter({
      ...this.readBucket,
      put: async (_key, value, putOptions) => {
        const result = await this.ledger.runWrite(
          address,
          async (attempt) => {
            const receipt = await this.mutations.put(attempt, value, putOptions);
            if (receipt !== null) {
              const checksum = receipt?.checksums?.sha256;
              if (
                receipt?.key !== key ||
                !validVersion(receipt.version) ||
                usesEtagAsVersion(receipt) ||
                receipt.size !== byteLength ||
                !(checksum instanceof ArrayBuffer) ||
                checksum.byteLength !== 32 ||
                Buffer.from(checksum).toString("hex") !== sha256
              ) {
                throw new Error("PRIVATE_REPLAY_CORRUPT");
              }
            }
            return receipt;
          },
          signal,
        );
        if (result.status === "settled") return result.receipt;
        fenced = result.status === "fenced";
        throw new Error("PRIVATE_REPLAY_STORAGE_ERROR");
      },
    });
    try {
      const object = await writer.createImmutable(key, source, { signal, sha256, byteLength });
      fenced = (await abortable(signal, () => this.ledger.read(address))).fenced;
      checkReplayMutationAbort(signal);
      if (!fenced) return object;
    } catch (error) {
      checkReplayMutationAbort(signal);
      if (!fenced) throw error;
    }
    throw new Error("PRIVATE_REPLAY_KEY_CONFLICT");
  }

  async deleteExact(reference: PrivateReplayObject, authorize: CleanupAuthority) {
    const target = { ...reference };
    requireTarget(target, false);
    return (await this.cleanup({ kind: "exact", target, authorize })) === "deleted";
  }

  async fenceMissing(key: string, authorize: () => boolean | Promise<boolean>) {
    return (await this.cleanup({ kind: "missing", key, authorize })) === "absent";
  }

  async purgeKey(target: PurgeTarget, authorize: PurgeAuthority, signal?: AbortSignal) {
    const expected = { ...target };
    requireTarget(expected, true);
    const cleanup: Cleanup = { kind: "purge", target: expected, authorize };
    return abortable(signal, () => this.cleanup(cleanup, signal));
  }

  private async cleanup(cleanup: Cleanup, signal?: AbortSignal): Promise<PurgeResult> {
    const key = cleanup.kind === "missing" ? cleanup.key : cleanup.target.key;
    const address: ReplayMutationAddress = { namespace: this.namespace, key };
    const observed = await this.ledger.read(address);
    checkReplayMutationAbort(signal);
    const object = await this.reader.head(key);
    checkReplayMutationAbort(signal);
    if (conflict(cleanup, object)) return "conflict";
    if (!(await authorized(cleanup, object, signal))) return "denied";
    const fence = observed.fenced ? observed : await this.ledger.fence(address, observed.revision);
    checkReplayMutationAbort(signal);
    if (!fence || fence.pending.length > 0) return "pending";

    // The unchanged revision and permanent fence exclude every later PUT. Only deletions can
    // change the generation now. Refresh authority after acquiring the fence, before removal.
    if (!object) return "absent";
    if (!observed.fenced && !(await authorized(cleanup, object, signal))) return "denied";
    try {
      await this.mutations.delete(key);
    } catch {
      checkReplayMutationAbort(signal);
      return "pending";
    }
    checkReplayMutationAbort(signal);
    const remaining = await this.reader.head(key);
    checkReplayMutationAbort(signal);
    if (!remaining) return "deleted";
    return conflict(cleanup, remaining) ? "conflict" : "pending";
  }
}
