import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chapterIllustrationKey } from "../../../packages/validators/src/chapterIllustration";
import type { ChapterPurgeOutcome } from "../../../packages/validators/src/chapterPurge";
import { createInvitationFixture, type Database, type Tables } from "./fixtures/invitationDb";

type Context = { db: Database };
type Fence = { deletionId: string; targetId: string; attempt: number };
type Claim = {
  fence: Fence;
  target: { kind: "object"; versionId: string | null; localStoreId?: string };
};
const { authorizePurge, claimPurge, commitPurge, heartbeatPurge, reconcilePurge } =
  await vi.importActual<{
    authorizePurge(
      ctx: Context,
      fence: Fence,
      version: string | null,
      at: number,
    ): Promise<boolean>;
    claimPurge(ctx: Context, id: string, capture: boolean, at: number): Promise<Claim | null>;
    commitPurge(
      ctx: Context,
      fence: Fence,
      outcome: ChapterPurgeOutcome,
      at: number,
    ): Promise<string>;
    heartbeatPurge(ctx: Context, fence: Fence, at: number): Promise<boolean>;
    reconcilePurge(ctx: Context, id: string, at: number): Promise<string | null>;
  }>("../../../convex/lib/chapterPurge");

const now = 1_000;
const deletionId = "interrupted-deletion";
const chapterId = "interrupted-chapter";
const callId = "interrupted-call";
const turnId = "interrupted-turn";
const jobId = "interrupted-job";
const storeId = "31c1455a-abee-439a-9a17-974144d60eb0";
const otherStoreId = "31c1455a-abee-439a-9a17-974144d60eb1";
const storeEnvironment = "STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE";
const version = "e9293e3c-c5d0-41a5-836a-673361ac0927";
const otherVersion = "e9293e3c-c5d0-41a5-836a-673361ac0928";
const scope = {
  environment: "test",
  familyId: "interrupted-family",
  profileId: "interrupted-profile",
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const image = {
  key: chapterIllustrationKey(hash(JSON.stringify([scope.environment, chapterId, turnId]))),
  sha256: hash("synthetic bytes"),
  byteLength: 15,
  width: 16,
  height: 16,
  contentType: "image/webp",
  version: null,
};

function seed(): Tables {
  return {
    chapters: [{ _id: chapterId, ...scope, status: "DELETING", version: 2 }],
    callSessions: [{ _id: callId, ...scope, chapterId, status: "ENDED", open: false }],
    chapterDeletionRequests: [
      { _id: deletionId, ...scope, chapterId, callId, status: "purging", version: 1 },
    ],
    chapterPurgeProgress: [{ _id: "purge-progress", deletionId, step: "content", cursor: null }],
    chapterPurgeTargets: [],
    chapterTurns: [{ _id: turnId, chapterId, callId, state: { kind: "cancelled" } }],
    chapterTurnJobs: [
      {
        _id: jobId,
        chapterId,
        callId,
        turnId,
        environment: scope.environment,
        processingMode: "synthetic",
        status: "cancelled",
        attempt: 1,
        terminalAt: now - 1,
        illustration: image,
        illustrationLocalStoreId: storeId,
        "illustration.key": image.key,
      },
    ],
  };
}

function fixture(rows = seed()) {
  const { db, runMutation, tables, snapshot } = createInvitationFixture(rows);
  return {
    db,
    tables,
    snapshot,
    reconcile: (at = now) => runMutation(() => reconcilePurge({ db }, deletionId, at)),
    claim: (at = now) => runMutation(() => claimPurge({ db }, deletionId, false, at)),
    heartbeat: (fence: Fence, at = now) => runMutation(() => heartbeatPurge({ db }, fence, at)),
    authorize: (fence: Fence, pin: string | null, at = now) =>
      runMutation(() => authorizePurge({ db }, fence, pin, at)),
    commit: (fence: Fence, outcome: ChapterPurgeOutcome, at = now) =>
      runMutation(() => commitPurge({ db }, fence, outcome, at)),
  };
}

async function claimUnconfirmed(f: ReturnType<typeof fixture>) {
  expect(await f.reconcile()).toBe("partial");
  const claim = await f.claim();
  expect(claim?.target).toEqual({
    kind: "object",
    key: image.key,
    versionId: null,
    sha256: image.sha256,
    byteLength: image.byteLength,
    localStoreId: storeId,
  });
  if (!claim) throw new Error("Expected an interrupted illustration purge claim");
  return claim.fence;
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv(storeEnvironment, storeId);
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  [storeEnvironment, undefined],
  [storeEnvironment, otherStoreId],
  ["NODE_ENV", "production"],
])("keeps interrupted targets held under %s=%s", async (name, value) => {
  vi.stubEnv(name, value);
  const f = fixture();
  expect(await f.reconcile()).toBe("partial");
  expect(await f.claim()).toBeNull();
  expect(f.tables.chapterPurgeTargets).toEqual([]);
  expect(f.tables.chapterTurnJobs).toHaveLength(1);
});

it.each(["interrupted-local-v1", storeId])(
  "holds a nullable legacy job even when its generation label %s matches configuration",
  async (generation) => {
    vi.stubEnv(storeEnvironment, generation);
    const f = fixture();
    await f.db.patch(jobId, {
      illustrationLocalStoreId: undefined,
      illustrationStoreGeneration: generation,
    });
    expect(await f.reconcile()).toBe("partial");
    expect(await f.claim()).toBeNull();
    expect(f.tables.chapterPurgeTargets).toEqual([]);
    expect(f.tables.chapterTurnJobs).toHaveLength(1);
  },
);

it.each([
  { attempt: 2 },
  { terminalAt: now },
  { illustrationLocalStoreId: otherStoreId },
  { illustrationLocalStoreId: undefined },
  { illustration: { ...image, version } },
])("rejects all later steps after the owning job changes to %o", async (change) => {
  const f = fixture();
  const fence = await claimUnconfirmed(f);
  expect(await f.authorize(fence, version)).toBe(true);
  await f.db.patch(jobId, change);
  expect(await f.heartbeat(fence, now + 1)).toBe(false);
  expect(await f.authorize(fence, version, now + 1)).toBe(false);
  expect(await f.commit(fence, "deleted", now + 1)).toBe("stale");
  expect(await f.reconcile(now + 1)).toBe("partial");
  expect(f.tables.chapterPurgeTargets).toMatchObject([
    { state: "open", object: { versionId: version } },
  ]);
});

it("keeps a valid UUID pinned across expiry and requires fresh authorization", async () => {
  const f = fixture();
  const initial = await claimUnconfirmed(f);
  expect(await f.authorize(initial, "version-1")).toBe(false);
  expect(await f.authorize(initial, version)).toBe(true);
  expect(await f.authorize(initial, otherVersion)).toBe(false);
  expect(await f.authorize(initial, null)).toBe(false);
  vi.stubEnv(storeEnvironment, otherStoreId);
  expect(await f.heartbeat(initial)).toBe(false);
  expect(await f.authorize(initial, version)).toBe(false);
  expect(await f.commit(initial, "deleted")).toBe("stale");
  const resumed = fixture(f.snapshot());
  const at = now + 60_000;
  expect(await resumed.claim(at)).toBeNull();
  expect(resumed.tables.chapterPurgeTargets).toMatchObject([{ state: "open", attempt: 1 }]);
  vi.stubEnv(storeEnvironment, storeId);
  const claim = await resumed.claim(at);
  expect(claim).toMatchObject({
    fence: { attempt: 2 },
    target: { versionId: version, localStoreId: storeId },
  });
  if (!claim) throw new Error("Expected a renewed purge claim");
  expect(await resumed.authorize(initial, version, at)).toBe(false);
  expect(await resumed.commit(initial, "deleted", at)).toBe("stale");
  expect(await resumed.commit(claim.fence, "absent", at)).toBe("stale");
  expect(await resumed.authorize(claim.fence, otherVersion, at)).toBe(false);
  expect(await resumed.authorize(claim.fence, version, at)).toBe(true);
  expect(await resumed.commit(claim.fence, "absent", at)).toBe("committed");
  expect(await resumed.commit(claim.fence, "absent", at)).toBe("duplicate");
});

it("accepts an authorized absence receipt and rejects a deletion receipt for a null version", async () => {
  const f = fixture();
  const fence = await claimUnconfirmed(f);
  expect(await f.commit(fence, "absent")).toBe("stale");
  expect(await f.authorize(fence, null)).toBe(true);
  expect(await f.authorize(fence, version)).toBe(false);
  expect(await f.commit(fence, "deleted")).toBe("stale");
  expect(await f.commit(fence, "absent")).toBe("committed");
  expect(f.tables.chapterPurgeTargets).toMatchObject([{ state: "done", result: "absent" }]);
});
