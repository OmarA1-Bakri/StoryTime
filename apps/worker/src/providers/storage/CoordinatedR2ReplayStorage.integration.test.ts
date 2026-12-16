import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CoordinatedR2ReplayStorage,
  type ExclusiveReplayNamespaceMutations,
} from "./CoordinatedR2ReplayStorage";
import type { PrivateR2ReplayBucket } from "./R2ReplayReadTransport";
import { ReplayMutationLedger, type ReplayWriteEvidenceSource } from "./ReplayMutationLedger";
import { SqliteReplayMutationStore } from "./SqliteReplayMutationStore";

const address = { namespace: "synthetic:replays", key: "private/chapter/replay" };
const bytes = Buffer.from("synthetic replay");
const content = {
  byteLength: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
};
const target = { key: address.key, ...content, version: null };
type BucketObject = NonNullable<Awaited<ReturnType<PrivateR2ReplayBucket["head"]>>>;

async function* source() {
  yield bytes;
}

function syntheticBucket() {
  let object: BucketObject | null = null;
  let generation = 0;

  function install(key: string, body: Uint8Array) {
    object = {
      key,
      size: body.byteLength,
      version: `generation-${++generation}`,
      httpEtag: `"${createHash("md5").update(body).digest("hex")}"`,
      checksums: { sha256: Uint8Array.from(createHash("sha256").update(body).digest()).buffer },
    };
    return object;
  }

  const put = vi
    .fn<ExclusiveReplayNamespaceMutations["put"]>()
    .mockRejectedValue(new Error("synthetic lost PUT reply"));
  const remove = vi.fn(async (key: string) => {
    if (object?.key === key) object = null;
  });
  const bucket: PrivateR2ReplayBucket = {
    head: async (key) => (object?.key === key ? object : null),
    get: async () => {
      throw new Error("unexpected synthetic GET");
    },
  };
  const mutations: ExclusiveReplayNamespaceMutations = {
    mode: "exclusive-namespace",
    namespace: address.namespace,
    put,
    delete: remove,
  };

  return { bucket, mutations, put, remove, install };
}

describe("coordinated replay cleanup with SQLite", () => {
  let directory: string;
  let path: string;
  let store: SqliteReplayMutationStore | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "storytime-coordinated-replay-"));
    path = join(directory, "ledger.db");
    SqliteReplayMutationStore.provision(path);
  });

  afterEach(() => {
    try {
      store?.close();
    } finally {
      store = undefined;
      rmSync(directory, { recursive: true });
    }
  });

  function reopen({ bucket, mutations }: ReturnType<typeof syntheticBucket>) {
    store?.close();
    store = undefined;
    store = SqliteReplayMutationStore.open(path);
    const ledger = new ReplayMutationLedger(store);
    return { ledger, storage: new CoordinatedR2ReplayStorage(bucket, mutations, ledger) };
  }

  it("keeps a lost PUT pending across reopen until exact evidence permits physical deletion", async () => {
    const bucket = syntheticBucket();
    const writer = reopen(bucket);
    await expect(writer.storage.createImmutable(address.key, source(), content)).rejects.toThrow(
      /^PRIVATE_REPLAY_STORAGE_ERROR$/,
    );
    expect(bucket.put).toHaveBeenCalledOnce();
    const [attempt, body, options] = bucket.put.mock.calls[0]!;
    expect(attempt).toMatchObject(address);
    expect(options.onlyIf.get("if-none-match")).toBe("*");
    expect(options.sha256).toBe(content.sha256);
    expect(Buffer.from(body)).toEqual(bytes);

    const { ledger, storage } = reopen(bucket);
    const admitted = { revision: 1, fenced: false, pending: [attempt.attemptId] };
    expect(await ledger.read(address)).toEqual(admitted);
    await expect(storage.head(address.key)).resolves.toBeNull();
    const authorizeMissing = vi.fn((version: string | null) => version === null);
    await expect(storage.purgeKey(target, authorizeMissing)).resolves.toBe("pending");
    expect(authorizeMissing.mock.calls).toEqual([[null]]);
    const fenced = { ...admitted, revision: 2, fenced: true };
    expect(await ledger.read(address)).toEqual(fenced);
    await expect(ledger.fence(address, admitted.revision)).resolves.toBeNull();
    expect(bucket.remove).not.toHaveBeenCalled();

    // The already-submitted request commits after the worker lost its reply and closed SQLite.
    const committed = bucket.install(attempt.key, body);
    const pinned = { ...target, version: committed.version };
    const authorizeExact = vi.fn((version: string | null) => version === pinned.version);
    await expect(storage.head(address.key)).resolves.toEqual(pinned);
    await expect(storage.purgeKey(pinned, authorizeExact)).resolves.toBe("pending");

    const receipt = { ...attempt, outcome: "committed" as const };
    for (const evidence of [
      null,
      { ...receipt, namespace: "other:replays" },
      { ...receipt, key: "private/other/replay" },
      { ...receipt, attemptId: randomUUID() },
    ]) {
      await expect(ledger.reconcileWrite(attempt, async () => evidence)).resolves.toBe(false);
      expect(await ledger.read(address)).toEqual(fenced);
    }
    await expect(storage.purgeKey(pinned, authorizeExact)).resolves.toBe("pending");
    expect(bucket.remove).not.toHaveBeenCalled();

    const prove = vi.fn<ReplayWriteEvidenceSource>().mockResolvedValue(receipt);
    await expect(ledger.reconcileWrite(attempt, prove)).resolves.toBe(true);
    await expect(ledger.reconcileWrite(attempt, prove)).resolves.toBe(false);
    expect(prove.mock.calls).toEqual([[attempt]]);
    const settled = { revision: 3, fenced: true, pending: [] };
    expect(await ledger.read(address)).toEqual(settled);
    await expect(storage.purgeKey(pinned, () => false)).resolves.toBe("denied");
    expect(bucket.remove).not.toHaveBeenCalled();
    authorizeExact.mockClear();
    await expect(storage.purgeKey(pinned, authorizeExact)).resolves.toBe("deleted");
    expect(authorizeExact.mock.calls).toEqual([[committed.version]]);
    expect(bucket.remove.mock.calls).toEqual([[address.key]]);
    await expect(bucket.bucket.head(address.key)).resolves.toBeNull();

    const restarted = reopen(bucket);
    expect(await restarted.ledger.read(address)).toEqual(settled);
    await expect(restarted.storage.createImmutable(address.key, source(), content)).rejects.toThrow(
      /^PRIVATE_REPLAY_KEY_CONFLICT$/,
    );
    authorizeExact.mockClear();
    await expect(restarted.storage.purgeKey(pinned, authorizeExact)).resolves.toBe("absent");
    expect(authorizeExact.mock.calls).toEqual([[committed.version]]);
    expect(bucket.put).toHaveBeenCalledOnce();
    expect(bucket.remove).toHaveBeenCalledOnce();
    expect(await restarted.ledger.read(address)).toEqual(settled);
  });

  it("preserves an identical-content replacement under stale generation authority", async () => {
    const bucket = syntheticBucket();
    // Model a preexisting replacement before the coordinated adapter owns the namespace.
    const old = bucket.install(address.key, bytes);
    const current = bucket.install(address.key, bytes);
    expect(current).toMatchObject({
      httpEtag: old.httpEtag,
      checksums: old.checksums,
      size: old.size,
    });
    expect(current.version).not.toBe(old.version);
    const { ledger, storage } = reopen(bucket);
    const authorizeStale = vi.fn((version: string | null) => version === old.version);
    await expect(
      storage.purgeKey({ ...target, version: old.version }, authorizeStale),
    ).resolves.toBe("conflict");
    expect(authorizeStale).not.toHaveBeenCalled();
    await expect(storage.purgeKey(target, authorizeStale)).resolves.toBe("denied");
    expect(authorizeStale.mock.calls).toEqual([[current.version]]);
    expect(bucket.remove).not.toHaveBeenCalled();
    expect(await ledger.read(address)).toEqual({ revision: 0, fenced: false, pending: [] });
    await expect(reopen(bucket).storage.head(address.key)).resolves.toEqual({
      ...target,
      version: current.version,
    });
  });
});
