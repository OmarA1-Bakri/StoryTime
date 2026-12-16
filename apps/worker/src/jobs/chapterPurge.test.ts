import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootWorker } from "../index";
import { logger } from "../logger";
import {
  createChapterPurgeClient,
  type ChapterPurgeClaim,
  type ChapterPurgeClient,
} from "../providers/chapterPurgeClient";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "../providers/storage/LocalIllustrationIdentity";
import { LocalPrivateReplayStorage } from "../providers/storage/PrivateReplayStorage";
import { runChapterPurgePass } from "./chapterPurge";

const pollClock = vi.hoisted(() => ({
  wait: undefined as ((ms: number, signal: AbortSignal) => Promise<void>) | undefined,
}));
vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout<T>(ms: number, value: T, options?: { signal?: AbortSignal }) {
      if (pollClock.wait && options?.signal) {
        return pollClock.wait(ms, options.signal).then(() => value);
      }
      return actual.setTimeout(ms, value, options);
    },
  };
});

const key = "test/family-a/chapter-a/replay.mp4";
const siblingKey = "test/family-a/chapter-b/replay.mp4";
const illustrationKey = `private/illustrations/v1/${"a".repeat(64)}.webp`;
const otherId = "77fb35f9-a384-4bea-8096-8aac8a3c5220";
const fixtureBytes = Buffer.from("synthetic private fixture");
const fixtureMetadata = {
  byteLength: fixtureBytes.length,
  sha256: createHash("sha256").update(fixtureBytes).digest("hex"),
};
const fence = { deletionId: "deletion-a", targetId: "target-a", attempt: 1 };
const draft = {
  fence,
  target: { kind: "object" as const, key, versionId: null, ...fixtureMetadata },
} satisfies ChapterPurgeClaim;

function markedIllustration(localStoreId: string, versionId: string | null = null) {
  return {
    fence,
    target: { ...draft.target, key: illustrationKey, versionId, localStoreId },
  } satisfies ChapterPurgeClaim;
}
const capture = {
  fence,
  target: {
    kind: "capture" as const,
    environment: "test" as const,
    familyId: "family-a",
    chapterId: "chapter-a",
    recordingId: "recording-a",
    segmentId: "segment-a",
    egressId: "egress-a",
    key: `chapter-egress/v1/test/remote-microphone/${"a".repeat(64)}-synthetic.ogg`,
    ...fixtureMetadata,
  },
} satisfies ChapterPurgeClaim;

async function* fixtureBody() {
  yield fixtureBytes;
}

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

function queueFor(claim: ChapterPurgeClaim = draft) {
  return {
    listReady: vi.fn<ChapterPurgeClient["listReady"]>().mockResolvedValue([fence.deletionId]),
    claim: vi.fn<ChapterPurgeClient["claim"]>().mockResolvedValue(claim),
    heartbeat: vi.fn<ChapterPurgeClient["heartbeat"]>().mockResolvedValue(true),
    authorize: vi.fn<ChapterPurgeClient["authorize"]>().mockResolvedValue(true),
    commit: vi.fn<ChapterPurgeClient["commit"]>().mockResolvedValue("committed"),
    reconcile: vi.fn<ChapterPurgeClient["reconcile"]>().mockResolvedValue("partial"),
  };
}

let root: string;
let storage: LocalPrivateReplayStorage;
let signal: AbortSignal;

beforeEach(async () => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  root = await mkdtemp(join(tmpdir(), "storytime-purge-tests-"));
  storage = new LocalPrivateReplayStorage({ rootDirectory: root });
  signal = new AbortController().signal;
});

afterEach(async () => {
  pollClock.wait = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (
    dirname(resolve(root)) !== resolve(tmpdir()) ||
    !basename(root).startsWith("storytime-purge-tests-")
  ) {
    throw new Error("Unexpected synthetic purge fixture directory");
  }
  await rm(root, { recursive: true, force: true });
});

describe("chapter purge executor", () => {
  it.each(["pending", "confirmed"] as const)(
    "defers a marked %s illustration for every unverified storage configuration",
    async (state) => {
      const expectedId = await provisionLocalIllustrationStore(root);
      const localIllustrationStore = { rootDirectory: root, expectedId };
      const guarded = createLocalIllustrationStorage(localIllustrationStore);
      const installed = await guarded.createImmutable(
        illustrationKey,
        fixtureBody(),
        fixtureMetadata,
      );
      const versionId = state === "confirmed" ? installed.version : null;
      const emptyRoot = await mkdtemp(join(root, "empty-root-"));
      const otherRoot = await mkdtemp(join(root, "wrong-root-"));
      await provisionLocalIllustrationStore(otherRoot);
      const purgeKey = vi.spyOn(storage, "purgeKey");

      for (const configuration of [
        undefined,
        { ...localIllustrationStore, expectedId: otherId },
        { ...localIllustrationStore, rootDirectory: emptyRoot },
        { ...localIllustrationStore, rootDirectory: otherRoot },
      ]) {
        const queue = queueFor(markedIllustration(expectedId, versionId));
        const report = vi.fn();
        await expect(
          runChapterPurgePass(
            { storage, queue, localIllustrationStore: configuration },
            signal,
            report,
          ),
        ).resolves.toBe(false);

        expect(queue.authorize).not.toHaveBeenCalled();
        expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "retryable" }, signal]]);
        expect(report.mock.calls).toEqual([["target_deferred"]]);
      }

      expect(purgeKey).not.toHaveBeenCalled();
      await expect(readdir(emptyRoot)).resolves.toEqual([]);
      await expect(buffer(await guarded.readPinned(installed))).resolves.toEqual(fixtureBytes);
    },
  );

  it.each(["pending", "confirmed"] as const)(
    "deletes a marked %s illustration and retries a lost receipt from the same store",
    async (state) => {
      const expectedId = await provisionLocalIllustrationStore(root);
      const config = { rootDirectory: root, expectedId };
      const guarded = createLocalIllustrationStorage(config);
      const installed = await guarded.createImmutable(
        illustrationKey,
        fixtureBody(),
        fixtureMetadata,
      );
      const claim = markedIllustration(
        expectedId,
        state === "confirmed" ? installed.version : null,
      );
      const queue = queueFor(claim);
      queue.commit.mockRejectedValue(new Error("synthetic unavailable receipt service"));
      const report = vi.fn();
      const purgeKey = vi.spyOn(storage, "purgeKey");

      await expect(
        runChapterPurgePass({ storage, queue, localIllustrationStore: config }, signal, report),
      ).resolves.toBe(false);
      expect(queue.authorize.mock.calls).toEqual([
        [{ fence, versionId: installed.version }, signal],
      ]);
      expect(queue.commit.mock.calls).toEqual([
        [{ fence, outcome: "deleted" }, signal],
        [{ fence, outcome: "deleted" }, signal],
      ]);
      expect(queue.reconcile).not.toHaveBeenCalled();
      expect(report.mock.calls).toEqual([["receipt_unconfirmed"]]);
      await expect(guarded.readPinned(installed)).rejects.toThrow("PRIVATE_REPLAY_VERSION_MISSING");

      const retryFence = { ...fence, attempt: 2 };
      const retryQueue = queueFor({ ...claim, fence: retryFence });
      await expect(
        runChapterPurgePass(
          { storage, queue: retryQueue, localIllustrationStore: { ...config } },
          signal,
          vi.fn(),
        ),
      ).resolves.toBe(true);
      expect(retryQueue.authorize.mock.calls).toEqual([
        [{ fence: retryFence, versionId: claim.target.versionId }, signal],
      ]);
      expect(retryQueue.commit.mock.calls).toEqual([
        [{ fence: retryFence, outcome: "absent" }, signal],
      ]);
      expect(purgeKey).not.toHaveBeenCalled();
    },
  );

  it("fences a late marked illustration writer before settling verified absence", async () => {
    const expectedId = await provisionLocalIllustrationStore(root);
    const config = { rootDirectory: root, expectedId };
    const started = barrier();
    const resume = barrier();
    async function* pausedBody() {
      started.release();
      await resume.reached;
      yield fixtureBytes;
    }
    const writer = createLocalIllustrationStorage(config)
      .createImmutable(illustrationKey, pausedBody(), fixtureMetadata)
      .catch((error: unknown) => error);
    const claim = markedIllustration(expectedId);
    const queue = queueFor(claim);
    try {
      await Promise.race([started.reached, writer]);
      await expect(
        runChapterPurgePass({ storage, queue, localIllustrationStore: config }, signal, vi.fn()),
      ).resolves.toBe(false);
      expect(queue.authorize.mock.calls).toEqual([[{ fence, versionId: null }, signal]]);
      expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "retryable" }, signal]]);
    } finally {
      resume.release();
      await writer;
    }
    expect(await writer).toMatchObject({ message: "PRIVATE_REPLAY_KEY_CONFLICT" });

    const retryFence = { ...fence, attempt: 2 };
    const retryQueue = queueFor({ ...claim, fence: retryFence });
    await expect(
      runChapterPurgePass(
        { storage, queue: retryQueue, localIllustrationStore: config },
        signal,
        vi.fn(),
      ),
    ).resolves.toBe(true);
    expect(retryQueue.commit.mock.calls).toEqual([
      [{ fence: retryFence, outcome: "absent" }, signal],
    ]);
    await expect(
      createLocalIllustrationStorage(config).createImmutable(
        illustrationKey,
        fixtureBody(),
        fixtureMetadata,
      ),
    ).rejects.toThrow("PRIVATE_REPLAY_KEY_CONFLICT");
  });

  it("fences a paused writer and waits for the unpublished candidate to clear before receipt", async () => {
    const started = barrier();
    const resume = barrier();
    async function* pausedBody() {
      started.release();
      await resume.reached;
      yield fixtureBytes;
    }

    const writer = storage.createImmutable(key, pausedBody(), fixtureMetadata);
    const writerOutcome = writer.catch((error: unknown) => error);
    const reopened = new LocalPrivateReplayStorage({ rootDirectory: root });
    const queue = queueFor();
    const report = vi.fn();
    try {
      await started.reached;
      await expect(runChapterPurgePass({ storage: reopened, queue }, signal, report)).resolves.toBe(
        false,
      );
      expect(queue.authorize.mock.calls).toEqual([[{ fence, versionId: null }, signal]]);
      expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "retryable" }, signal]]);
      expect(queue.reconcile.mock.calls).toEqual([[{ deletionId: fence.deletionId }, signal]]);
      expect(report.mock.calls).toEqual([["target_deferred"]]);
    } finally {
      resume.release();
      await writerOutcome;
    }
    expect(await writerOutcome).toMatchObject({ message: "PRIVATE_REPLAY_KEY_CONFLICT" });
    const retryFence = { ...fence, attempt: 2 };
    const retryQueue = queueFor({ ...draft, fence: retryFence });
    await expect(
      runChapterPurgePass({ storage: reopened, queue: retryQueue }, signal, vi.fn()),
    ).resolves.toBe(true);
    expect(retryQueue.commit.mock.calls).toEqual([
      [{ fence: retryFence, outcome: "absent" }, signal],
    ]);
    await expect(reopened.head(key)).resolves.toBeNull();
    await expect(reopened.createImmutable(key, fixtureBody(), fixtureMetadata)).rejects.toThrow(
      "PRIVATE_REPLAY_KEY_CONFLICT",
    );
  });

  it("recovers an installed draft missing its write receipt and leaves the sibling version readable", async () => {
    const installed = await storage.createImmutable(key, fixtureBody(), fixtureMetadata);
    const sibling = await storage.createImmutable(siblingKey, fixtureBody(), fixtureMetadata);
    const queue = queueFor();

    await expect(runChapterPurgePass({ storage, queue }, signal, vi.fn())).resolves.toBe(true);

    expect(queue.authorize.mock.calls).toEqual([[{ fence, versionId: installed.version }, signal]]);
    expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "deleted" }, signal]]);
    await expect(storage.head(key, installed.version)).resolves.toBeNull();
    const stream = await storage.readPinned(sibling);
    await expect(buffer(stream)).resolves.toEqual(fixtureBytes);
  });

  it("holds an ambiguous legacy candidate even when there is no visible body", async () => {
    const queue = queueFor();
    const hashedKey = createHash("sha256").update(key).digest("hex");
    await mkdir(join(root, hashedKey, "77fb35f9-a384-4bea-8096-8aac8a3c5220"), { recursive: true });

    await expect(runChapterPurgePass({ storage, queue }, signal, vi.fn())).resolves.toBe(false);

    expect(queue.authorize.mock.calls).toEqual([[{ fence, versionId: null }, signal]]);
    expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "retryable" }, signal]]);
    await expect(storage.head(key)).resolves.toBeNull();
  });

  it("preserves a different version at the same key even when its content matches", async () => {
    const existing = await storage.createImmutable(key, fixtureBody(), fixtureMetadata);
    const queue = queueFor({
      ...draft,
      target: { ...draft.target, versionId: "77fb35f9-a384-4bea-8096-8aac8a3c5220" },
    });
    const report = vi.fn();

    await expect(runChapterPurgePass({ storage, queue }, signal, report)).resolves.toBe(false);

    expect(queue.authorize).not.toHaveBeenCalled();
    expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "conflict" }, signal]]);
    expect(report.mock.calls).toEqual([["target_deferred"]]);
    await expect(storage.head(key)).resolves.toEqual(existing);
  });

  it("preserves a mismatched unreceipted body and makes no success receipt", async () => {
    const existing = await storage.createImmutable(key, fixtureBody(), fixtureMetadata);
    const queue = queueFor({ ...draft, target: { ...draft.target, byteLength: 1 } });

    await expect(runChapterPurgePass({ storage, queue }, signal, vi.fn())).resolves.toBe(false);

    expect(queue.authorize).not.toHaveBeenCalled();
    expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "conflict" }, signal]]);
    await expect(storage.head(key)).resolves.toEqual(existing);
  });

  it("skips storage entirely for a stale heartbeat", async () => {
    const purgeKey = vi.spyOn(storage, "purgeKey");
    const queue = queueFor();
    queue.heartbeat.mockResolvedValue(false);

    await expect(runChapterPurgePass({ storage, queue }, signal, vi.fn())).resolves.toBe(false);

    expect(purgeKey).not.toHaveBeenCalled();
    expect(queue.authorize).not.toHaveBeenCalled();
    expect(queue.commit).not.toHaveBeenCalled();
  });

  it("preserves installed content when renewal succeeds but final shared-reference or lease authority fails", async () => {
    const existing = await storage.createImmutable(key, fixtureBody(), fixtureMetadata);
    const queue = queueFor();
    queue.authorize.mockResolvedValue(false);

    await expect(runChapterPurgePass({ storage, queue }, signal, vi.fn())).resolves.toBe(false);

    expect(queue.authorize.mock.calls).toEqual([[{ fence, versionId: existing.version }, signal]]);
    expect(queue.commit).not.toHaveBeenCalled();
    await expect(storage.head(key)).resolves.toEqual(existing);
  });

  it("does not fence a missing key when the exact authorization is denied", async () => {
    const queue = queueFor();
    queue.authorize.mockResolvedValue(false);

    await expect(runChapterPurgePass({ storage, queue }, signal, vi.fn())).resolves.toBe(false);

    expect(queue.commit).not.toHaveBeenCalled();
    await expect(
      storage.createImmutable(key, fixtureBody(), fixtureMetadata),
    ).resolves.toMatchObject(fixtureMetadata);
  });

  it("recovers a lost receipt acknowledgement with one exact durable receipt", async () => {
    const installed = await storage.createImmutable(key, fixtureBody(), fixtureMetadata);
    const queue = queueFor({ ...draft, target: { ...draft.target, versionId: installed.version } });
    const receipts: unknown[] = [];
    queue.commit.mockImplementationOnce(async (command) => {
      receipts.push(command);
      throw new Error("synthetic lost acknowledgement");
    });
    queue.commit.mockImplementationOnce(async (command) => {
      expect(receipts).toEqual([command]);
      return "duplicate";
    });

    await expect(runChapterPurgePass({ storage, queue }, signal, vi.fn())).resolves.toBe(true);

    expect(queue.commit).toHaveBeenCalledTimes(2);
    expect(receipts).toEqual([{ fence, outcome: "deleted" }]);
    expect(queue.reconcile.mock.calls).toEqual([[{ deletionId: fence.deletionId }, signal]]);
  });

  it("reclaims an unreceipted physical delete after worker restart and authorizes the pinned absent version", async () => {
    const installed = await storage.createImmutable(key, fixtureBody(), fixtureMetadata);
    const pinned = { ...draft, target: { ...draft.target, versionId: installed.version } };
    const firstQueue = queueFor(pinned);
    firstQueue.commit.mockRejectedValue(new Error("synthetic unavailable receipt service"));
    const report = vi.fn();
    await expect(runChapterPurgePass({ storage, queue: firstQueue }, signal, report)).resolves.toBe(
      false,
    );
    expect(report.mock.calls).toEqual([["receipt_unconfirmed"]]);
    expect(firstQueue.reconcile).not.toHaveBeenCalled();

    const nextFence = { ...fence, attempt: 2 };
    const nextQueue = queueFor({ ...pinned, fence: nextFence });
    const reopened = new LocalPrivateReplayStorage({ rootDirectory: root });
    await expect(
      runChapterPurgePass({ storage: reopened, queue: nextQueue }, signal, vi.fn()),
    ).resolves.toBe(true);

    expect(nextQueue.authorize.mock.calls).toEqual([
      [{ fence: nextFence, versionId: installed.version }, signal],
    ]);
    expect(nextQueue.commit.mock.calls).toEqual([
      [{ fence: nextFence, outcome: "absent" }, signal],
    ]);
    await expect(reopened.createImmutable(key, fixtureBody(), fixtureMetadata)).rejects.toThrow(
      "PRIVATE_REPLAY_KEY_CONFLICT",
    );
  });

  it("reports a redacted retry when storage cannot prove deletion or absence", async () => {
    const queue = queueFor();
    vi.spyOn(storage, "purgeKey").mockRejectedValue(
      new Error("synthetic sensitive origin details"),
    );
    const report = vi.fn();

    await expect(runChapterPurgePass({ storage, queue }, signal, report)).resolves.toBe(false);

    expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "retryable" }, signal]]);
    expect(report.mock.calls).toEqual([["target_deferred"]]);
  });

  it("keeps a body when shutdown arrives during the authority check", async () => {
    const controller = new AbortController();
    const existing = await storage.createImmutable(key, fixtureBody(), fixtureMetadata);
    const queue = queueFor();
    queue.authorize.mockImplementation(async () => {
      controller.abort();
      return true;
    });

    await expect(runChapterPurgePass({ storage, queue }, controller.signal, vi.fn())).resolves.toBe(
      false,
    );

    expect(queue.commit).not.toHaveBeenCalled();
    await expect(storage.head(key)).resolves.toEqual(existing);
  });

  it("rejects a claim for another deletion before touching storage", async () => {
    const purgeKey = vi.spyOn(storage, "purgeKey");
    const queue = queueFor({ ...draft, fence: { ...fence, deletionId: "deletion-other" } });

    const report = vi.fn();
    await expect(runChapterPurgePass({ storage, queue }, signal, report)).resolves.toBe(false);

    expect(report.mock.calls).toEqual([["service_unavailable"]]);
    expect(purgeKey).not.toHaveBeenCalled();
    expect(queue.heartbeat).not.toHaveBeenCalled();
  });

  it.each(["claim", "heartbeat", "reconcile"] as const)(
    "continues to the independent deletion after %s throws",
    async (operation) => {
      const siblingFence = { ...fence, deletionId: "deletion-b", targetId: "target-b" };
      const installed = await storage.createImmutable(siblingKey, fixtureBody(), fixtureMetadata);
      const queue = queueFor();
      queue.listReady.mockResolvedValue([fence.deletionId, siblingFence.deletionId]);
      queue[operation].mockRejectedValueOnce(new Error("synthetic sensitive service details"));
      if (operation !== "claim") {
        queue.claim.mockResolvedValueOnce(operation === "reconcile" ? null : draft);
      }
      queue.claim.mockResolvedValueOnce({
        fence: siblingFence,
        target: { ...draft.target, key: siblingKey, versionId: installed.version },
      });
      const report = vi.fn();

      await expect(runChapterPurgePass({ storage, queue }, signal, report)).resolves.toBe(true);

      expect(report.mock.calls).toEqual([["service_unavailable"]]);
      expect(queue.authorize.mock.calls).toEqual([
        [{ fence: siblingFence, versionId: installed.version }, signal],
      ]);
      expect(queue.commit.mock.calls).toEqual([
        [{ fence: siblingFence, outcome: "deleted" }, signal],
      ]);
      expect(queue.reconcile).toHaveBeenLastCalledWith(
        { deletionId: siblingFence.deletionId },
        signal,
      );
      await expect(storage.head(siblingKey, installed.version)).resolves.toBeNull();
    },
  );

  it("preserves confirmed progress when reconciliation fails", async () => {
    const queue = queueFor();
    queue.reconcile.mockRejectedValueOnce(new Error("synthetic sensitive reconciliation details"));
    const report = vi.fn();
    await expect(runChapterPurgePass({ storage, queue }, signal, report)).resolves.toBe(true);
    expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "absent" }, signal]]);
    expect(report.mock.calls).toEqual([["service_unavailable"]]);
  });

  it("propagates shutdown during a failed claim without starting a sibling", async () => {
    const controller = new AbortController();
    const reason = new Error("synthetic shutdown");
    const queue = queueFor();
    queue.listReady.mockResolvedValue([fence.deletionId, "deletion-b"]);
    queue.claim.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw new Error("synthetic aborted claim");
    });
    const report = vi.fn();

    await expect(runChapterPurgePass({ storage, queue }, controller.signal, report)).rejects.toBe(
      reason,
    );
    expect(queue.claim.mock.calls).toEqual([
      [{ deletionId: fence.deletionId, captureEnabled: false }, controller.signal],
    ]);
    expect(queue.heartbeat).not.toHaveBeenCalled();
    expect(queue.reconcile).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("refuses production before requesting work", async () => {
    vi.stubEnv("APP_ENV", "production");
    const queue = queueFor();

    await expect(runChapterPurgePass({ storage, queue }, signal, vi.fn())).rejects.toThrow(
      "chapter_purge_sandbox_disabled",
    );

    expect(queue.listReady).not.toHaveBeenCalled();
  });

  it.each(["duplicate", "stale"] as const)(
    "passes the exact capture claim and handles a %s receipt after a lost acknowledgement",
    async (disposition) => {
      const captureFence = { ...fence, targetId: "raw-segment-target", attempt: 7 };
      const queue = queueFor({ ...capture, fence: captureFence });
      queue.listReady.mockResolvedValue([captureFence.deletionId, captureFence.deletionId]);
      queue.commit.mockRejectedValueOnce(new Error("synthetic lost acknowledgement"));
      queue.commit.mockResolvedValueOnce(disposition);
      const purgeKey = vi.spyOn(storage, "purgeKey");
      const closeExact = vi.fn(
        async (
          _target: typeof capture.target,
          authorize: () => Promise<boolean>,
          _signal: AbortSignal,
          claimFence: ChapterPurgeClaim["fence"],
        ): Promise<"deleted" | "lease_lost"> => {
          if (claimFence !== captureFence) return "lease_lost";
          return (await authorize()) ? "deleted" : "lease_lost";
        },
      );
      const captureClosure = { closeExact, inspectExact: vi.fn() };
      const report = vi.fn();

      await expect(
        runChapterPurgePass({ storage, queue, captureClosure }, signal, report),
      ).resolves.toBe(disposition === "duplicate");

      expect(queue.claim.mock.calls).toEqual([
        [{ deletionId: captureFence.deletionId, captureEnabled: true }, signal],
      ]);
      expect(queue.heartbeat.mock.calls).toEqual([[{ fence: captureFence }, signal]]);
      expect(closeExact.mock.calls).toEqual([
        [capture.target, expect.any(Function), signal, captureFence],
      ]);
      expect(closeExact.mock.calls[0]?.[3]).toBe(captureFence);
      expect(queue.authorize.mock.calls).toEqual([
        [{ fence: captureFence, versionId: null }, signal],
      ]);
      expect(captureClosure.inspectExact).not.toHaveBeenCalled();
      expect(purgeKey).not.toHaveBeenCalled();
      const receipt = { fence: captureFence, outcome: "deleted" };
      expect(queue.commit.mock.calls).toEqual([
        [receipt, signal],
        [receipt, signal],
      ]);
      expect(queue.commit.mock.calls[1]?.[0]).toBe(queue.commit.mock.calls[0]?.[0]);
      expect(queue.reconcile.mock.calls).toEqual(
        disposition === "duplicate" ? [[{ deletionId: captureFence.deletionId }, signal]] : [],
      );
      expect(report.mock.calls).toEqual(disposition === "stale" ? [["receipt_unconfirmed"]] : []);
    },
  );

  it("skips capture closure when the exact heartbeat is stale", async () => {
    const queue = queueFor(capture);
    queue.heartbeat.mockResolvedValue(false);
    const captureClosure = { closeExact: vi.fn(), inspectExact: vi.fn() };

    await expect(
      runChapterPurgePass({ storage, queue, captureClosure }, signal, vi.fn()),
    ).resolves.toBe(false);

    expect(queue.heartbeat.mock.calls).toEqual([[{ fence }, signal]]);
    expect(captureClosure.closeExact).not.toHaveBeenCalled();
    expect(captureClosure.inspectExact).not.toHaveBeenCalled();
    expect(queue.authorize).not.toHaveBeenCalled();
    expect(queue.commit).not.toHaveBeenCalled();
    expect(queue.reconcile).not.toHaveBeenCalled();
  });

  it("leaves capture bytes and receipts untouched when exact authority is rejected", async () => {
    const queue = queueFor(capture);
    queue.authorize.mockResolvedValue(false);
    const remove = vi.fn();
    const captureClosure = {
      closeExact: vi.fn(
        async (_target: typeof capture.target, authorize: () => Promise<boolean>) => {
          if (!(await authorize())) return "lease_lost" as const;
          remove();
          return "deleted" as const;
        },
      ),
      inspectExact: vi.fn(),
    };

    await expect(
      runChapterPurgePass({ storage, queue, captureClosure }, signal, vi.fn()),
    ).resolves.toBe(false);

    expect(queue.authorize.mock.calls).toEqual([[{ fence, versionId: null }, signal]]);
    expect(remove).not.toHaveBeenCalled();
    expect(queue.commit).not.toHaveBeenCalled();
    expect(queue.reconcile).not.toHaveBeenCalled();
  });

  it("keeps a capture pending when producer finality is missing", async () => {
    const queue = queueFor(capture);
    const captureClosure = {
      closeExact: vi.fn().mockResolvedValue("retryable"),
      inspectExact: vi.fn(),
    };
    const report = vi.fn();

    await expect(
      runChapterPurgePass({ storage, queue, captureClosure }, signal, report),
    ).resolves.toBe(false);

    expect(captureClosure.closeExact.mock.calls).toEqual([
      [capture.target, expect.any(Function), signal, fence],
    ]);
    expect(queue.authorize).not.toHaveBeenCalled();
    expect(queue.commit.mock.calls).toEqual([[{ fence, outcome: "retryable" }, signal]]);
    expect(report.mock.calls).toEqual([["target_deferred"]]);
  });

  it.each([
    { status: "provider_pending" },
    { status: "provider_final", sha256: fixtureMetadata.sha256 },
  ] as const)("records $status probe evidence without claiming removal", async (result) => {
    const target = { ...capture.target, kind: "capture_probe" as const, sha256: null };
    const queue = queueFor({ fence, target });
    const captureClosure = { closeExact: vi.fn(), inspectExact: vi.fn().mockResolvedValue(result) };
    const purgeKey = vi.spyOn(storage, "purgeKey");
    const report = vi.fn();

    await expect(
      runChapterPurgePass({ storage, queue, captureClosure }, signal, report),
    ).resolves.toBe(false);
    expect(captureClosure.inspectExact.mock.calls).toEqual([[target, signal]]);
    expect(captureClosure.closeExact).not.toHaveBeenCalled();
    expect(purgeKey).not.toHaveBeenCalled();
    expect(queue.authorize).not.toHaveBeenCalled();
    expect(queue.commit.mock.calls).toEqual([
      [
        result.status === "provider_final"
          ? { fence, outcome: result.status, sha256: result.sha256 }
          : { fence, outcome: result.status },
        signal,
      ],
    ]);
    expect(queue.reconcile).toHaveBeenCalledWith({ deletionId: fence.deletionId }, signal);
    expect(report.mock.calls).toEqual(
      result.status === "provider_pending" ? [["target_deferred"]] : [],
    );
  });

  it("requests object-only claims when no capture closure is configured", async () => {
    const queue = queueFor();
    queue.claim.mockResolvedValue(null);

    await expect(runChapterPurgePass({ storage, queue }, signal, vi.fn())).resolves.toBe(false);

    expect(queue.claim.mock.calls).toEqual([
      [{ deletionId: fence.deletionId, captureEnabled: false }, signal],
    ]);
    expect(queue.commit).not.toHaveBeenCalled();
  });
});

it("boots and drains the purge poller while a healthy deletion beyond failed claims still completes", async () => {
  vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
  vi.stubEnv("STORYTIME_CHAPTER_CAPTURE_IMPORT", undefined);
  vi.stubEnv("STORYTIME_CHAPTER_RETENTION", undefined);
  vi.stubEnv("STORYTIME_CHAPTER_COMPOSITION", undefined);
  vi.stubEnv("CHAPTER_CAPTURE_PRODUCER_STATE_ROOT", undefined);
  vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", "synthetic-purge-credential-example");
  vi.stubEnv("CONVEX_SITE_URL", "http://localhost:3211");
  vi.stubEnv("STORYTIME_REPLAY_ROOT", root);
  vi.stubEnv("R2_BUCKET_PRIVATE", undefined);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const firstBackoff = barrier();
  const secondBackoff = barrier();
  const backoffs: number[] = [];
  pollClock.wait = (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, ms);
      function abort() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      signal.addEventListener("abort", abort, { once: true });
      backoffs.push(ms);
      if (backoffs.length === 1) firstBackoff.release();
      if (backoffs.length === 2) secondBackoff.release();
    });
  const installed = await storage.createImmutable(siblingKey, fixtureBody(), fixtureMetadata);
  const failedIds = Array.from({ length: 16 }, (_, i) => `failed-${i}`);
  const siblingFence = { ...fence, deletionId: "deletion-b", targetId: "target-b" };
  const calls: Array<[string, unknown]> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname.replace("/internal/chapter-purge/", "");
      const command = JSON.parse(String(init?.body));
      calls.push([path, command]);
      if (path === "list-ready") {
        if (command.cursor === "next-page") {
          return Response.json({ deletions: [siblingFence.deletionId], cursor: null });
        }
        return Response.json({ deletions: failedIds, cursor: "next-page" });
      }
      if (path === "claim") {
        if (command.deletionId !== siblingFence.deletionId) {
          return new Response("synthetic sensitive claim details", { status: 503 });
        }
        return Response.json({
          fence: siblingFence,
          target: { ...draft.target, key: siblingKey, versionId: installed.version },
        });
      }
      if (path === "heartbeat" || path === "authorize") return Response.json(true);
      if (path === "commit") return Response.json("committed");
      if (path === "reconcile") return Response.json("completed");
      throw new Error("Unexpected synthetic purge service operation");
    }),
  );
  const report = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const before = process.listeners("SIGTERM");
  const exit = bootWorker();
  const shutdown = process.listeners("SIGTERM").find((listener) => !before.includes(listener));
  try {
    expect(shutdown).toBeTypeOf("function");
    await firstBackoff.reached;
    const firstPage: Array<[string, unknown]> = [
      ["list-ready", { limit: 16, cursor: null }],
      ...failedIds.map((deletionId): [string, unknown] => [
        "claim",
        { deletionId, captureEnabled: false },
      ]),
    ];
    expect(calls).toEqual(firstPage);
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toEqual(firstPage);
    await vi.advanceTimersByTimeAsync(1);
    await secondBackoff.reached;
    expect(calls).toEqual([
      ...firstPage,
      ["list-ready", { limit: 16, cursor: "next-page" }],
      ["claim", { deletionId: siblingFence.deletionId, captureEnabled: false }],
      ["heartbeat", { fence: siblingFence }],
      ["authorize", { fence: siblingFence, versionId: installed.version }],
      ["commit", { fence: siblingFence, outcome: "deleted" }],
      ["reconcile", { deletionId: siblingFence.deletionId }],
      ...firstPage,
    ]);
    await expect(storage.head(siblingKey, installed.version)).resolves.toBeNull();
    expect(backoffs).toEqual([1_000, 1_000]);
    expect(report.mock.calls).toEqual(
      Array.from({ length: 32 }, () => ["Chapter purge worker", { event: "service_unavailable" }]),
    );
  } finally {
    shutdown?.("SIGTERM");
    await exit;
  }
  expect(process.listeners("SIGTERM")).toEqual(before);
  expect(vi.getTimerCount()).toBe(0);
});

describe("chapter purge HTTP client", () => {
  const secret = "synthetic-test-credential-" + "x".repeat(32);
  const nativeVersion = "remote-provider-version";

  it("preserves the store ID on a marked illustration claim and rejects misapplied IDs", async () => {
    const fetchRequest = vi.fn<typeof fetch>();
    const client = createChapterPurgeClient("http://localhost:3211", secret, fetchRequest);
    const marked = markedIllustration(otherId);
    const request = { deletionId: fence.deletionId };
    fetchRequest.mockResolvedValueOnce(Response.json(marked));
    await expect(client.claim(request, signal)).resolves.toEqual(marked);

    for (const target of [
      { ...marked.target, key },
      { ...marked.target, localStoreId: otherId.toUpperCase() },
      { ...capture.target, localStoreId: otherId },
    ]) {
      fetchRequest.mockResolvedValueOnce(Response.json({ fence, target }));
      await expect(client.claim(request, signal)).rejects.toThrow(
        "chapter_purge_service_request_failed",
      );
    }
  });

  it.each([nativeVersion, null])(
    "preserves object version %s from claim through authenticated authorization",
    async (versionId) => {
      const claim = { fence, target: { ...draft.target, versionId } };
      const fetchRequest = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(claim))
        .mockResolvedValueOnce(Response.json(true));
      const client = createChapterPurgeClient("http://localhost:3211", secret, fetchRequest);

      const claimed = await client.claim({ deletionId: fence.deletionId }, signal);
      expect(claimed).toEqual(claim);
      if (claimed?.target.kind !== "object") throw new Error("Expected an object claim");
      await expect(
        client.authorize({ fence: claimed.fence, versionId: claimed.target.versionId }, signal),
      ).resolves.toBe(true);

      expect(fetchRequest).toHaveBeenCalledTimes(2);
      expect(fetchRequest).toHaveBeenNthCalledWith(
        2,
        new URL("http://localhost:3211/internal/chapter-purge/authorize"),
        expect.objectContaining({
          method: "POST",
          headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
          body: JSON.stringify({ fence, versionId }),
          cache: "no-store",
          redirect: "error",
        }),
      );
    },
  );

  it.each(["null", "version:3", "a".repeat(1025)])(
    "rejects invalid object version in claim and authorization %#",
    async (versionId) => {
      const claim = { fence, target: { ...draft.target, versionId } };
      const fetchRequest = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(claim));
      const client = createChapterPurgeClient("http://localhost:3211", secret, fetchRequest);

      await expect(client.claim({ deletionId: fence.deletionId }, signal)).rejects.toThrow(
        "chapter_purge_service_request_failed",
      );
      fetchRequest.mockClear();
      await expect(client.authorize({ fence, versionId }, signal)).rejects.toThrow(
        "chapter_purge_service_request_failed",
      );
      expect(fetchRequest).not.toHaveBeenCalled();
    },
  );

  it("rejects the same native version on an illustration claim", async () => {
    const fetchRequest = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(markedIllustration(otherId, nativeVersion)));
    const client = createChapterPurgeClient("http://localhost:3211", secret, fetchRequest);

    await expect(client.claim({ deletionId: fence.deletionId }, signal)).rejects.toThrow(
      "chapter_purge_service_request_failed",
    );
  });

  it("validates exact digest, size, key, lease and response shape at the boundary", async () => {
    const fetchRequest = vi.fn<typeof fetch>();
    const client = createChapterPurgeClient("http://localhost:3211", secret, fetchRequest);

    for (const target of [
      { ...draft.target, key: "../fixture" },
      { ...draft.target, sha256: "unknown" },
      { ...draft.target, byteLength: 0 },
      { ...draft.target, provider: "unexpected" },
    ]) {
      fetchRequest.mockResolvedValueOnce(Response.json({ fence, target }));
      await expect(client.claim({ deletionId: fence.deletionId }, signal)).rejects.toThrow(
        "chapter_purge_service_request_failed",
      );
    }
    fetchRequest.mockResolvedValueOnce(
      Response.json({ fence: { ...fence, attempt: 0 }, target: draft.target }),
    );
    await expect(client.claim({ deletionId: fence.deletionId }, signal)).rejects.toThrow(
      "chapter_purge_service_request_failed",
    );
  });

  it("requires a verified digest for final probe evidence and omits it for pending", async () => {
    const fetchRequest = vi.fn<typeof fetch>().mockImplementation(async () => {
      return Response.json("committed");
    });
    const client = createChapterPurgeClient("http://localhost:3211", secret, fetchRequest);

    await expect(client.commit({ fence, outcome: "provider_final" }, signal)).rejects.toThrow(
      "chapter_purge_service_request_failed",
    );
    await expect(
      client.commit({ fence, outcome: "provider_pending", sha256: fixtureMetadata.sha256 }, signal),
    ).rejects.toThrow("chapter_purge_service_request_failed");
    expect(fetchRequest).not.toHaveBeenCalled();
    const command = { fence, outcome: "provider_final", sha256: fixtureMetadata.sha256 } as const;
    await expect(client.commit(command, signal)).resolves.toBe("committed");
    expect(fetchRequest).toHaveBeenCalledWith(
      new URL("http://localhost:3211/internal/chapter-purge/commit"),
      expect.objectContaining({ body: JSON.stringify(command) }),
    );
  });

  it("rejects oversized and non-success responses without exposing their body", async () => {
    const fetchRequest = vi.fn<typeof fetch>();
    const client = createChapterPurgeClient("http://localhost:3211", secret, fetchRequest);
    fetchRequest.mockResolvedValueOnce(new Response("x".repeat(16_385)));
    fetchRequest.mockResolvedValueOnce(
      new Response("synthetic secret origin details", { status: 502 }),
    );

    for (let request = 0; request < 2; request++) {
      await expect(client.listReady({ limit: 16 }, signal)).rejects.toThrow(
        /^chapter_purge_service_request_failed$/,
      );
    }
  });
});
