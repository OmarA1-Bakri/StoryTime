import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chapterTurnProcessingResponses,
  type ChapterTurnLease,
} from "../../../packages/validators/src/chapterTurnProcessing";
import { createInvitationFixture, type TestContext } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const server = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: server.internalMutationGeneric,
    mutation: server.mutationGeneric,
    query: server.queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

const authority = vi.hoisted(() => ({ readSubmittedTurn: vi.fn() }));
vi.mock("../../../convex/lib/chapterTurns", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSubmittedTurn: authority.readSubmittedTurn,
}));

type Handler = { _handler: (ctx: TestContext, args: unknown) => Promise<unknown> };
const handlers = await vi.importActual<Record<string, Handler>>("../../../convex/chapterTurns");

const retentionFlag = "STORYTIME_SYNTHETIC_PROCESSOR_RETENTION";
const start = Date.UTC(2026, 0, 1);
const identity = { environment: "test", chapterId: "chapter", _id: "job" };
const worker = { jobId: identity._id, workerId: "worker" };

const authorizedTurn = {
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
};

function obligation(attempt: number, mode: "delete" | "expiry") {
  const targetDigest = createHash("sha256")
    .update(
      JSON.stringify([
        "storytime:synthetic-turn-retention:v1",
        identity.environment,
        identity.chapterId,
        identity._id,
        attempt,
        mode,
      ]),
    )
    .digest("hex");
  return { attempt, mode, targetDigest };
}

function fixture(overrides: Record<string, unknown> = {}) {
  const { db, tables, runMutation, asAdult, snapshot } = createInvitationFixture({
    chapterTurnJobs: [
      {
        ...identity,
        callId: "call",
        turnId: "turn",
        batonVersion: 1,
        processingMode: "synthetic",
        status: "pending",
        attempt: 0,
        dueAt: start,
        fallbackAt: start + 30_000,
        ...overrides,
      },
    ],
  });
  const ctx = asAdult(null);
  const invoke = (handler: string, args: unknown) =>
    runMutation(() => handlers[handler]._handler(ctx, args));
  const claim = (command = worker) => invoke("claimWorker", command);
  const read = () => tables.chapterTurnJobs[0];
  return { db, snapshot, invoke, claim, read };
}

async function take(f: ReturnType<typeof fixture>, command = worker) {
  const { job } = chapterTurnProcessingResponses.claim.parse(await f.claim(command));
  if (!job) throw new Error("Expected a test lease");
  return job;
}

function fence({ jobId, workerId, leaseToken }: ChapterTurnLease) {
  return { jobId, workerId, leaseToken };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv(retentionFlag, undefined);
  authority.readSubmittedTurn.mockReset().mockResolvedValue(authorizedTurn);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("synthetic turn processor retention", () => {
  it.each(["delete", "expiry"] as const)(
    "commits the %s obligation with the first lease and binds it to exact scope",
    async (mode) => {
      vi.stubEnv(retentionFlag, mode);
      const f = fixture();
      const lease = await take(f);
      const processorRetention = [obligation(1, mode)];
      expect(f.read()).toMatchObject({ status: "running", attempt: 1, processorRetention });
      expect(f.db.calls.patch).toEqual([
        {
          id: identity._id,
          value: expect.objectContaining({
            leaseToken: lease.leaseToken,
            attempt: 1,
            processorRetention,
          }),
        },
      ]);
      expect(lease).not.toHaveProperty("processorRetention");
    },
  );

  it("leaves the default mock nonretaining and does not backfill an active lease on opt-in", async () => {
    const f = fixture();
    const lease = await take(f);
    expect(f.read()).not.toHaveProperty("processorRetention");
    vi.stubEnv(retentionFlag, "delete");
    expect(await take(f)).toEqual(lease);
    await f.invoke("heartbeatWorker", fence(lease));
    expect(f.read()).not.toHaveProperty("processorRetention");
  });

  it("creates one obligation under competing claims, same-owner replay, and heartbeat", async () => {
    vi.stubEnv(retentionFlag, "delete");
    const f = fixture();
    const [claim, competing] = await Promise.all([
      f.claim(),
      f.claim({ ...worker, workerId: "second-worker" }),
    ]);
    const { job: lease } = chapterTurnProcessingResponses.claim.parse(claim);
    if (!lease) throw new Error("Expected a test lease");
    expect(competing).toEqual({ job: null });
    vi.stubEnv(retentionFlag, "expiry");
    expect(await take(f)).toEqual(lease);
    vi.setSystemTime(start + 100);
    expect(await f.invoke("heartbeatWorker", fence(lease))).toMatchObject({
      job: { leaseToken: lease.leaseToken, attempt: 1, leaseUntil: lease.leaseUntil + 100 },
    });
    expect(f.read().processorRetention).toEqual([obligation(1, "delete")]);
    expect(f.db.calls.patch).toHaveLength(2);
    expect(f.db.calls.patch[1].value).not.toHaveProperty("processorRetention");
  });

  it("keeps prior obligations across a crash, retryable failure, and opt-out", async () => {
    vi.stubEnv(retentionFlag, "delete");
    const f = fixture();
    const first = await take(f);
    vi.setSystemTime(first.leaseUntil);
    vi.stubEnv(retentionFlag, "expiry");
    const second = await take(f, { ...worker, workerId: "restarted-worker" });
    expect(second.attempt).toBe(2);
    expect(await f.invoke("heartbeatWorker", fence(first))).toEqual({ job: null });
    const failure = { ...fence(second), code: "provider_unavailable", usage: [] };
    expect(await f.invoke("failWorker", failure)).toEqual({ accepted: true });
    expect(await f.invoke("failWorker", failure)).toEqual({ accepted: true });
    expect(await f.claim()).toEqual({ job: null });
    vi.setSystemTime(first.leaseUntil + 750);
    vi.stubEnv(retentionFlag, undefined);
    const third = await take(f);
    expect(third.attempt).toBe(3);
    vi.setSystemTime(third.leaseUntil);
    vi.stubEnv(retentionFlag, "delete");
    expect(await f.claim()).toEqual({ job: null });
    expect(f.read().processorRetention).toEqual([obligation(1, "delete"), obligation(2, "expiry")]);
  });

  it.each(["", "DELETE", "delete ", "unsupported"])(
    "fails closed for malformed retention configuration %j",
    async (mode) => {
      const f = fixture();
      expect(await f.invoke("listWorkerReady", {})).toEqual({ jobIds: [identity._id] });
      vi.stubEnv(retentionFlag, mode);
      expect(await f.invoke("listWorkerReady", {})).toEqual({ jobIds: [] });
      expect(await f.claim()).toEqual({ job: null });
      expect(f.db.calls.patch).toEqual([]);
      expect(authority.readSubmittedTurn).not.toHaveBeenCalled();
    },
  );

  it("keeps a committed obligation and refuses further lease authority with malformed configuration", async () => {
    vi.stubEnv(retentionFlag, "delete");
    const f = fixture();
    const lease = await take(f);
    const saved = f.snapshot();
    vi.stubEnv(retentionFlag, "invalid");
    expect(await f.claim()).toEqual({ job: null });
    expect(await f.invoke("heartbeatWorker", fence(lease))).toEqual({ job: null });
    expect(f.snapshot()).toEqual(saved);
  });

  it.each([
    ["a different environment", { environment: "development" }],
    ["a non-worker job", { processingMode: undefined }],
    ["a terminal job", { status: "cancelled" }],
    ["a job past the attempt budget", { attempt: 3 }],
  ] as const)("denies %s without adding an obligation", async (_label, overrides) => {
    vi.stubEnv(retentionFlag, "delete");
    const f = fixture(overrides);
    expect(await f.claim()).toEqual({ job: null });
    expect(f.read()).not.toHaveProperty("processorRetention");
  });

  it.each(["APP_ENV", "NODE_ENV"])("refuses processing in production via %s", async (key) => {
    vi.stubEnv(retentionFlag, "delete");
    vi.stubEnv(key, "production");
    const f = fixture();
    expect(await f.claim()).toEqual({ job: null });
    expect(f.db.calls.patch).toEqual([]);
  });

  it("denies withdrawn authority without inventing an obligation and preserves earlier inventory", async () => {
    vi.stubEnv(retentionFlag, "delete");
    const fresh = fixture();
    const existing = fixture();
    const first = await take(existing);
    vi.setSystemTime(first.leaseUntil);
    authority.readSubmittedTurn.mockResolvedValue(null);
    expect(await fresh.claim()).toEqual({ job: null });
    expect(fresh.read()).toMatchObject({ status: "cancelled", attempt: 0 });
    expect(fresh.read()).not.toHaveProperty("processorRetention");
    expect(await existing.claim()).toEqual({ job: null });
    expect(existing.read()).toMatchObject({
      status: "cancelled",
      attempt: 1,
      processorRetention: [obligation(1, "delete")],
    });
  });

  it("rolls back a failed lease write and appends the retried attempt only once", async () => {
    vi.stubEnv(retentionFlag, "delete");
    const f = fixture();
    const first = await take(f);
    vi.setSystemTime(first.leaseUntil);
    const saved = f.snapshot();
    const patch = f.db.patch;
    vi.spyOn(f.db, "patch").mockImplementationOnce(async (id, value) => {
      await patch(id, value);
      throw new Error("synthetic write abort");
    });
    vi.stubEnv(retentionFlag, "expiry");
    await expect(f.claim()).rejects.toThrow("synthetic write abort");
    expect(f.snapshot()).toEqual(saved);
    expect((await take(f)).attempt).toBe(2);
    expect(f.read().processorRetention).toEqual([obligation(1, "delete"), obligation(2, "expiry")]);
  });
});
