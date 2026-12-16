import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chapterTurnProcessingResponses } from "../../../packages/validators/src/chapterTurnProcessing";
import type { ProcessorDeletionTask } from "../../../packages/validators/src/processorDeletion";
import { createInvitationFixture, type Database, type Row } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, internalQueryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: internalMutationGeneric, internalQuery: internalQueryGeneric };
});

const readSubmittedTurn = vi.hoisted(() => vi.fn());
vi.mock("../../../convex/lib/chapterTurns", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSubmittedTurn,
}));

const start = Date.UTC(2026, 0, 1);
const identity = { environment: "test", familyId: "family", profileId: "profile" };
const binding = { environment: identity.environment, chapterId: "chapter", callId: "call" };
type Mode = ProcessorDeletionTask["mode"];
type Fence = { deletionId: string; targetId: string; attempt: number };
type Claim = { lease: Fence; phase: "request" | "verify"; task: ProcessorDeletionTask };
type Context = { db: Database };

const { reconcilePurge } = await vi.importActual<{
  reconcilePurge(ctx: Context, id: string, now: number): Promise<string | null>;
}>("../../../convex/lib/chapterPurge");
const { claimWorkerTurn } = await vi.importActual<{
  claimWorkerTurn(
    ctx: Context,
    args: { jobId: string; workerId: string },
    now: number,
  ): Promise<unknown>;
}>("../../../convex/lib/chapterTurnProcessing");
const processor = await vi.importActual<{
  claimProcessorDeletion(ctx: Context, id: string, now: number): Promise<Claim | null>;
  authorizeProcessorDeletion(ctx: Context, fence: Fence, now: number): Promise<boolean>;
  settleProcessorDeletion(ctx: Context, fence: Fence, body: unknown, now: number): Promise<string>;
}>("../../../convex/lib/processorDeletion");

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function obligation(jobId: string, mode: Mode = "delete", attempt = 1) {
  return {
    attempt,
    mode,
    targetDigest: hash(
      JSON.stringify([
        "storytime:synthetic-turn-retention:v1",
        "test",
        "chapter",
        jobId,
        attempt,
        mode,
      ]),
    ),
  };
}

function job(id: string, mode: Mode = "delete") {
  return {
    _id: id,
    ...binding,
    processingMode: "synthetic",
    attempt: 1,
    processorRetention: [obligation(id, mode)],
  };
}

function fixture(jobs: Row[] = [], step: string | null = "wait") {
  const { db, tables, runMutation } = createInvitationFixture({
    chapters: [{ _id: "chapter", ...identity, status: "DELETING", version: 2 }],
    callSessions: [
      { _id: "call", ...identity, chapterId: "chapter", status: "ENDED", open: false },
    ],
    chapterDeletionRequests: [
      {
        _id: "deletion",
        ...identity,
        ...binding,
        requestedByUserId: "adult",
        status: "quarantined",
        updatedAt: start,
        version: 1,
      },
    ],
    chapterPurgeProgress: step
      ? [{ _id: "progress", deletionId: "deletion", step, cursor: null }]
      : [],
    chapterTurnJobs: jobs,
  });
  return {
    tables,
    claimTurn: (jobId: string) =>
      runMutation(() => claimWorkerTurn({ db }, { jobId, workerId: "turn-worker" }, start)),
    reconcile(ctx = { db }, now = start) {
      return runMutation(() => reconcilePurge(ctx, "deletion", now));
    },
    restart: () => ({ db: { ...db } }),
    claim: (now: number) =>
      runMutation(() => processor.claimProcessorDeletion({ db }, "deletion", now)),
    authorize: (claim: Claim, now: number) =>
      runMutation(() => processor.authorizeProcessorDeletion({ db }, claim.lease, now)),
    settle: (claim: Claim, result: unknown, now: number) =>
      runMutation(() => processor.settleProcessorDeletion({ db }, claim.lease, result, now)),
  };
}

function proof({ task }: Claim) {
  const state = task.mode === "delete" ? "confirmed" : "expiry_confirmed";
  return {
    ...task,
    state,
    evidenceDigest: hash(
      `storytime:synthetic-processor-deletion:v1:${task.operationDigest}:${task.targetDigest}:${state}`,
    ),
  };
}

async function take(f: ReturnType<typeof fixture>, phase: Claim["phase"], now: number) {
  const claim = await f.claim(now);
  if (!claim) throw new Error("Expected saved processor obligation to be claimable");
  expect(claim.phase).toBe(phase);
  expect(await f.authorize(claim, now)).toBe(true);
  return claim;
}

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

it("registers eight saved jobs at a time and resumes the ninth without a duplicate target", async () => {
  const jobs = Array.from({ length: 9 }, (_, index) => job(`job-${index}`));
  jobs[0].processorRetention.push(obligation(jobs[0]._id));
  const f = fixture([...jobs, { ...job("sibling"), chapterId: "other-chapter" }]);
  expect(await f.reconcile()).toBe("purging");
  expect(f.tables.chapterPurgeProgress[0]).toMatchObject({ step: "wait", cursor: null });
  expect(f.tables.chapterProcessorDeletionTargets).toHaveLength(8);

  expect(await f.reconcile(f.restart())).toBe("purging");
  expect(f.tables.chapterProcessorDeletionTargets).toHaveLength(9);
  expect(await f.reconcile()).toBe("purging");
  expect(f.tables.chapterProcessorDeletionTargets.map((target) => target.targetDigest)).toEqual(
    jobs.map((row) => row.processorRetention[0].targetDigest),
  );
  expect(f.tables.chapterTurnJobs).toHaveLength(10);
});

it("discovers a saved expiry obligation in an ordinary purge and waits for deadline and proof", async () => {
  const f = fixture([job("expiry-job", "expiry")], "writes");
  for (let i = 0; i < 7; i++) expect(await f.reconcile()).toBe("purging");
  expect(f.tables.chapterPurgeProgress[0].step).toBe("wait");
  expect(f.tables.chapterProcessorDeletionTargets ?? []).toEqual([]);
  expect(await f.reconcile()).toBe("purging");
  const request = await take(f, "request", start);
  expect(request.task.mode).toBe("expiry");
  expect(await f.settle(request, { ...request.task, state: "expiry_pending" }, start)).toBe(
    "committed",
  );
  const deadline = start + 120_000;
  expect(await f.claim(deadline - 1)).toBeNull();
  const fctx = f.restart();
  expect(await f.reconcile(fctx, deadline)).toBe("purging");
  expect(f.tables.chapterPurgeProgress[0].step).toBe("wait");
  const verify = await take(f, "verify", deadline);
  expect(
    await f.settle(verify, { ...proof(verify), targetDigest: "01".repeat(32) }, deadline),
  ).toBe("stale");
  expect(await f.settle(verify, proof(verify), deadline)).toBe("committed");
  expect(await f.reconcile(fctx, deadline)).toBe("purging");
  expect(f.tables.chapterPurgeProgress[0].step).toBe("content");
  expect(await f.reconcile(fctx, deadline)).toBe("purging");
  expect(f.tables.chapterTurnJobs).toEqual([]);
  expect(await f.reconcile(fctx, deadline)).toBe("completed");
});

it.each(["delete", "expiry"] as const)(
  "reconciles a real turn lease with %s retention through ordinary chapter purge",
  async (mode) => {
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    vi.stubEnv("STORYTIME_SYNTHETIC_PROCESSOR_RETENTION", mode);
    // Start after submitted-turn authority so the test can exercise the actual lease write.
    readSubmittedTurn.mockResolvedValueOnce({
      authority: { profile: { ageBand: "6-8" } },
      story: {
        setup: {
          choices: [
            { category: "character", optionId: "character-moon-cat" },
            { category: "setting", optionId: "setting-cloud-garden" },
            { category: "problem", optionId: "problem-lost-stars" },
            { category: "tone", optionId: "tone-cozy" },
            { category: "visualFormat", optionId: "visual-format-picture-book" },
          ],
        },
      },
      turn: { recordingId: "recording", role: "remote" },
      submitted: {
        interval: {
          authorityRevision: 4,
          segmentId: "segment",
          participantSid: "PA_fixture",
          trackSid: "TR_fixture",
          startOffsetMs: 100,
          endOffsetMs: 600,
        },
      },
    });
    const id = "leased-job";
    const { processorRetention: _retention, ...unleased } = job(id);
    const f = fixture(
      [
        {
          ...unleased,
          status: "pending",
          turnId: "turn",
          batonVersion: 1,
          attempt: 0,
          dueAt: start,
          fallbackAt: start + 30_000,
        },
      ],
      null,
    );
    const [deletion] = f.tables.chapterDeletionRequests.splice(0);
    f.tables.chapters[0].status = "STORY_ACTIVE";
    const { job: lease } = chapterTurnProcessingResponses.claim.parse(await f.claimTurn(id));
    expect(lease?.attempt).toBe(1);
    expect(f.tables.chapterTurnJobs[0].processorRetention).toEqual([obligation(id, mode)]);
    expect(f.tables.chapterProcessorDeletionTargets ?? []).toEqual([]);

    f.tables.chapters[0].status = "DELETING";
    f.tables.chapterDeletionRequests.push(deletion);
    vi.stubEnv("STORYTIME_SYNTHETIC_PROCESSOR_RETENTION", undefined);
    const afterLease = start + 1;
    const ctx = f.restart();
    for (let i = 0; i < 9; i++) expect(await f.reconcile(ctx, afterLease)).toBe("purging");
    expect(f.tables.chapterPurgeProgress[0].step).toBe("wait");
    expect(f.tables.chapterProcessorDeletionTargets).toHaveLength(1);
    const request = await take(f, "request", afterLease);
    expect(request.task).toMatchObject({ mode, targetDigest: obligation(id, mode).targetDigest });
    const state = mode === "delete" ? "executed" : "expiry_pending";
    expect(await f.settle(request, { ...request.task, state }, afterLease)).toBe("committed");
    const verifyAt = afterLease + (mode === "delete" ? 5_000 : 120_000);
    expect(await f.reconcile(ctx, verifyAt)).toBe("purging");
    expect(f.tables.chapterPurgeProgress[0].step).toBe("wait");
    const verify = await take(f, "verify", verifyAt);
    expect(await f.settle(verify, proof(verify), verifyAt)).toBe("committed");
    expect(await f.reconcile(ctx, verifyAt)).toBe("purging");
    expect(f.tables.chapterPurgeProgress[0].step).toBe("content");
    expect(await f.reconcile(ctx, verifyAt)).toBe("purging");
    expect(f.tables.chapterTurnJobs).toEqual([]);
    expect(await f.reconcile(ctx, verifyAt)).toBe("completed");
  },
);

it.each([
  ["wrong call", { callId: "other-call" }],
  ["wrong environment", { environment: "development" }],
  ["missing synthetic mode", { processingMode: undefined }],
  ["malformed list", { processorRetention: null }],
  ["forged digest", { processorRetention: [obligation("different-job")] }],
  ["attempt beyond the job", { processorRetention: [obligation("bad-job", "delete", 2)] }],
  [
    "conflicting modes",
    { processorRetention: [obligation("bad-job"), obligation("bad-job", "expiry")] },
  ],
])("holds a saved obligation with %s and creates no untrusted target", async (_, changes) => {
  const f = fixture([{ ...job("bad-job"), ...changes }]);
  expect(await f.reconcile()).toBe("partial");
  expect(f.tables.chapterPurgeProgress[0].step).toBe("wait");
  expect(f.tables.chapterProcessorDeletionTargets ?? []).toEqual([]);
  expect(f.tables.chapterTurnJobs).toHaveLength(1);
});

it("keeps a first-page conflict across restart until the saved evidence is corrected", async () => {
  const invalid = { ...job("invalid"), callId: "other-call" };
  const jobs = [invalid, ...Array.from({ length: 8 }, (_, index) => job(`valid-${index}`))];
  const f = fixture(jobs);
  expect(await f.reconcile()).toBe("partial");
  expect(f.tables.chapterProcessorDeletionTargets).toHaveLength(7);
  expect(await f.reconcile(f.restart())).toBe("partial");
  expect(f.tables.chapterProcessorDeletionTargets).toHaveLength(8);
  f.tables.chapterTurnJobs[0].callId = "call";
  expect(await f.reconcile()).toBe("partial");
  expect(await f.reconcile()).toBe("purging");
  expect(f.tables.chapterProcessorDeletionTargets).toHaveLength(9);
});

it("rechecks late content rows and preserves a saved job when its target was never registered", async () => {
  const f = fixture();
  expect(await f.reconcile()).toBe("purging");
  expect(f.tables.chapterPurgeProgress[0].step).toBe("content");
  f.tables.chapterTurnJobs.push(job("late"));
  expect(await f.reconcile(f.restart())).toBe("partial");
  expect(f.tables.chapterPurgeProgress[0].step).toBe("content");
  expect(f.tables.chapterTurnJobs).toHaveLength(1);
  expect(f.tables.chapterProcessorDeletionTargets ?? []).toEqual([]);
  expect(f.tables.auditLogs ?? []).toEqual([]);
});

it("preserves content checkpoint jobs when the confirmation is missing or conflicts", async () => {
  const f = fixture([job("bound")]);
  await f.reconcile();
  const request = await take(f, "request", start);
  expect(await f.settle(request, { ...request.task, state: "executed" }, start)).toBe("committed");
  f.tables.chapterPurgeProgress[0].step = "content";
  expect(await f.reconcile()).toBe("purging");
  expect(f.tables.chapterTurnJobs).toHaveLength(1);

  const time = start + 5_000;
  const verify = await take(f, "verify", time);
  expect(await f.settle(verify, proof(verify), time)).toBe("committed");
  const target = f.tables.chapterProcessorDeletionTargets[0];
  const saved = target.settlement;
  target.settlement = undefined;
  expect(await f.reconcile(f.restart(), time)).toBe("partial");
  target.settlement = { ...proof(verify), settledAt: time, evidenceDigest: "01".repeat(32) };
  expect(await f.reconcile(f.restart(), time)).toBe("partial");
  expect(f.tables.chapterTurnJobs).toHaveLength(1);

  target.settlement = saved;
  expect(await f.reconcile(f.restart(), time)).toBe("purging");
  expect(f.tables.chapterTurnJobs).toEqual([]);
  expect(await f.reconcile(f.restart(), time)).toBe("completed");
});

it("continues from an old wait checkpoint without inferring retention from a legacy job", async () => {
  const { processorRetention: _retention, ...legacy } = job("legacy");
  const f = fixture([legacy]);
  vi.stubEnv("STORYTIME_SYNTHETIC_PROCESSOR_RETENTION", "delete");
  expect(await f.reconcile()).toBe("purging");
  expect(f.tables.chapterPurgeProgress[0].step).toBe("content");
  expect(await f.reconcile()).toBe("purging");
  expect(await f.reconcile()).toBe("completed");
  expect(f.tables.chapterProcessorDeletionTargets ?? []).toEqual([]);
});

it("keeps saved fixture obligations outside the production reconciliation lane", async () => {
  const f = fixture([job("sandbox")]);
  vi.stubEnv("APP_ENV", "production");
  expect(await f.reconcile()).toBeNull();
  expect(f.tables.chapterTurnJobs).toHaveLength(1);
  expect(f.tables.chapterProcessorDeletionTargets ?? []).toEqual([]);
});
