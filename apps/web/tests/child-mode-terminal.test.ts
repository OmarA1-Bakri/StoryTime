import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterRoomAdmissionRequest } from "@storytime/validators/src/chapterRoomAdmission";
import { PHONE_SESSION } from "./fixtures/callDb";
import {
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";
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
type Verify = ReturnType<typeof verificationArgs>;

const terminal = await vi.importActual<{
  readChildModeTerminalEvidence: (ctx: TestContext, lock: Row) => Promise<boolean>;
  requestChildModeStop: (ctx: TestContext, lock: Row) => Promise<boolean>;
}>("../../../convex/lib/childModeTermination");
const purge = await vi.importActual<{
  reconcilePurge: (ctx: TestContext, id: string) => Promise<string>;
}>("../../../convex/lib/chapterPurge");
const handoffs = await vi.importActual<{
  accept: Handler<Omit<Verify, "callerConfirmed"> & { noticeVersion: string }>;
  confirmHandoff: Handler<
    Verify,
    { callId: string; version: number; authorityRevision: number; handoff: { handoffId: string } }
  >;
}>("../../../convex/recordingOps");
const childMode = await vi.importActual<{
  stop: Handler<{ callId: string }, { ok: true }>;
}>("../../../convex/childMode");
type Shutdown = {
  claim: Handler<Job, Lease | null>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
};
const lobbyShutdown = await vi.importActual<Shutdown>("../../../convex/callShutdown");
const chapterShutdown = await vi.importActual<Shutdown>("../../../convex/chapterShutdown");
const lobbyClosure = await vi.importActual<Shutdown>("../../../convex/handoffClosure");
const provision = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease, { kind: string } | null>;
  dispatchPrepare: Handler<Lease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<ChapterRoomAdmissionRequest, { admitted: boolean }>;
  settlePrepare: Handler<ChapterRoomAdmissionRequest & { roomSid: string }, boolean>;
  complete: Handler<Lease, { kind: string }>;
  fail: Handler<Lease & { reason: "invalid" }, { kind: string }>;
  settleDiscard: Handler<Lease & { removed: boolean; reason?: "unavailable" }, { kind: string }>;
}>("../../../convex/chapterProvision");
const recording = await vi.importActual<{
  closeTimedRecording: (
    ctx: TestContext,
    call: Row,
    chapter: Row,
    recording: Row,
    now: number,
    status: "ENDING",
  ) => Promise<unknown>;
}>("../../../convex/lib/chapterRecording");

let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
const roomSid = "RM_synthetic_child_mode_terminal";
const rows = (name: string) => fixture.db.tables[name] ?? [];
const row = (name: string) => rows(name)[0];
const context = () => fixture.internal;
const patch = (name: string, fields: Record<string, unknown>) =>
  fixture.db.db.patch(row(name)._id, fields);
const now = () => Date.now();
const advance = () => vi.setSystemTime(now() + 1_000);
const invoke = <Args, Result>(handler: Handler<Args, Result>, args: Args) =>
  fixture.invoke(handler, context(), args);
const canReturn = (lock = row("childModeLocks")) =>
  terminal.readChildModeTerminalEvidence(context(), lock);
const stop = (lock = row("childModeLocks")) =>
  fixture.db.runMutation(() => terminal.requestChildModeStop(context(), lock));

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockRejectedValue(new Error("Synthetic terminal suite has no network")),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function handoff() {
  const { db, invoke, join, claim } = fixture;
  const joined = await join(await claim());
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const call = { ...joined, ...verified };
  const command = verificationArgs(call, request(351));
  const notice = {
    callId: command.callId,
    expectedCallVersion: command.expectedCallVersion,
    expectedAuthorityRevision: command.expectedAuthorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await invoke(handoffs.accept, db.caller, { ...notice, requestId: request(352) });
  await invoke(handoffs.accept, nearby, { ...notice, requestId: request(353) });
  const result = await invoke(handoffs.confirmHandoff, nearby, command);
  expect(row("childModeLocks")).toMatchObject({ callId: result.callId, userId: GUARDIAN_ID });
  return { ...result, nearby };
}

async function claim(handler: Handler<Job, Lease | null>, name: string) {
  const lease = await invoke(handler, { intentId: row(name)._id });
  if (!lease) throw new Error(`Synthetic ${name} lease missing`);
  return lease;
}

async function closeLobby() {
  const lease = await claim(lobbyClosure.claim, "handoffClosureIntents");
  await invoke(lobbyClosure.settle, { ...lease, roomAbsent: true });
}

async function dispatchRoom() {
  await closeLobby();
  const { intentId, attempt } = await claim(provision.claim, "chapterProvisionIntents");
  const lease = { intentId, attempt };
  const admission = await invoke(provision.dispatchPrepare, lease);
  if (!admission) throw new Error("Synthetic chapter room dispatch missing");
  return { lease, admission };
}

async function bindRoom() {
  await handoff();
  const { lease, admission } = await dispatchRoom();
  expect(await invoke(provision.admitPrepare, admission)).toEqual({ admitted: true });
  expect(await invoke(provision.settlePrepare, { ...admission, roomSid })).toBe(true);
  return { lease, prepared: admission.binding };
}

describe("child return terminal evidence", () => {
  it("fences an early handoff once and waits for removal of the exact lobby", async () => {
    const { callId, nearby } = await handoff();
    expect(await stop({ ...row("childModeLocks"), userId: OWNER_ID })).toBe(false);
    await expect(fixture.invoke(childMode.stop, fixture.db.caller, { callId })).rejects.toThrow();
    await expect(fixture.invoke(childMode.stop, nearby, { callId })).resolves.toEqual({ ok: true });
    await expect(fixture.invoke(childMode.stop, nearby, { callId })).resolves.toEqual({ ok: true });
    expect(row("callSessions")).toMatchObject({ status: "CANCELLED", open: false });
    expect(rows("callShutdownIntents")).toHaveLength(1);
    expect(await canReturn()).toBe(false);

    const first = await claim(lobbyShutdown.claim, "callShutdownIntents");
    await invoke(lobbyShutdown.settle, { ...first, roomAbsent: false });
    expect(await canReturn()).toBe(false);
    advance();
    const retry = await claim(lobbyShutdown.claim, "callShutdownIntents");
    await invoke(lobbyShutdown.settle, { ...first, roomAbsent: true });
    expect(await canReturn()).toBe(false);
    await invoke(lobbyShutdown.settle, { ...retry, roomAbsent: true });
    expect(await canReturn()).toBe(true);
    expect(rows("chapterProvisionIntents")).toHaveLength(0);
    expect(row("childModeLocks")).not.toHaveProperty("terminalAt");
  });

  it("keeps a failed legacy prepare locked when its provider outcome is unknown", async () => {
    await handoff();
    await closeLobby();
    const lease = await claim(provision.claim, "chapterProvisionIntents");
    await patch("chapterProvisionIntents", {
      roomGeneration: undefined,
      retiredRoomGenerations: undefined,
    });
    await invoke(provision.fail, {
      intentId: lease.intentId,
      attempt: lease.attempt,
      reason: "invalid",
    });
    expect(await stop()).toBe(true);
    expect(await canReturn()).toBe(false);
    expect(row("chapterProvisionIntents")).toMatchObject({ status: "DEAD_LETTER", attempt: 1 });
  });

  it("fences a dispatched room before admission and allows return after duplicate Stop", async () => {
    await handoff();
    const { admission } = await dispatchRoom();
    expect(row("chapterMedia").status).toBe("PREPARED");
    expect(await stop()).toBe(true);
    expect(await stop()).toBe(true);
    expect(row("chapterProvisionIntents")).toMatchObject({
      status: "DEAD_LETTER",
      prepareAdmission: { state: "FENCED" },
    });
    expect(await invoke(provision.admitPrepare, admission)).toEqual({ admitted: false });
    expect(await invoke(provision.settlePrepare, { ...admission, roomSid })).toBe(false);
    expect(await canReturn()).toBe(true);
  });

  it("holds return after admission and Stop until the late exact room is discarded", async () => {
    await handoff();
    const { admission } = await dispatchRoom();
    expect(await invoke(provision.admitPrepare, admission)).toEqual({ admitted: true });
    expect(await stop()).toBe(true);
    expect(await stop()).toBe(true);
    expect(row("chapterProvisionIntents")).toMatchObject({
      status: "DEAD_LETTER",
      fenceReason: "prepare_outcome_uncertain",
      prepareAdmission: { state: "ADMITTED" },
    });
    expect(await canReturn()).toBe(false);
    expect(await invoke(provision.settlePrepare, { ...admission, roomSid })).toBe(true);
    expect(await canReturn()).toBe(false);
    const discard = await claim(provision.claim, "chapterProvisionIntents");
    expect(await invoke(provision.settleDiscard, { ...discard, removed: true })).toEqual({
      kind: "reconciled",
    });
    expect(await canReturn()).toBe(true);
  });

  it("allows an abort after lobby closure while the chapter room has never been leased", async () => {
    await handoff();
    await closeLobby();
    expect(await canReturn()).toBe(false);
    expect(await stop()).toBe(true);
    expect(await canReturn()).toBe(true);
    expect(
      await invoke(provision.claim, { intentId: row("chapterProvisionIntents")._id }),
    ).toBeNull();
    expect(row("chapterProvisionIntents")).toMatchObject({ status: "DEAD_LETTER", attempt: 0 });
    expect(await canReturn()).toBe(true);
  });

  it("waits for the failed provision's fenced exact discard, even with prepared metadata", async () => {
    const { lease } = await bindRoom();
    expect(await stop()).toBe(true);
    expect((await invoke(provision.heartbeat, lease))?.kind).toBe("discard");
    expect(await canReturn()).toBe(false);
    await invoke(provision.settleDiscard, { ...lease, removed: false, reason: "unavailable" });
    expect(await canReturn()).toBe(false);
    advance();
    const retry = await claim(provision.claim, "chapterProvisionIntents");
    await invoke(provision.settleDiscard, { ...lease, removed: true });
    expect(await canReturn()).toBe(false);
    expect((await invoke(provision.settleDiscard, { ...retry, removed: true })).kind).toBe(
      "reconciled",
    );
    expect(await canReturn()).toBe(true);
  });

  it.each([
    ["preserves eligibility", true, false],
    ["still completes erasure with an incomplete revocation receipt", false, false],
    ["still completes erasure with ambiguous legacy room history", true, true],
  ])("%s through actual purge", async (_label, confirmed, legacyHistory) => {
    const { lease, prepared } = await bindRoom();
    expect((await invoke(provision.complete, lease)).kind).toBe("completed");
    if (legacyHistory) {
      await patch("chapterProvisionIntents", {
        attempt: 2,
        roomGeneration: undefined,
        retiredRoomGenerations: undefined,
        settledPrepareReceipts: undefined,
      });
    }
    const eligible = confirmed && !legacyHistory;
    const call = row("callSessions");
    const chapter = row("chapters");
    const startCallVersion = Number(call.version) + 1;
    await patch("callSessions", { status: "ACTIVE", version: startCallVersion });
    await patch("chapters", { status: "STORY_ACTIVE" });
    await fixture.db.db.insert("chapterRecordings", {
      schemaVersion: 1,
      callId: call._id,
      chapterId: chapter._id,
      binding: { ...prepared, roomSid },
      phase: "recording",
      version: 1,
      boundaryVersion: 1,
      startedAt: now(),
      startCallVersion,
      startAuthorityRevision: call.authorityRevision,
      activation: { requestId: request(354), status: "confirmed", attempt: 1, dueAt: now() },
    });
    expect(await stop()).toBe(false);
    expect(row("callSessions")).toMatchObject({ status: "ACTIVE", open: true });
    await recording.closeTimedRecording(
      context(),
      call,
      chapter,
      row("chapterRecordings"),
      now(),
      "ENDING",
    );
    advance();
    await patch("chapterRecordings", { phase: "stopped", stoppedAt: now() });
    await patch("callSessions", { status: "ENDED", open: false });
    expect(await canReturn()).toBe(false);
    const shutdownLease = await claim(chapterShutdown.claim, "chapterShutdownIntents");
    await invoke(chapterShutdown.settle, { ...shutdownLease, roomAbsent: true });
    expect(await canReturn()).toBe(false);
    await patch("chapterRecordings", {
      revocation: {
        requestId: request(355),
        status: "confirmed",
        attempt: 1,
        dueAt: now(),
        ...(confirmed ? { confirmedAt: now() } : {}),
      },
    });
    expect(await canReturn()).toBe(eligible);

    await patch("chapters", { status: "DELETING" });
    const deletionId = await fixture.db.db.insert("chapterDeletionRequests", {
      environment: call.environment,
      familyId: call.familyId,
      profileId: call.profileId,
      chapterId: chapter._id,
      callId: call._id,
      requestedByUserId: OWNER_ID,
      status: "quarantined",
      version: 1,
      updatedAt: now(),
    });
    let status: string | undefined;
    for (let step = 0; step < 70 && status !== "completed"; step += 1) {
      status = await fixture.db.runMutation(() => purge.reconcilePurge(context(), deletionId));
    }
    expect(status).toBe("completed");
    for (const table of [
      "callSessions",
      "recordingHandoffs",
      "chapterRecordings",
      "chapterShutdownIntents",
    ]) {
      expect(rows(table)).toHaveLength(0);
    }
    const lock = row("childModeLocks");
    expect(lock).toMatchObject({ callId: call._id, revision: 1 });
    expect(lock.terminalAt).toBe(eligible ? now() : undefined);
    expect(await canReturn()).toBe(eligible);
    expect(await canReturn({ ...lock, terminalAt: undefined })).toBe(false);
    expect(await canReturn({ ...lock, terminalAt: now() + 1 })).toBe(false);
  });
});
