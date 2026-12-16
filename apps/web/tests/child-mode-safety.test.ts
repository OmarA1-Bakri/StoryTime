import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "../../../packages/validators/src/chapterRoomAdmission";
import { chapterTurnStages } from "../../../packages/validators/src/chapterTurnProcessing";
import { PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, ISSUED_AT, type TestContext } from "./fixtures/invitationDb";
import {
  lobby,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    action: convex.actionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type Verify = ReturnType<typeof verificationArgs>;
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type Safety = {
  callId: string;
  lockId: string;
  expectedRevision: number;
  requestId: string;
  action: "stop" | "help";
};

const childMode = await vi.importActual<{
  requestSafetyStop: Handler<Safety, { ok: true }>;
  state: Handler<Record<string, never>, { state: string; canReturn?: boolean }>;
  stop: Handler<{ callId: string }>;
}>("../../../convex/childMode");
const handoffs = await vi.importActual<{
  accept: Handler<Omit<Verify, "callerConfirmed"> & { noticeVersion: string }>;
  confirmHandoff: Handler<
    Verify,
    { callId: string; version: number; authorityRevision: number; handoff: { handoffId: string } }
  >;
}>("../../../convex/recordingOps");
const closure = await vi.importActual<{
  claim: Handler<Job, Lease>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/handoffClosure");
const provision = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  dispatchPrepare: Handler<Lease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<ChapterRoomAdmissionRequest, { admitted: boolean }>;
  settlePrepare: Handler<ChapterRoomSettlementRequest, boolean>;
  complete: Handler<Lease, { kind: string }>;
}>("../../../convex/chapterProvision");
const recordingApi = await vi.importActual<{
  command: Handler<
    Omit<Verify, "callerConfirmed"> & {
      participantSid: string;
      expectedBoundaryVersion: number;
      command: "start" | "stop" | "help";
    }
  >;
  settleActivationResult: Handler<
    Omit<Lease, "intentId"> & {
      recordingId: string;
      requestId: string;
      outcome: { kind: "confirmed" };
    }
  >;
}>("../../../convex/chapterRecording");
const access = await vi.importActual<{
  probe: Handler<Omit<Verify, "requestId" | "callerConfirmed">>;
}>("../../../convex/chapterAccess");
const inbox = await vi.importActual<{ detail: Handler<{ callId: string }> }>(
  "../../../convex/callInbox",
);
const turns = await vi.importActual<{
  finishWorker: Handler<{
    jobId: string;
    workerId: string;
    leaseToken: string;
    output: unknown;
  }>;
}>("../../../convex/chapterTurns");

let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
const rows = (table: string) => fixture.db.tables[table] ?? [];
const row = (table: string) => rows(table)[0];
const patch = (table: string, fields: Record<string, unknown>) =>
  fixture.db.db.patch(row(table)._id, fields);
const internal = <Args, Result>(handler: Handler<Args, Result>, args: Args) =>
  fixture.invoke(handler, fixture.internal, args);
const send = (args: Safety, ctx = fixture.db.recipient) =>
  fixture.invoke(childMode.requestSafetyStop, ctx, args);

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Synthetic suite has no network")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function handoff() {
  const { db, invoke, claim, join } = fixture;
  const joined = await join(await claim());
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const command = verificationArgs(verified, request(451));
  const notice = {
    callId: command.callId,
    expectedCallVersion: command.expectedCallVersion,
    expectedAuthorityRevision: command.expectedAuthorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await invoke(handoffs.accept, db.caller, { ...notice, requestId: request(452) });
  await invoke(handoffs.accept, nearby, { ...notice, requestId: request(453) });
  const result = await invoke(handoffs.confirmHandoff, nearby, command);
  const safety: Safety = {
    callId: result.callId,
    lockId: row("childModeLocks")._id,
    expectedRevision: 1,
    requestId: request(454),
    action: "stop",
  };
  return { ...result, safety };
}

async function seedRecording(state: "ACTIVE" | "RECONNECTING" = "ACTIVE") {
  const { callId, version, authorityRevision, safety } = await handoff();
  const lobbyLease = await internal(closure.claim, { intentId: row("handoffClosureIntents")._id });
  await internal(closure.settle, { ...lobbyLease, roomAbsent: true });
  const intentId = row("chapterProvisionIntents")._id;
  const lease = await internal(provision.claim, { intentId });
  if (!lease) throw new Error("Expected a chapter provision lease");
  const { attempt } = lease;
  const admission = await internal(provision.dispatchPrepare, { intentId, attempt });
  if (!admission) throw new Error("Expected a persisted prepare dispatch");
  const roomSid = "RM_synthetic_child_safety";
  expect(await internal(provision.admitPrepare, admission)).toEqual({ admitted: true });
  expect(await internal(provision.settlePrepare, { ...admission, roomSid })).toBe(true);
  expect(await internal(provision.complete, { intentId, attempt })).toMatchObject({
    kind: "completed",
  });
  const callVersion = version + (state === "RECONNECTING" ? 2 : 1);
  await patch("callSessions", { status: state, version: callVersion });
  await patch("chapters", { status: "SETUP_IN_PROGRESS" });
  const recordingId = await fixture.db.db.insert("chapterRecordings", {
    schemaVersion: 1,
    callId,
    chapterId: admission.binding.chapterId,
    binding: { ...admission.binding, roomSid },
    phase: state === "RECONNECTING" ? "recovering" : "starting",
    version: 1,
    boundaryVersion: 1,
    startedAt: Date.now(),
    startCallVersion: version + 1,
    startAuthorityRevision: authorityRevision,
    remoteParticipantSid: "PA_synthetic_remote",
    childParticipantSid: "PA_synthetic_child",
    activation: {
      requestId: request(455),
      status: "running",
      attempt: 1,
      dueAt: Date.now(),
      leaseUntil: Date.now() + 1000,
    },
  });
  return { safety, callVersion, authorityRevision, recordingId };
}

describe("session-bound child safety commands", () => {
  it.each([
    ["ACTIVE", "stop"],
    ["RECONNECTING", "help"],
  ] as const)(
    "accepts %s %s with no current child participant and fences delayed activation and rejoin",
    async (status, action) => {
      const { safety, callVersion, authorityRevision, recordingId } = await seedRecording(status);
      expect(rows("chapterPresence")).toHaveLength(0);
      const expected = {
        callId: safety.callId,
        expectedCallVersion: callVersion,
        expectedAuthorityRevision: authorityRevision,
      };
      expect(
        await fixture.invoke(recordingApi.command, fixture.db.recipient, {
          ...expected,
          participantSid: "PA_synthetic_child",
          expectedBoundaryVersion: 1,
          requestId: request(456),
          command: action,
        }),
      ).toBeNull();
      await expect(send({ ...safety, action })).resolves.toEqual({ ok: true });
      expect(row("callSessions")).toMatchObject({
        status: "ENDING",
        open: true,
        version: callVersion + 1,
        authorityRevision: authorityRevision + 1,
      });
      expect(row("chapterRecordings")).toMatchObject({
        phase: "stopping",
        revocation: { status: "pending", dueAt: Date.now() + 2000 },
      });
      expect(rows("chapterShutdownIntents")).toHaveLength(1);
      expect(
        await fixture.invoke(inbox.detail, fixture.db.caller, { callId: safety.callId }),
      ).toMatchObject({ role: "caller", status: "ENDING" });
      expect(await fixture.invoke(childMode.state, fixture.db.recipient, {})).toEqual({
        state: "child",
        callId: safety.callId,
        lockId: safety.lockId,
        revision: 1,
        canReturn: false,
      });
      const beforeDuplicate = fixture.db.snapshot();
      await expect(send({ ...safety, action })).resolves.toEqual({ ok: true });
      expect(fixture.db.snapshot()).toEqual(beforeDuplicate);
      await expect(fixture.invoke(access.probe, fixture.db.recipient, expected)).rejects.toThrow();
      await internal(recordingApi.settleActivationResult, {
        recordingId,
        requestId: request(455),
        attempt: 1,
        outcome: { kind: "confirmed" },
      });
      expect(row("chapterRecordings")).toMatchObject({ phase: "stopping" });
      expect(row("callSessions").status).toBe("ENDING");
      expect(row("chapters").status).toBe("FINALIZING");
    },
  );

  it("accepts pre-capture help and blocks a subsequent start", async () => {
    const { safety, version, authorityRevision } = await handoff();
    await expect(send({ ...safety, action: "help" })).resolves.toEqual({ ok: true });
    expect(row("callSessions")).toMatchObject({ status: "CANCELLED", open: false });
    expect(rows("callShutdownIntents")).toHaveLength(1);
    expect(
      await fixture.invoke(inbox.detail, fixture.db.caller, { callId: safety.callId }),
    ).toMatchObject({ role: "caller", status: "CANCELLED" });
    const beforeStart = fixture.db.snapshot();
    expect(
      await fixture.invoke(recordingApi.command, fixture.db.caller, {
        callId: safety.callId,
        expectedCallVersion: version,
        expectedAuthorityRevision: authorityRevision,
        participantSid: "PA_synthetic_remote",
        expectedBoundaryVersion: 1,
        requestId: request(457),
        command: "start",
      }),
    ).toBeNull();
    expect(fixture.db.snapshot()).toEqual(beforeStart);
  });

  it("rejects other sessions and stale or unrelated targets with no mutations", async () => {
    const { safety } = await seedRecording();
    const before = fixture.db.snapshot();
    const { db } = fixture;
    for (const ctx of [
      db.caller,
      db.bind(GUARDIAN_ID, TABLET_SESSION),
      db.asAdult(GUARDIAN_ID, { sid: PHONE_SESSION, issuer: "https://other.example" }),
      db.asAdult(GUARDIAN_ID),
      db.asAdult(null),
    ]) {
      await expect(send(safety, ctx)).rejects.toThrow();
    }
    for (const invalid of [
      { expectedRevision: 2 },
      { lockId: "another-lock" },
      { callId: "another-call" },
      { requestId: "invalid" },
    ]) {
      await expect(send({ ...safety, ...invalid })).rejects.toThrow();
    }
    await expect(
      fixture.invoke(childMode.stop, db.recipient, { callId: safety.callId }),
    ).rejects.toThrow();
    expect(db.snapshot()).toEqual(before);
  });

  it("rolls back the whole stop on scheduling failure and accepts a retry", async () => {
    const { safety } = await seedRecording();
    const before = fixture.db.snapshot();
    const ctx = {
      ...fixture.db.recipient,
      scheduler: { runAt: vi.fn().mockRejectedValue(new Error("synthetic scheduler failure")) },
    };
    await expect(send(safety, ctx)).rejects.toThrow("synthetic scheduler failure");
    expect(fixture.db.snapshot()).toEqual(before);
    await expect(send(safety)).resolves.toEqual({ ok: true });
  });

  it("cancels a submitted turn and rejects the already leased worker's late output", async () => {
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    const { safety, callVersion, authorityRevision, recordingId } = await seedRecording();
    await patch("chapters", { status: "STORY_ACTIVE" });
    const chapter = row("chapters");
    const workerId = "synthetic-worker";
    const leaseToken = request(458);
    const jobId = await fixture.db.db.insert("chapterTurnJobs", {
      chapterId: chapter._id,
      environment: "test",
      processingMode: "synthetic",
      status: "running",
      workerId,
      leaseToken,
      leaseUntil: Date.now() + 1000,
      fallbackAt: Date.now() + 2000,
    });
    const turnId = await fixture.db.db.insert("chapterTurns", {
      recordingId,
      state: { kind: "submitted", jobId },
    });
    await fixture.db.db.insert("chapterBatons", {
      callId: safety.callId,
      chapterId: chapter._id,
      currentTurnId: turnId,
      holderRole: "child",
      version: 1,
      chapterVersion: chapter.version,
      callVersion,
      authorityRevision,
      status: "PROCESSING",
    });
    await expect(send({ ...safety, action: "help" })).resolves.toEqual({ ok: true });
    expect(row("chapterBatons")).toMatchObject({ status: "LOCKED" });
    expect(row("chapterTurns")).toMatchObject({ state: { kind: "cancelled" } });
    expect(row("chapterTurnJobs")).toMatchObject({ status: "cancelled" });
    expect(row("chapterTurnJobs")).not.toHaveProperty("leaseToken");
    expect(
      await internal(turns.finishWorker, {
        jobId,
        workerId,
        leaseToken,
        output: {
          kind: "approved",
          caption: "One little star waited by the path.",
          storyBeat: "A star appears.",
          nextTurnPrompt: "What happens next?",
          image: { art: "stars" },
          usage: chapterTurnStages.map((stage, index) => ({
            stage,
            status: "succeeded",
            provider: "fixture",
            model: `fixture-${stage}`,
            units: index === 0 ? 500 : 1,
            unit: index === 0 ? "audio_ms" : "request",
            costMicros: 0,
          })),
        },
      }),
    ).toEqual({ accepted: false });
    expect(rows("chapterTurnScenes")).toHaveLength(0);
  });
});
