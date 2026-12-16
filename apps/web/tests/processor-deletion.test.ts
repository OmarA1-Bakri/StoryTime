import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProcessorDeletionResult,
  ProcessorDeletionTask,
} from "../../../packages/validators/src/processorDeletion";
import { createInvitationFixture, type Database } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, internalQueryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: internalMutationGeneric, internalQuery: internalQueryGeneric };
});

type Context = { db: Database };
type Lease = { deletionId: string; targetId: string; attempt: number };
type Claim = { lease: Lease; phase: "request" | "verify"; task: ProcessorDeletionTask };
type Registration = {
  deletionId: string;
  chapterId: string;
  targetDigest: string;
  mode: ProcessorDeletionTask["mode"];
};
type Handler<Args, Result> = {
  isInternal: boolean;
  _handler(ctx: Context, args: Args): Promise<Result>;
};

const handlers = await vi.importActual<{
  registerTarget: Handler<Registration, string | null>;
  claim: Handler<{ deletionId: string }, Claim | null>;
  authorize: Handler<{ lease: Lease }, boolean>;
  heartbeat: Handler<{ lease: Lease }, boolean>;
  settle: Handler<{ lease: Lease; result: unknown }, "committed" | "duplicate" | "stale">;
}>("../../../convex/processorDeletion");

const { reconcile } = await vi.importActual<{
  reconcile: Handler<{ deletionId: string }, string | null>;
}>("../../../convex/chapterPurge");

const start = Date.UTC(2026, 0, 1);
const scope = { deletionId: "test-deletion", chapterId: "test-chapter" };
const other = { deletionId: "other-deletion", chapterId: "other-chapter" };
const one = "01".repeat(32);
const two = "02".repeat(32);
let now: number;

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixture() {
  const identity = { familyId: "test-family", profileId: "test-profile", environment: "test" };
  const { db, tables, runMutation } = createInvitationFixture({
    chapters: [scope, other].map(({ chapterId }) => ({
      _id: chapterId,
      ...identity,
      status: "DELETING",
      version: 2,
    })),
    callSessions: [scope, other].map(({ chapterId }) => ({
      _id: `call-${chapterId}`,
      chapterId,
      ...identity,
      status: "ENDED",
      open: false,
    })),
    chapterDeletionRequests: [scope, other].map(({ deletionId, chapterId }) => ({
      _id: deletionId,
      schemaVersion: 1,
      chapterId,
      callId: `call-${chapterId}`,
      ...identity,
      requestedByUserId: "test-adult",
      status: "quarantined",
      version: 1,
      createdAt: start,
      updatedAt: start,
    })),
    chapterPurgeProgress: [
      { _id: "test-progress", deletionId: scope.deletionId, step: "wait", cursor: null },
    ],
  });
  const call = <Args, Result>(handler: Handler<Args, Result>, args: Args) =>
    runMutation(() => handler._handler({ db }, args));
  return {
    db,
    tables,
    register: (targetDigest: string, mode: Registration["mode"] = "delete", binding = scope) =>
      call(handlers.registerTarget, { ...binding, targetDigest, mode }),
    claim: (binding = scope) => call(handlers.claim, { deletionId: binding.deletionId }),
    authorize: (lease: Lease) => call(handlers.authorize, { lease }),
    heartbeat: (lease: Lease) => call(handlers.heartbeat, { lease }),
    settle: ({ lease }: Claim, result: unknown) => call(handlers.settle, { lease, result }),
    reconcile: () => call(reconcile, { deletionId: scope.deletionId }),
  };
}

type Fixture = ReturnType<typeof fixture>;

async function take(f: Fixture, phase: Claim["phase"]) {
  const claim = await f.claim();
  expect(claim?.phase).toBe(phase);
  if (!claim) throw new Error("Expected a processor deletion lease");
  expect(await f.authorize(claim.lease)).toBe(true);
  return claim;
}

function confirmed(task: ProcessorDeletionTask): ProcessorDeletionResult {
  const state = task.mode === "delete" ? "confirmed" : "expiry_confirmed";
  const evidenceDigest = createHash("sha256")
    .update(
      `storytime:synthetic-processor-deletion:v1:${task.operationDigest}:${task.targetDigest}:${state}`,
    )
    .digest("hex");
  return { ...task, state, evidenceDigest };
}

describe("scoped synthetic processor deletion", () => {
  it("registers only against an active matching sandbox deletion and deduplicates the exact target", async () => {
    const f = fixture();
    expect(Object.values(handlers).every((handler) => handler.isInternal)).toBe(true);
    expect(await f.register(one, "delete", { ...scope, chapterId: other.chapterId })).toBeNull();
    expect(await f.register(one, "delete", { ...scope, deletionId: "missing" })).toBeNull();
    expect(await f.register("raw-id")).toBeNull();
    vi.stubEnv("APP_ENV", "production");
    expect(await f.register(one)).toBeNull();
    expect(await f.claim()).toBeNull();
    vi.stubEnv("APP_ENV", "development");
    expect(await f.register(one)).toBeNull();
    vi.stubEnv("APP_ENV", "test");
    f.tables.callSessions[0].familyId = "wrong-family";
    expect(await f.register(one)).toBeNull();
    f.tables.callSessions[0].familyId = "test-family";
    const [first, duplicate] = await Promise.all([f.register(one), f.register(one)]);
    expect(first).toEqual(expect.any(String));
    expect(duplicate).toBe(first);
    expect(await f.register(one, "expiry")).toBeNull();
    expect(await f.register(one, "delete", other)).not.toBe(first);
    const ownClaim = await take(f, "request");
    expect((await f.claim(other))?.task.operationDigest).not.toBe(ownClaim.task.operationDigest);
    expect(await f.authorize({ ...ownClaim.lease, deletionId: other.deletionId })).toBe(false);
    vi.stubEnv("APP_ENV", "production");
    expect(await f.authorize(ownClaim.lease)).toBe(false);
    expect(await f.settle(ownClaim, { ...ownClaim.task, state: "executed" })).toBe("stale");
    expect(f.tables.chapterProcessorDeletionTargets).toHaveLength(2);
  });

  it("fences interrupted attempts, retains the operation key, and rejects forged and out-of-order proof", async () => {
    const f = fixture();
    await f.register(one);
    const [first, concurrent] = await Promise.all([f.claim(), f.claim()]);
    if (!first) throw new Error("Expected first lease");
    expect(concurrent).toBeNull();
    expect(await f.settle(first, { ...first.task, state: "requested" })).toBe("stale");
    expect(await f.authorize(first.lease)).toBe(true);
    expect(await f.settle(first, confirmed(first.task))).toBe("stale");
    now += 30_000;
    expect(await f.heartbeat(first.lease)).toBe(true);
    now += 30_000;
    expect(await f.claim()).toBeNull();
    now += 30_000;
    const second = await take(f, "request");
    expect(second.task).toEqual({ ...first.task, attempt: first.task.attempt + 1 });
    expect(await f.heartbeat(first.lease)).toBe(false);
    expect(await f.authorize(first.lease)).toBe(false);
    expect(await f.settle(first, { ...first.task, state: "requested" })).toBe("stale");
    const accepted = { ...second.task, state: "requested" };
    expect(await f.settle(second, { ...accepted, targetDigest: two })).toBe("stale");
    expect(await f.settle(second, { ...accepted, operationDigest: two })).toBe("stale");
    expect(await f.settle(second, { ...accepted, extra: "not a receipt" })).toBe("stale");
    expect(await f.settle(second, accepted)).toBe("committed");
    expect(await f.settle(second, accepted)).toBe("duplicate");
    expect(await f.claim()).toBeNull();
    now += 5_000;
    const verify = await take(f, "verify");
    expect(await f.settle(verify, { ...confirmed(verify.task), evidenceDigest: two })).toBe(
      "stale",
    );
    expect(await f.settle(verify, { ...verify.task, state: "executed" })).toBe("committed");
    expect(await f.reconcile()).toBe("purging");
    expect(f.tables.chapterPurgeProgress[0].step).toBe("wait");
  });

  it("requires matching expiry proof at the server deadline and all targets before chapter removal", async () => {
    const f = fixture();
    await f.register(one, "expiry");
    await f.register(two);
    const requests = [await take(f, "request"), await take(f, "request")];
    for (const request of requests) {
      expect(
        await f.settle(request, {
          ...request.task,
          state: request.task.mode === "delete" ? "executed" : "expiry_pending",
        }),
      ).toBe("committed");
    }
    now += 5_000;
    const deletion = await take(f, "verify");
    expect(deletion.task.mode).toBe("delete");
    const deletionProof = confirmed(deletion.task);
    expect(deletionProof).toMatchObject({
      operationDigest: "767ed2cd26292b9a0d2cb1dc072d901f4321b5b3ad169c661ffe1a8e4fd94ee2",
      evidenceDigest: "b8e81d9148bf12f2712b83ff48a30c0fea535a4ee76a57f702025e5395e3050d",
    });
    expect(await f.settle(deletion, deletionProof)).toBe("committed");
    expect(await f.reconcile()).toBe("purging");
    expect(f.tables.chapterPurgeProgress[0].step).toBe("wait");
    now = start + 120_000 - 1;
    expect(await f.claim()).toBeNull();
    expect(await f.reconcile()).toBe("purging");
    // Force early queue eligibility to exercise the independent deadline check in settlement.
    const expiryRow = f.tables.chapterProcessorDeletionTargets.find(
      ({ mode }) => mode === "expiry",
    );
    if (!expiryRow) throw new Error("Expected an expiry target");
    expiryRow.dueAt = now;
    const expiry = await take(f, "verify");
    const proof = confirmed(expiry.task);
    expect(await f.settle(expiry, proof)).toBe("stale");
    now += 1;
    expect(await f.reconcile()).toBe("purging");
    expect(f.tables.chapterPurgeProgress[0].step).toBe("wait");
    expect(expiry.task.mode).toBe("expiry");
    expect(await f.settle(expiry, confirmed(deletion.task))).toBe("stale");
    expect(await f.settle(expiry, proof)).toBe("committed");
    expect(await f.reconcile()).toBe("purging");
    expect(f.tables.chapterPurgeProgress[0].step).toBe("content");
    expect(await f.register("03".repeat(32))).toBeNull();
    expect(await f.reconcile()).toBe("completed");
    expect(f.tables.chapters[0].status).toBe("DELETED");
    expect(f.tables.callSessions.map(({ _id }) => _id)).toEqual([`call-${other.chapterId}`]);
    expect(await f.settle(expiry, proof)).toBe("duplicate");
    expect(await f.register("03".repeat(32))).toBeNull();
  });

  it("dead-letters unsupported and exhausted targets and keeps the chapter quarantined", async () => {
    const f = fixture();
    await f.register(one);
    await f.register(two);
    const first = await take(f, "request");
    expect(await f.settle(first, { ...first.task, state: "unsupported" })).toBe("committed");
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const claim = await f.claim();
      expect(claim?.task).toMatchObject({ attempt });
      expect(claim?.task.targetDigest).not.toBe(first.task.targetDigest);
      now += 60_000;
    }
    expect(await f.claim()).toBeNull();
    expect(await f.reconcile()).toBe("partial");
    expect(f.tables.chapterProcessorDeletionTargets.map(({ state }) => state)).toEqual([
      "dead_letter",
      "dead_letter",
    ]);
    expect(f.tables.chapters[0].status).toBe("DELETING");
    expect(f.tables.auditLogs ?? []).toEqual([]);
  });

  it("rechecks the gate in content and rolls back an interrupted proof settlement", async () => {
    const f = fixture();
    await f.register(one);
    const request = await take(f, "request");
    expect(await f.settle(request, { ...request.task, state: "executed" })).toBe("committed");
    now += 5_000;
    const verify = await take(f, "verify");
    const patch = f.db.patch;
    vi.spyOn(f.db, "patch").mockImplementationOnce(async (id, value) => {
      await patch(id, value);
      throw new Error("synthetic transaction interruption");
    });
    const proof = confirmed(verify.task);
    await expect(f.settle(verify, proof)).rejects.toThrow("synthetic transaction interruption");
    // Model a pending target already present when reconciliation resumes from content.
    f.tables.chapterPurgeProgress[0].step = "content";
    expect(await f.reconcile()).toBe("purging");
    expect(f.tables.chapters[0].status).toBe("DELETING");
    expect(f.tables.auditLogs ?? []).toEqual([]);
    expect(await f.settle(verify, proof)).toBe("committed");
    expect(await f.reconcile()).toBe("completed");
  });
});
