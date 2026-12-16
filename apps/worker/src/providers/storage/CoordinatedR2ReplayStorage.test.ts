import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import {
  CoordinatedR2ReplayStorage,
  type ExclusiveReplayNamespaceMutations,
} from "./CoordinatedR2ReplayStorage";
import type { PrivateR2ReplayBucket } from "./R2ReplayReadTransport";
import {
  ReplayMutationLedger,
  type ReplayMutationState,
  type ReplayMutationStore,
} from "./ReplayMutationLedger";

const key = "private/chapter/replay";
const namespace = "account-a:replays";
const address = { namespace, key };
const bytes = Buffer.from("synthetic replay");
const content = {
  byteLength: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
};
const unpinned = { key, ...content, version: null };
const allow = () => true;
type BucketObject = NonNullable<Awaited<ReturnType<PrivateR2ReplayBucket["head"]>>>;

function barrier() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

async function* source() {
  yield bytes.subarray(0, 5);
  yield bytes.subarray(5);
}

function fixture() {
  const rows = new Map<string, ReplayMutationState>();
  let observer: ((row: ReplayMutationState) => void) | undefined;
  const store: ReplayMutationStore = {
    async transact(address, transition) {
      const id = JSON.stringify([address.namespace, address.key]);
      const { result, next } = transition(rows.get(id) ?? null);
      if (next) {
        rows.set(id, next);
        observer?.(next);
      }
      return result;
    },
  };

  function bucketFixture(physicalNamespace = namespace) {
    const objects = new Map<string, { object: BucketObject; body: Uint8Array }>();
    let generations = 0;
    function install(key: string, value: Uint8Array, sha256: string) {
      const body = Uint8Array.from(value);
      const object: BucketObject = {
        key,
        size: body.length,
        version: `generation-${++generations}`,
        httpEtag: `"${createHash("md5").update(body).digest("hex")}"`,
        checksums: { sha256: Uint8Array.from(Buffer.from(sha256, "hex")).buffer },
      };
      objects.set(key, { object, body });
      return object;
    }
    const put = vi.fn<ExclusiveReplayNamespaceMutations["put"]>(async (attempt, value, options) => {
      expect(attempt.namespace).toBe(physicalNamespace);
      expect(options.onlyIf.get("if-none-match")).toBe("*");
      expect(options.sha256).toBe(createHash("sha256").update(value).digest("hex"));
      if (objects.has(attempt.key)) return null;
      return install(attempt.key, value, options.sha256);
    });
    const remove = vi.fn(async (key: string) => {
      objects.delete(key);
    });
    const head = vi.fn<PrivateR2ReplayBucket["head"]>(
      async (key) => objects.get(key)?.object ?? null,
    );
    const get: PrivateR2ReplayBucket["get"] = async (key, { onlyIf, range }) => {
      const found = objects.get(key);
      if (!found) return null;
      const { object, body } = found;
      if (object.httpEtag !== `"${onlyIf.etagMatches}"`) return object;
      return {
        ...object,
        range,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body.slice(range.offset, range.offset + range.length));
            controller.close();
          },
        }),
      };
    };
    const bucket = { head, get };
    const mutations = {
      mode: "exclusive-namespace" as const,
      namespace: physicalNamespace,
      put,
      delete: remove,
    };
    return {
      bucket,
      mutations,
      install,
      head,
      put,
      remove,
      open: () =>
        new CoordinatedR2ReplayStorage(bucket, mutations, new ReplayMutationLedger(store)),
    };
  }

  return {
    ...bucketFixture(),
    bucketFixture,
    store,
    ledger: () => new ReplayMutationLedger(store),
    observe(observerCallback: (row: ReplayMutationState) => void) {
      observer = observerCallback;
    },
  };
}

describe("CoordinatedR2ReplayStorage", () => {
  it("rejects a shared namespace mutation strategy", () => {
    const { bucket, ledger, mutations } = fixture();
    expect(() =>
      Reflect.construct(CoordinatedR2ReplayStorage, [
        bucket,
        { ...mutations, mode: "shared" },
        ledger(),
      ]),
    ).toThrow(/^PRIVATE_REPLAY_MUTATION_AUTHORITY_REQUIRED$/);
  });

  it("converges duplicate conditional writes and reads exact native generation, hash and length", async () => {
    const f = fixture();
    const first = await f.open().createImmutable(key, source(), content);
    await expect(f.open().createImmutable(key, source(), content)).resolves.toEqual(first);
    expect(first).toEqual({ key, ...content, version: "generation-1" });
    await expect(
      buffer(await f.open().readPinned(first, { offset: 1, length: 5 })),
    ).resolves.toEqual(bytes.subarray(1, 6));
    await expect(
      f.open().readPinned({ ...first, byteLength: first.byteLength - 1 }),
    ).rejects.toThrow(/^PRIVATE_REPLAY_REFERENCE_MISMATCH$/);
    await expect(f.open().readPinned({ ...first, sha256: "a".repeat(64) })).rejects.toThrow(
      /^PRIVATE_REPLAY_REFERENCE_MISMATCH$/,
    );
    expect((await f.ledger().read(address)).pending).toEqual([]);
  });

  it("keeps an aborted delayed PUT pending across restart despite a clean HEAD, then purges its commit", async () => {
    const f = fixture();
    const entered = barrier();
    const release = barrier();
    const settled = barrier();
    f.observe((state) => {
      if (state.fenced && state.pending.length === 0) settled.open();
    });
    const put = f.put.getMockImplementation()!;
    f.put.mockImplementationOnce(async (...args) => {
      entered.open();
      await release.wait;
      return put(...args);
    });
    const controller = new AbortController();
    const write = f
      .open()
      .createImmutable(key, source(), { ...content, signal: controller.signal });
    await entered.wait;
    controller.abort();
    await expect(write).rejects.toMatchObject({
      name: "AbortError",
      message: "PRIVATE_REPLAY_ABORTED",
    });
    const reopened = f.open();
    await expect(reopened.head(key)).resolves.toBeNull();
    await expect(reopened.purgeKey(unpinned, allow)).resolves.toBe("pending");
    expect(await f.ledger().read(address)).toMatchObject({
      fenced: true,
      pending: [expect.any(String)],
    });
    await expect(reopened.createImmutable(key, source(), content)).rejects.toThrow(
      /^PRIVATE_REPLAY_KEY_CONFLICT$/,
    );
    expect(f.put).toHaveBeenCalledOnce();
    expect(f.remove).not.toHaveBeenCalled();
    release.open();
    await settled.wait;
    const authorize = vi.fn(allow);
    await expect(f.open().purgeKey(unpinned, authorize)).resolves.toBe("deleted");
    expect(authorize).toHaveBeenCalledWith("generation-1");
    await expect(f.open().purgeKey(unpinned, allow)).resolves.toBe("absent");
    expect(f.remove).toHaveBeenCalledOnce();
    await expect(f.open().createImmutable(key, source(), content)).rejects.toThrow(
      /^PRIVATE_REPLAY_KEY_CONFLICT$/,
    );
  });

  it("keeps a lost PUT reply pending even with a matching object and duplicate adoption", async () => {
    const f = fixture();
    const put = f.put.getMockImplementation()!;
    f.put.mockImplementationOnce(async (...args) => {
      await put(...args);
      throw new Error("synthetic lost reply with private detail");
    });
    await expect(f.open().createImmutable(key, source(), content)).rejects.toThrow(
      /^PRIVATE_REPLAY_STORAGE_ERROR$/,
    );
    const object = await f.open().createImmutable(key, source(), content);
    const [attempt] = f.put.mock.calls[0]!;
    expect((await f.ledger().read(address)).pending).toEqual([attempt.attemptId]);
    await expect(f.open().purgeKey(object, allow)).resolves.toBe("pending");
    expect(f.remove).not.toHaveBeenCalled();
    await expect(f.ledger().reconcileWrite(attempt, async () => null)).resolves.toBe(false);
    await expect(
      f.ledger().reconcileWrite(attempt, async (proved) => ({ ...proved, outcome: "committed" })),
    ).resolves.toBe(true);
    await expect(f.open().purgeKey(object, allow)).resolves.toBe("deleted");
  });

  it("does not fence an observation invalidated by a competing admission during authorization", async () => {
    const f = fixture();
    const entered = barrier();
    const release = barrier();
    const authorization = vi.fn(async () => {
      entered.open();
      await release.wait;
      return true;
    });
    const purge = f.open().purgeKey(unpinned, authorization);
    await entered.wait;
    expect(authorization).toHaveBeenCalledWith(null);
    const winner = await f.open().createImmutable(key, source(), content);
    release.open();
    await expect(purge).resolves.toBe("pending");
    expect(await f.ledger().read(address)).toMatchObject({ fenced: false });
    expect(f.remove).not.toHaveBeenCalled();
    const fresh = vi.fn((version: string | null) => version === winner.version);
    await expect(f.open().purgeKey(unpinned, fresh)).resolves.toBe("deleted");
    expect(fresh.mock.calls).toEqual([[winner.version], [winner.version]]);
  });

  it("rejects a stale generation even when a newer object has the same ETag, checksum and length", async () => {
    const f = fixture();
    // Seed migration-like state before the exclusive adapter owns the physical namespace.
    const old = f.install(key, bytes, content.sha256);
    const newer = f.install(key, bytes, content.sha256);
    expect(newer.httpEtag).toBe(old.httpEtag);
    expect(newer.version).not.toBe(old.version);
    const stale = { key, ...content, version: old.version };
    const authorize = vi.fn(allow);
    await expect(f.open().purgeKey(stale, authorize)).resolves.toBe("conflict");
    await expect(f.open().deleteExact(stale, authorize)).resolves.toBe(false);
    await expect(f.open().readPinned(stale)).rejects.toThrow(/^PRIVATE_REPLAY_VERSION_MISSING$/);
    const current = { ...stale, version: newer.version };
    await expect(
      f.open().purgeKey({ ...current, sha256: "f".repeat(64) }, authorize),
    ).resolves.toBe("conflict");
    await expect(f.open().purgeKey({ ...current, byteLength: 0 }, authorize)).resolves.toBe(
      "conflict",
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
    expect((await f.ledger().read(address)).fenced).toBe(false);
    await expect(f.open().head(key)).resolves.toEqual(current);
  });

  it("rejects an ETag presented as the native generation before authorizing cleanup", async () => {
    const f = fixture();
    const stored = f.install(key, bytes, content.sha256);
    f.head.mockResolvedValueOnce({ ...stored, version: stored.httpEtag.slice(1, -1) });
    const authorize = vi.fn(allow);
    await expect(f.open().purgeKey(unpinned, authorize)).rejects.toThrow(
      /^PRIVATE_REPLAY_STORAGE_ERROR$/,
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
    expect((await f.ledger().read(address)).fenced).toBe(false);
  });

  it("requires fresh strict authorization for fence, removal and absent retries", async () => {
    const f = fixture();
    const object = await f.open().createImmutable(key, source(), content);
    const deny = vi.fn(() => false);
    await expect(f.open().purgeKey(object, deny)).resolves.toBe("denied");
    await expect(f.open().fenceMissing(key, allow)).resolves.toBe(false);
    expect(f.remove).not.toHaveBeenCalled();
    expect((await f.ledger().read(address)).fenced).toBe(false);
    const revoke = vi.fn(allow).mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(f.open().purgeKey(object, revoke)).resolves.toBe("denied");
    expect((await f.ledger().read(address)).fenced).toBe(true);
    expect(f.remove).not.toHaveBeenCalled();
    const exact = vi.fn(allow);
    await expect(f.open().deleteExact(object, exact)).resolves.toBe(true);
    expect(exact).toHaveBeenCalledWith(object);
    await expect(f.open().deleteExact(object, exact)).resolves.toBe(false);
    await expect(f.open().purgeKey(object, deny)).resolves.toBe("denied");
    expect(deny.mock.calls).toEqual([[object.version], [object.version]]);
    expect(f.remove).toHaveBeenCalledOnce();
  });

  it("normalizes an ambiguous DELETE reply and confirms absence on a freshly authorized retry", async () => {
    const f = fixture();
    const object = await f.open().createImmutable(key, source(), content);
    const remove = f.remove.getMockImplementation()!;
    f.remove.mockImplementationOnce(async (key) => {
      await remove(key);
      throw new Error("private provider reply");
    });
    await expect(f.open().purgeKey(object, allow)).resolves.toBe("pending");
    const authorize = vi.fn(allow);
    await expect(f.open().purgeKey(object, authorize)).resolves.toBe("absent");
    expect(authorize).toHaveBeenCalledWith(object.version);
    expect(f.remove).toHaveBeenCalledOnce();
  });

  it("keeps independent physical namespaces separate and fences missing only after authorization", async () => {
    const f = fixture();
    const other = f.bucketFixture("account-b:replays");
    await expect(f.open().fenceMissing(key, () => false)).resolves.toBe(false);
    expect((await f.ledger().read(address)).fenced).toBe(false);
    await expect(f.open().fenceMissing(key, allow)).resolves.toBe(true);
    await expect(f.open().createImmutable(key, source(), content)).rejects.toThrow(
      /^PRIVATE_REPLAY_KEY_CONFLICT$/,
    );
    await expect(other.open().createImmutable(key, source(), content)).resolves.toMatchObject(
      content,
    );
    expect(f.put).not.toHaveBeenCalled();
    expect(other.put).toHaveBeenCalledOnce();
  });

  it("honors an abort during authorization and never forwards the custom reason", async () => {
    const f = fixture();
    const object = await f.open().createImmutable(key, source(), content);
    const entered = barrier();
    const release = barrier();
    const controller = new AbortController();
    const authorize = vi.fn(async () => {
      entered.open();
      await release.wait;
      return true;
    });
    const purge = f.open().purgeKey(object, authorize, controller.signal);
    await entered.wait;
    controller.abort(new Error("private reason"));
    await expect(purge).rejects.toMatchObject({
      name: "AbortError",
      message: "PRIVATE_REPLAY_ABORTED",
    });
    release.open();
    await release.wait;
    expect(f.remove).not.toHaveBeenCalled();
    expect((await f.ledger().read(address)).fenced).toBe(false);
  });

  it("still observes abort while the final write fence check is blocked", async () => {
    const f = fixture();
    const entered = barrier();
    const release = barrier();
    const finished = barrier();
    let transactions = 0;
    const ledger = new ReplayMutationLedger({
      async transact(address, transition) {
        if (++transactions === 3) {
          entered.open();
          await release.wait;
          finished.open();
        }
        return f.store.transact(address, transition);
      },
    });
    const storage = new CoordinatedR2ReplayStorage(f.bucket, f.mutations, ledger);
    const controller = new AbortController();
    const write = storage.createImmutable(key, source(), { ...content, signal: controller.signal });
    await entered.wait;
    controller.abort(new Error("private reason"));
    await expect(write).rejects.toMatchObject({
      name: "AbortError",
      message: "PRIVATE_REPLAY_ABORTED",
    });
    release.open();
    await finished.wait;
    await expect(f.open().purgeKey(unpinned, allow)).resolves.toBe("deleted");
  });

  it("rejects malformed keys, versions and content before admission or cleanup authority", async () => {
    const f = fixture();
    const authorize = vi.fn(allow);
    await expect(f.open().createImmutable("../replay", source(), content)).rejects.toThrow(
      /^PRIVATE_REPLAY_INVALID_KEY$/,
    );
    await expect(f.open().purgeKey({ ...unpinned, version: "null" }, authorize)).rejects.toThrow(
      /^PRIVATE_REPLAY_INVALID_VERSION$/,
    );
    await expect(
      f.open().purgeKey({ ...unpinned, sha256: "a".repeat(65) }, authorize),
    ).rejects.toThrow(/^PRIVATE_REPLAY_INVALID_CONTENT$/);
    await expect(
      f.open().purgeKey({ ...unpinned, byteLength: 64 * 1024 ** 2 + 1 }, authorize),
    ).rejects.toThrow(/^PRIVATE_REPLAY_INVALID_CONTENT$/);
    expect(authorize).not.toHaveBeenCalled();
    expect(f.put).not.toHaveBeenCalled();
    expect(f.head).not.toHaveBeenCalled();
  });
});
