import {
  chapterRoomOperationRequestSchema,
  type ChapterRoomAdmissionRequest,
  type ChapterRoomOperationRequest,
  type ChapterRoomSettlementRequest,
} from "@storytime/validators/src/chapterRoomAdmission";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, ISSUED_AT, type Row, type TestContext } from "./fixtures/invitationDb";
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
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type Work = Lease & { kind: string };
type ActionContext = {
  runMutation: (ref: FunctionReference<"mutation">, args: never) => Promise<unknown>;
};
type Action = { _handler: (ctx: ActionContext, args: Job) => Promise<void> };
type Verify = ReturnType<typeof verificationArgs>;

const provision = await vi.importActual<{
  dispatchPrepare: Handler<Lease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<ChapterRoomAdmissionRequest, { admitted: boolean }>;
  settlePrepare: Handler<ChapterRoomSettlementRequest, boolean>;
  claim: Handler<Job, Work | null>;
  heartbeat: Handler<Lease, Work | null>;
  complete: Handler<Lease>;
  fail: Handler<Lease & { reason: string }>;
  settleDiscard: Handler<Lease & { removed: boolean }>;
  recoverDue: Handler<Record<string, never>>;
  claimRoomCleanup: Handler<Job, Work | null>;
  settleRoomCleanup: Handler<Lease & { removed: boolean }, boolean>;
  retryRoomCleanup: Handler<Job & { expectedAttempt: number }, boolean>;
  process: Action;
  cleanup: Action;
}>("../../../convex/chapterProvision");
const closure = await vi.importActual<{
  claim: Handler<Job, Lease>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/handoffClosure");
const recording = await vi.importActual<{
  accept: Handler<Omit<Verify, "callerConfirmed"> & { noticeVersion: string }>;
  confirmHandoff: Handler<Verify, { callId: string }>;
}>("../../../convex/recordingOps");
const childMode = await vi.importActual<{
  stop: Handler<{ callId: string }, { ok: true }>;
}>("../../../convex/childMode");
const terminal = await vi.importActual<{
  readChildModeTerminalEvidence: (ctx: TestContext, lock: Row) => Promise<boolean>;
}>("../../../convex/lib/childModeTermination");

const exactSid = "RM_synthetic_exact";
const differentSid = "RM_synthetic_other";
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
let requests: ChapterRoomOperationRequest[];
let admissions: ChapterRoomAdmissionRequest[];
let respond: (wire: ChapterRoomOperationRequest) => Response | Promise<Response>;

const invoke = <Args, Result>(handler: Handler<Args, Result>, args: Args) =>
  fixture.invoke(handler, fixture.internal, args);
const row = (table: string) => fixture.db.tables[table][0];
const job = () => ({ intentId: row("chapterProvisionIntents")._id });
const canReturn = () =>
  terminal.readChildModeTerminalEvidence(fixture.internal, row("childModeLocks"));
const operations = () => requests.map((wire) => wire.operation);

function success(wire: ChapterRoomOperationRequest, roomSid = exactSid) {
  return Response.json({
    operation: wire.operation,
    chapterRoomName: wire.binding.chapterRoomName,
    roomSid,
  });
}

function actionContext(): ActionContext {
  const handlers = {
    "chapterProvision:claim": provision.claim,
    "chapterProvision:heartbeat": provision.heartbeat,
    "chapterProvision:dispatchPrepare": provision.dispatchPrepare,
    "chapterProvision:complete": provision.complete,
    "chapterProvision:fail": provision.fail,
    "chapterProvision:settleDiscard": provision.settleDiscard,
    "chapterProvision:claimRoomCleanup": provision.claimRoomCleanup,
    "chapterProvision:settleRoomCleanup": provision.settleRoomCleanup,
  };
  return {
    runMutation(ref, args) {
      const name = getFunctionName(ref) as keyof typeof handlers;
      const handler: Handler<never> | undefined = handlers[name];
      if (!handler) throw new Error(`Unexpected mutation ${name}`);
      return invoke(handler, args);
    },
  };
}

const processProvision = () => provision.process._handler(actionContext(), job());
const processCleanup = () => provision.cleanup._handler(actionContext(), job());

async function setupHandoff() {
  const { db, invoke, join, claim } = fixture;
  const joined = await join(await claim());
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const command = verificationArgs({ ...joined, ...verified }, request(421));
  const notice = {
    callId: command.callId,
    expectedCallVersion: command.expectedCallVersion,
    expectedAuthorityRevision: command.expectedAuthorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await invoke(recording.accept, db.caller, { ...notice, requestId: request(422) });
  await invoke(recording.accept, nearby, { ...notice, requestId: request(423) });
  const { callId } = await invoke(recording.confirmHandoff, nearby, command);
  const lease = await fixture.invoke(closure.claim, fixture.internal, {
    intentId: row("handoffClosureIntents")._id,
  });
  await fixture.invoke(closure.settle, fixture.internal, {
    intentId: lease.intentId,
    attempt: lease.attempt,
    roomAbsent: true,
  });
  return () => invoke(childMode.stop, nearby, { callId });
}

beforeEach(async () => {
  fixture = await setupRecordingTest();
  requests = [];
  admissions = [];
  respond = success;
  vi.stubEnv("STORYTIME_WEB_ORIGIN", "https://synthetic.example");
  vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", "synthetic-chapter-room-secret-0123456789");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL, init: RequestInit) => {
      if (input.pathname !== "/api/internal/chapter-room" || typeof init.body !== "string") {
        throw new Error("Unexpected synthetic provider route");
      }
      const wire = chapterRoomOperationRequestSchema.parse(JSON.parse(init.body));
      requests.push(wire);
      if (wire.operation !== "prepare") return respond(wire);

      const { intentId, attempt, roomGeneration, binding } = wire;
      const command = { intentId, attempt, roomGeneration, binding };
      if (!(await invoke(provision.admitPrepare, command)).admitted) {
        return new Response(null, { status: 409 });
      }
      admissions.push(command);
      const result = await respond(wire);
      if (!result.ok) return result;
      const { roomSid } = (await result.clone().json()) as { roomSid: string };
      if (!(await invoke(provision.settlePrepare, { ...command, roomSid }))) {
        return new Response(null, { status: 503 });
      }
      return result;
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("interrupted child-mode room preparation", () => {
  it("queues an exact discard when a bound verify fails permanently", async () => {
    const stop = await setupHandoff();
    respond = (wire) =>
      wire.operation === "verify" ? new Response(null, { status: 400 }) : success(wire);
    await processProvision();
    await stop();
    expect(await canReturn()).toBe(false);
    expect(row("chapterProvisionIntents")).toMatchObject({
      status: "DEAD_LETTER",
      operation: "discard",
      roomSid: exactSid,
      cleanup: { status: "PENDING", attempt: 0 },
    });

    vi.setSystemTime(Number(row("chapterProvisionIntents").cleanupDueAt));
    await invoke(provision.recoverDue, {});
    await processCleanup();
    await processCleanup();
    expect(operations()).toEqual(["prepare", "verify", "discard"]);
    expect(requests[2].binding).toMatchObject({ ...requests[0].binding, roomSid: exactSid });
    expect(await canReturn()).toBe(true);
  });

  it("keeps the confirmed discard when a call closes before reprepare starts", async () => {
    const stop = await setupHandoff();
    respond = (wire) =>
      wire.operation === "verify" ? new Response(null, { status: 409 }) : success(wire);
    await processProvision();
    expect(await canReturn()).toBe(false);
    await stop();
    await invoke(provision.recoverDue, {});
    await processProvision();
    expect(operations()).toEqual(["prepare", "verify", "discard"]);
    expect(row("chapterProvisionIntents")).toMatchObject({
      status: "DEAD_LETTER",
      operation: "discard",
      roomSid: exactSid,
      reconciledAt: expect.any(Number),
    });
    expect(await canReturn()).toBe(true);
  });

  it("fences a new dispatch that never won admission after invalidating the old receipt", async () => {
    const stop = await setupHandoff();
    respond = (wire) =>
      wire.operation === "verify" ? new Response(null, { status: 409 }) : success(wire);
    await processProvision();
    expect(row("chapterProvisionIntents").reconciledAt).toEqual(expect.any(Number));
    const next = await invoke(provision.claim, job());
    expect(next).toMatchObject({ kind: "prepare", attempt: 2 });
    expect(row("chapterProvisionIntents")).not.toHaveProperty("reconciledAt");
    const dispatch = await invoke(provision.dispatchPrepare, { ...job(), attempt: 2 });
    if (!dispatch) throw new Error("Expected the new prepare dispatch");
    expect(dispatch.binding.chapterRoomName).not.toBe(requests[0].binding.chapterRoomName);
    await stop();
    expect(await canReturn()).toBe(true);
    expect(await invoke(provision.admitPrepare, dispatch)).toEqual({ admitted: false });
    expect(operations()).toEqual(["prepare", "verify", "discard"]);
  });

  it("uses the exact settlement after stop for cleanup and rejects a different SID", async () => {
    const stop = await setupHandoff();
    respond = async (wire) => {
      if (wire.operation === "prepare") {
        await stop();
        expect(await canReturn()).toBe(false);
      }
      return success(wire);
    };
    await processProvision();
    await processProvision();
    expect(operations()).toEqual(["prepare", "discard"]);
    expect(await canReturn()).toBe(true);
    expect(await invoke(provision.settlePrepare, { ...admissions[0], roomSid: differentSid })).toBe(
      false,
    );
    expect(row("chapterProvisionIntents").roomSid).toBe(exactSid);
  });

  it("routes exhausted verification to bounded cleanup without re-preparing", async () => {
    const stop = await setupHandoff();
    respond = (wire) =>
      wire.operation === "verify" ? new Response(null, { status: 503 }) : success(wire);
    await processProvision();
    for (let attempt = 2; attempt <= 5; attempt++) {
      vi.setSystemTime(Number(row("chapterProvisionIntents").notBefore));
      await processProvision();
    }
    await stop();
    expect(row("chapterProvisionIntents")).toMatchObject({
      operation: "discard",
      status: "DEAD_LETTER",
      terminalReason: "attempts_exhausted",
    });
    expect(await canReturn()).toBe(false);
    vi.setSystemTime(Number(row("chapterProvisionIntents").cleanupDueAt));
    await processCleanup();
    expect(operations()).toEqual(["prepare", ...Array(5).fill("verify"), "discard"]);
    expect(await canReturn()).toBe(true);
  });

  it("re-arms an older dead-lettered verify once with the expected cleanup attempt", async () => {
    const stop = await setupHandoff();
    respond = (wire) =>
      wire.operation === "verify" ? new Response(null, { status: 400 }) : success(wire);
    await processProvision();
    await fixture.db.db.patch(job().intentId, {
      operation: "verify",
      status: "DEAD_LETTER",
      fenceReason: "provider_invalid",
      terminalReason: undefined,
      cleanup: undefined,
      cleanupDueAt: undefined,
    });
    await stop();
    expect(await invoke(provision.retryRoomCleanup, { ...job(), expectedAttempt: 1 })).toBe(false);
    expect(await invoke(provision.retryRoomCleanup, { ...job(), expectedAttempt: 0 })).toBe(true);
    expect(await invoke(provision.retryRoomCleanup, { ...job(), expectedAttempt: 0 })).toBe(false);
    expect(await canReturn()).toBe(false);
    vi.setSystemTime(Number(row("chapterProvisionIntents").cleanupDueAt));
    await processCleanup();
    expect(operations()).toEqual(["prepare", "verify", "discard"]);
    expect(await canReturn()).toBe(true);
  });

  it("rejects a mismatched provider SID and only accepts the live cleanup attempt", async () => {
    const stop = await setupHandoff();
    respond = (wire) =>
      wire.operation === "verify" ? new Response(null, { status: 400 }) : success(wire);
    await processProvision();
    await stop();
    vi.setSystemTime(Number(row("chapterProvisionIntents").cleanupDueAt));
    const abandoned = await invoke(provision.claimRoomCleanup, job());
    expect(abandoned).toMatchObject({ attempt: 1 });
    vi.setSystemTime(Number(row("chapterProvisionIntents").cleanupDueAt));
    await processCleanup();
    vi.setSystemTime(Number(row("chapterProvisionIntents").cleanupDueAt));
    respond = (wire) => success(wire, differentSid);
    await processCleanup();
    expect(await invoke(provision.settleRoomCleanup, { ...job(), attempt: 1, removed: true })).toBe(
      false,
    );
    expect(await canReturn()).toBe(false);
    vi.setSystemTime(Number(row("chapterProvisionIntents").cleanupDueAt));
    respond = success;
    await processCleanup();
    expect(operations()).toEqual(["prepare", "verify", "discard", "discard"]);
    expect(await invoke(provision.settleRoomCleanup, { ...job(), attempt: 3, removed: true })).toBe(
      false,
    );
    expect(await canReturn()).toBe(true);
  });

  it("holds an admitted unknown outcome until exact late settlement and discard", async () => {
    const stop = await setupHandoff();
    respond = () => new Response(null, { status: 503 });
    await processProvision();
    await stop();
    vi.setSystemTime(Date.now() + 60_000);
    await invoke(provision.recoverDue, {});
    await processProvision();
    await processCleanup();
    expect(operations()).toEqual(["prepare"]);
    expect(row("chapterProvisionIntents")).not.toHaveProperty("reconciledAt");
    expect(await canReturn()).toBe(false);

    const settlement = { ...admissions[0], roomSid: exactSid };
    expect(await invoke(provision.settlePrepare, { ...settlement, attempt: 2 })).toBe(false);
    expect(await invoke(provision.settlePrepare, settlement)).toBe(true);
    expect(row("chapterProvisionIntents")).toMatchObject({
      operation: "discard",
      roomSid: exactSid,
    });
    expect(await canReturn()).toBe(false);

    respond = success;
    await processProvision();
    expect(operations()).toEqual(["prepare", "discard"]);
    expect(requests[1].binding).toEqual({ ...settlement.binding, roomSid: exactSid });
    expect(await canReturn()).toBe(true);
  });

  it("does not admit a second provider invocation after an ambiguous dispatch", async () => {
    const stop = await setupHandoff();
    respond = () => new Response(null, { status: 503 });
    await processProvision();
    vi.setSystemTime(Date.now() + 60_000);
    expect(await invoke(provision.admitPrepare, admissions[0])).toEqual({ admitted: false });
    await invoke(provision.recoverDue, {});
    await processProvision();
    await stop();
    expect(row("chapterProvisionIntents")).not.toHaveProperty("roomSid");
    expect(operations()).toEqual(["prepare"]);
    expect(admissions).toHaveLength(1);
    expect(await canReturn()).toBe(false);
    expect(await invoke(provision.retryRoomCleanup, { ...job(), expectedAttempt: 0 })).toBe(false);
  });
});
