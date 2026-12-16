import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chapterIllustrationKey } from "../../../packages/validators/src/chapterIllustration";
import type { ChapterPurgeOutcome } from "../../../packages/validators/src/chapterPurge";
import { LocalPrivateReplayStorage } from "../../worker/src/providers/storage/PrivateReplayStorage";
import {
  createInvitationFixture,
  type Database,
  type Row,
  type Tables,
} from "./fixtures/invitationDb";

type Context = { db: Database };
type Fence = { deletionId: string; targetId: string; attempt: number };
type Claim = {
  fence: Fence;
  target: {
    kind: "object";
    key: string;
    versionId: string;
    sha256: string;
    byteLength: number;
    localStoreId?: string;
  };
};
const { authorizePurge, claimPurge, commitPurge, reconcilePurge } = await vi.importActual<{
  authorizePurge(ctx: Context, fence: Fence, version: string | null, at: number): Promise<boolean>;
  claimPurge(ctx: Context, id: string, capture: boolean, at: number): Promise<Claim | null>;
  commitPurge(
    ctx: Context,
    fence: Fence,
    outcome: ChapterPurgeOutcome,
    at: number,
  ): Promise<string>;
  reconcilePurge(ctx: Context, id: string, at: number): Promise<string | null>;
}>("../../../convex/lib/chapterPurge");

const now = 1_000;
const deletionId = "deletion-target";
const chapterId = "chapter-target";
const callId = "call-target";
const turnId = "turn-target";
const jobId = "turn-job-target";
const version = "e9293e3c-c5d0-41a5-836a-673361ac0927";
const otherVersion = "e9293e3c-c5d0-41a5-836a-673361ac0928";
const storeId = "31c1455a-abee-439a-9a17-974144d60eb0";
const otherStoreId = "31c1455a-abee-439a-9a17-974144d60eb1";
const storeEnvironment = "STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE";
const scope = { environment: "test", familyId: "family-target", profileId: "profile-target" };
const content = Buffer.from("synthetic illustration storage bytes");
const hash = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const keyFor = (chapter: string, turn: string) =>
  chapterIllustrationKey(hash(JSON.stringify([scope.environment, chapter, turn])));
const image = {
  key: keyFor(chapterId, turnId),
  sha256: hash(content),
  byteLength: content.length,
  width: 64,
  height: 64,
  contentType: "image/webp",
  version,
};

function illustratedJob(
  illustration: (Omit<typeof image, "version"> & { version: string | null }) | null = image,
) {
  return {
    _id: jobId,
    chapterId,
    callId,
    turnId,
    environment: scope.environment,
    processingMode: "synthetic",
    status: "published",
    attempt: 1,
    terminalAt: now - 1,
    illustration,
    "illustration.key": illustration?.key,
  };
}

function seed(job: Row = illustratedJob()): Tables {
  return {
    chapters: [{ _id: chapterId, ...scope, status: "DELETING", version: 2 }],
    callSessions: [{ _id: callId, ...scope, chapterId, status: "ENDED", open: false }],
    chapterDeletionRequests: [
      {
        _id: deletionId,
        ...scope,
        chapterId,
        callId,
        requestedByUserId: "adult-target",
        status: "purging",
        version: 1,
      },
    ],
    chapterPurgeProgress: [{ _id: "purge-progress", deletionId, step: "content", cursor: null }],
    chapterPurgeTargets: [],
    chapterTurns: [{ _id: turnId, chapterId, callId, state: { kind: "published" } }],
    chapterTurnJobs: [job],
    chapterPlaybackGrants: [{ _id: "grant-target", chapterId }],
  };
}

function fixture(rows = seed()) {
  const { db, runMutation, tables, snapshot } = createInvitationFixture(rows);
  return {
    db,
    tables,
    snapshot,
    reconcile: (at = now) => runMutation(() => reconcilePurge({ db }, deletionId, at)),
    claim: (at = now, capture = false) =>
      runMutation(() => claimPurge({ db }, deletionId, capture, at)),
    authorize: (fence: Fence, pin: string | null, at = now) =>
      runMutation(() => authorizePurge({ db }, fence, pin, at)),
    commit: (fence: Fence, outcome: ChapterPurgeOutcome, at = now) =>
      runMutation(() => commitPurge({ db }, fence, outcome, at)),
  };
}

async function claimExact(f: ReturnType<typeof fixture>, at = now) {
  await f.reconcile(at);
  const claim = await f.claim(at);
  expect(claim).toMatchObject({
    target: {
      kind: "object",
      key: image.key,
      versionId: version,
      sha256: image.sha256,
      byteLength: image.byteLength,
    },
  });
  if (!claim) throw new Error("Expected an exact illustration target");
  expect(claim.target).not.toHaveProperty("localStoreId");
  return claim.fence;
}

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

it.each([
  ["unconfirmed reservation", { ...image, version: null }],
  ["unknown version", { ...image, version: "version-1" }],
  ["sentinel version", { ...image, version: "null" }],
  ["invalid digest", { ...image, sha256: "bad" }],
  ["invalid size", { ...image, byteLength: 4 * 1024 * 1024 + 1 }],
  ["incorrect derived key", { ...image, key: keyFor("sibling-chapter", turnId) }],
  ["malformed record", null],
])("keeps a %s blocked across reconciliations", async (_name, invalid) => {
  const job = illustratedJob(invalid);
  const f = fixture(seed(job));
  for (const at of [now, now + 60_000]) {
    expect(await f.reconcile(at)).toBe("partial");
    expect(await f.claim(at)).toBeNull();
    expect(f.tables.chapterPurgeTargets).toEqual([]);
    expect(f.tables.chapterTurnJobs).toEqual([job]);
    expect(f.tables.chapterPlaybackGrants).toHaveLength(1);
  }
});

it.each([
  ["pending", { status: "pending" }],
  ["running", { status: "running", leaseUntil: now - 1 }],
  ["outstanding lease", { leaseUntil: now + 1 }],
  ["dispatch still scheduled", { dueAt: now + 1 }],
  ["remaining worker fence", { leaseToken: "lease" }],
  ["unsupported processing mode", { processingMode: undefined }],
  ["wrong call", { callId: "other-call" }],
  ["wrong environment", { environment: "development" }],
  ["future terminal time", { terminalAt: now + 1 }],
])("keeps a job with %s outside the purge queue", async (_name, override) => {
  const job = { ...illustratedJob(), ...override };
  const f = fixture(seed(job));
  expect(await f.reconcile()).toBe("partial");
  expect(await f.claim()).toBeNull();
  expect(f.tables.chapterPurgeTargets).toEqual([]);
  expect(f.tables.chapterTurnJobs).toEqual([job]);
});

it("blocks a sibling reference to the exact key even if its version matches", async () => {
  const rows = seed();
  rows.chapterTurnJobs.push({
    ...illustratedJob(),
    _id: "sibling-job",
    chapterId: "sibling-chapter",
    callId: "sibling-call",
  });
  const f = fixture(rows);
  expect(await f.reconcile()).toBe("partial");
  expect(await f.claim()).toBeNull();
  expect(f.tables.chapterPurgeTargets).toEqual([]);
  expect(f.tables.chapterTurnJobs).toEqual(rows.chapterTurnJobs);
});

it.each([
  ["version", { illustration: { ...image, version: otherVersion } }],
  ["digest", { illustration: { ...image, sha256: "ab".repeat(32) } }],
  ["size", { illustration: { ...image, byteLength: image.byteLength + 1 } }],
  ["job generation", { attempt: 2 }],
  ["terminal generation", { terminalAt: now }],
])("rejects authorization and settlement after the %s changes", async (_name, change) => {
  const f = fixture();
  const fence = await claimExact(f);
  expect(await f.authorize(fence, version)).toBe(true);
  await f.db.patch(jobId, change);
  expect(await f.authorize(fence, version, now + 1)).toBe(false);
  expect(await f.commit(fence, "deleted", now + 1)).toBe("stale");
  expect(await f.reconcile(now + 1)).toBe("partial");
  expect(await f.claim(now + 60_000)).toBeNull();
  expect(f.tables.chapterPurgeTargets).toMatchObject([{ state: "failed", result: "conflict" }]);
  expect(f.tables.chapterTurnJobs).toHaveLength(1);
});

it("keeps a settled proof bound to the exact job generation and image version", async () => {
  const f = fixture();
  const fence = await claimExact(f);
  expect(await f.authorize(fence, version)).toBe(true);
  expect(await f.commit(fence, "absent")).toBe("committed");
  await f.db.patch(jobId, { illustration: { ...image, version: otherVersion } });
  expect(await f.reconcile(now + 1)).toBe("partial");
  expect(await f.claim(now + 1)).toBeNull();
  expect(f.tables.chapterPurgeTargets).toHaveLength(1);
  expect(f.tables.chapterTurnJobs).toHaveLength(1);
});

it.each([undefined, otherStoreId, storeId.toUpperCase()])(
  "holds marked confirmed jobs when the configured store is %s",
  async (configured) => {
    vi.stubEnv(storeEnvironment, configured);
    const f = fixture(seed({ ...illustratedJob(), illustrationLocalStoreId: storeId }));
    expect(await f.reconcile()).toBe("partial");
    expect(await f.claim()).toBeNull();
    expect(f.tables.chapterPurgeTargets).toEqual([]);
    expect(f.tables.chapterTurnJobs).toHaveLength(1);
  },
);

it("retains a marked job if its illustration evidence is missing", async () => {
  vi.stubEnv(storeEnvironment, storeId);
  const { illustration: removed, ...job } = illustratedJob();
  expect(removed).toBeDefined();
  const f = fixture(seed({ ...job, illustrationLocalStoreId: storeId }));
  expect(await f.reconcile()).toBe("partial");
  expect(await f.claim()).toBeNull();
  expect(f.tables.chapterPurgeTargets).toEqual([]);
  expect(f.tables.chapterTurnJobs).toHaveLength(1);
});

it("binds confirmed claims and receipts to the stored and configured store ID", async () => {
  vi.stubEnv(storeEnvironment, storeId);
  const f = fixture(seed({ ...illustratedJob(), illustrationLocalStoreId: storeId }));
  expect(await f.reconcile()).toBe("partial");
  const claim = await f.claim();
  expect(claim?.target).toMatchObject({ versionId: version, localStoreId: storeId });
  if (!claim) throw new Error("Expected a marked confirmed claim");
  expect(await f.authorize(claim.fence, version)).toBe(true);
  vi.stubEnv(storeEnvironment, otherStoreId);
  expect(await f.authorize(claim.fence, version)).toBe(false);
  expect(await f.commit(claim.fence, "deleted")).toBe("stale");
  await f.db.patch(jobId, { illustrationLocalStoreId: otherStoreId });
  expect(await f.authorize(claim.fence, version)).toBe(false);
  expect(await f.commit(claim.fence, "deleted")).toBe("stale");
  await f.db.patch(jobId, { illustrationLocalStoreId: storeId });
  vi.stubEnv(storeEnvironment, storeId);
  expect(await f.commit(claim.fence, "deleted")).toBe("committed");
  vi.stubEnv(storeEnvironment, otherStoreId);
  expect(await f.reconcile(now + 1)).toBe("partial");
  await f.db.patch(jobId, { illustrationLocalStoreId: otherStoreId });
  expect(await f.reconcile(now + 2)).toBe("partial");
  expect(await f.claim(now + 2)).toBeNull();
  expect(f.tables.chapterTurnJobs).toHaveLength(1);
});

it("inventories a confirmed image when its bounded erase batch is reached", async () => {
  const rows = seed();
  rows.chapterTurnJobs.unshift(
    ...Array.from({ length: 8 }, (_, i) => ({ _id: `ordinary-${i}`, chapterId, callId })),
  );
  const f = fixture(rows);
  expect(await f.reconcile()).toBe("purging");
  expect(await f.reconcile()).toBe("purging");
  expect(f.tables.chapterPurgeTargets).toEqual([]);
  expect(f.tables.chapterTurnJobs).toEqual([illustratedJob()]);
  await claimExact(f);
  expect(f.tables.chapterPurgeTargets).toHaveLength(1);
});

it("keeps storage conflicts blocked even after another reconcile", async () => {
  const f = fixture();
  const fence = await claimExact(f);
  expect(await f.commit(fence, "conflict")).toBe("committed");
  expect(await f.reconcile(now + 1)).toBe("partial");
  expect(await f.claim(now + 60_000)).toBeNull();
  expect(f.tables.chapterPurgeTargets).toMatchObject([{ state: "failed", result: "conflict" }]);
  expect(f.tables.chapterTurnJobs).toEqual([illustratedJob()]);
});

it.each(["deleted", "absent"] as const)(
  "reclaims the exact target after restart and completes on %s proof",
  async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), "storytime-illustration-purge-"));
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith("storytime-illustration-purge-")
    )
      throw new Error("Unexpected synthetic illustration purge directory");
    async function* body() {
      yield content;
    }
    try {
      const storage = new LocalPrivateReplayStorage({ rootDirectory: root });
      const targetObject = await storage.createImmutable(image.key, body(), image);
      const sibling = await storage.createImmutable(
        keyFor("sibling-chapter", "sibling-turn"),
        body(),
        image,
      );
      const job = illustratedJob({ ...image, version: targetObject.version });
      const rows = seed(job);
      const siblingJob = {
        ...illustratedJob({ ...image, key: sibling.key, version: sibling.version }),
        _id: "sibling-job",
        chapterId: "sibling-chapter",
        callId: "sibling-call",
        turnId: "sibling-turn",
      };
      rows.chapterTurnJobs.push(siblingJob);
      const first = fixture(rows);
      await first.reconcile();
      const initial = await first.claim();
      if (!initial) throw new Error("Expected the initial purge claim");
      expect(await first.commit(initial.fence, "deleted")).toBe("stale");
      expect(await first.authorize(initial.fence, null)).toBe(false);
      expect(await first.authorize(initial.fence, otherVersion)).toBe(false);
      expect(await first.authorize(initial.fence, targetObject.version)).toBe(true);
      expect(await first.reconcile()).toBe("partial");
      if (outcome === "absent") {
        const result = await storage.purgeKey(targetObject, (pinned) =>
          first.authorize(initial.fence, pinned),
        );
        expect(result).toBe("deleted");
        // Simulate a worker stopping after storage deletion and before committing the receipt.
      }

      const resumed = fixture(first.snapshot());
      const at = now + 60_000;
      expect(await resumed.claim(at - 1)).toBeNull();
      const current = await resumed.claim(at, true);
      expect(current).toEqual({ ...initial, fence: { ...initial.fence, attempt: 2 } });
      if (!current) throw new Error("Expected the reclaimed purge target");
      expect(await resumed.authorize(initial.fence, targetObject.version, at)).toBe(false);
      expect(await resumed.commit(initial.fence, "deleted", at)).toBe("stale");
      expect(await resumed.commit(current.fence, "absent", at)).toBe("stale");

      const reopened = new LocalPrivateReplayStorage({ rootDirectory: root });
      const { key, versionId, sha256, byteLength } = current.target;
      if (outcome === "deleted") {
        const authorizeWrong = vi.fn(() => Promise.resolve(true));
        expect(
          await reopened.purgeKey(
            { key, version: otherVersion, sha256, byteLength },
            authorizeWrong,
          ),
        ).toBe("conflict");
        expect(authorizeWrong).not.toHaveBeenCalled();
        expect(await reopened.head(key)).toEqual(targetObject);
      }
      const result = await reopened.purgeKey(
        { key, version: versionId, sha256, byteLength },
        (pinned) => resumed.authorize(current.fence, pinned, at),
      );
      expect(result).toBe(outcome);
      expect(await resumed.commit(current.fence, outcome, at)).toBe("committed");
      expect(await resumed.commit(current.fence, outcome, at)).toBe("duplicate");
      const contradictoryOutcome = outcome === "deleted" ? "absent" : "deleted";
      expect(await resumed.commit(current.fence, contradictoryOutcome, at)).toBe("stale");
      expect(await reopened.head(key)).toBeNull();
      expect(await reopened.head(sibling.key)).toEqual(sibling);

      const next = fixture(resumed.snapshot());
      expect(await next.reconcile(at)).toBe("purging");
      expect(await next.reconcile(at + 1)).toBe("purging");
      expect(await next.reconcile(at + 2)).toBe("purging");
      expect(await next.reconcile(at + 3)).toBe("completed");
      expect(next.tables.chapterTurnJobs).toEqual([siblingJob]);
      expect(next.tables.chapterPurgeTargets).toMatchObject([{ state: "done", result: outcome }]);
      expect(next.tables.chapters[0].status).toBe("DELETED");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
