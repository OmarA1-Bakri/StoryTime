import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "../../../packages/validators/src/chapterRoomAdmission";
import { PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import {
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  identityFor,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  calls,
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
type Call = { callId: string };
type Return = { lockId: string; expectedRevision: number; requestId: string };
type Safety = Call & Return & { action: "stop" | "help" };
type Alert = Call & { childSafetyRequested: true };
type Lease = { intentId: string; attempt: number };
type RecordingId = { recordingId: string };
type RevocationLease = RecordingId & { attempt: number; requestId: string };
type RecordingCommand = Omit<Verify, "callerConfirmed"> & {
  command: "help" | "stop";
  expectedBoundaryVersion: number;
  participantSid: string;
};

const childMode = await vi.importActual<{
  requestSafetyStop: Handler<Safety, { ok: true }>;
  returnToAdult: Handler<Return & { recentAuthProof: string }>;
  stop: Handler<Call>;
  call: Handler<Call>;
}>("../../../convex/childMode");
const handoffs = await vi.importActual<{
  accept: Handler<Omit<Verify, "callerConfirmed"> & { noticeVersion: string }>;
  confirmHandoff: Handler<Verify, Call & { version: number }>;
}>("../../../convex/recordingOps");
const inbox = await vi.importActual<{
  list: Handler<Record<string, never>, unknown[]>;
  detail: Handler<Call>;
  pendingSafetyAlerts: Handler<Record<string, never>, Alert[]>;
  acknowledgeSafetyAlert: Handler<Call, { ok: true }>;
}>("../../../convex/callInbox");
const lobbyShutdown = await vi.importActual<{
  claim: Handler<Pick<Lease, "intentId">, Lease | null>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/callShutdown");
const chapterShutdown = await vi.importActual<{
  claim: Handler<Pick<Lease, "intentId">, Lease | null>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/chapterShutdown");
const closure = await vi.importActual<{
  claim: Handler<Pick<Lease, "intentId">, Lease | null>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/handoffClosure");
const provision = await vi.importActual<{
  claim: Handler<Pick<Lease, "intentId">, Lease | null>;
  dispatchPrepare: Handler<Lease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<ChapterRoomAdmissionRequest, { admitted: boolean }>;
  settlePrepare: Handler<ChapterRoomSettlementRequest, boolean>;
  complete: Handler<Lease, { kind: string }>;
}>("../../../convex/chapterProvision");
const recording = await vi.importActual<{
  command: Handler<RecordingCommand>;
  claimRevocationLease: Handler<RecordingId, RevocationLease | null>;
  settleRevocationResult: Handler<RevocationLease & { outcome: { kind: "confirmed" } }>;
}>("../../../convex/chapterRecording");
const finalization = await vi.importActual<{ reconcile: Handler<RecordingId> }>(
  "../../../convex/chapterFinalization",
);
const purge = await vi.importActual<{
  reconcilePurge: (ctx: TestContext, id: string) => Promise<string>;
}>("../../../convex/lib/chapterPurge");

const issuer = "https://synthetic.example";
const key = "synthetic-child-safety-alert-key-at-least-32-bytes";
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
const row = (table: string) => fixture.db.tables[table][0];
const tablet = () => fixture.db.bind(GUARDIAN_ID, TABLET_SESSION);
const send = (args: Safety, ctx = fixture.db.recipient) =>
  fixture.invoke(childMode.requestSafetyStop, ctx, args);
const list = (ctx: TestContext) => fixture.invoke(inbox.pendingSafetyAlerts, ctx, {});
const dismiss = (ctx: TestContext, callId: string) =>
  fixture.invoke(inbox.acknowledgeSafetyAlert, ctx, { callId });

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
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
    issuer,
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const command = verificationArgs(verified, request(601));
  const notice = {
    callId: command.callId,
    expectedCallVersion: command.expectedCallVersion,
    expectedAuthorityRevision: command.expectedAuthorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await invoke(handoffs.accept, db.caller, { ...notice, requestId: request(602) });
  await invoke(handoffs.accept, nearby, { ...notice, requestId: request(603) });
  const { callId } = await invoke(handoffs.confirmHandoff, nearby, command);
  return {
    callId,
    lockId: row("childModeLocks")._id,
    expectedRevision: 1,
    requestId: request(604),
    action: "help",
  } as const;
}

async function settleLobbyShutdown() {
  const { invoke, internal } = fixture;
  const lease = await invoke(lobbyShutdown.claim, internal, {
    intentId: row("callShutdownIntents")._id,
  });
  if (!lease) throw new Error("Expected exact lobby shutdown lease");
  await invoke(lobbyShutdown.settle, internal, { ...lease, roomAbsent: true });
}

async function returnToAdult({ lockId, expectedRevision }: Return) {
  const { db, invoke } = fixture;
  vi.setSystemTime(ISSUED_AT + 120_000);
  const payload = { lockId, expectedRevision, requestId: request(605) };
  const iat = Math.floor(Date.now() / 1000);
  const recentAuthProof = await issueRecentAuthProof({
    key,
    identity: { issuer, subject: identityFor(GUARDIAN_ID).subject, sid: PHONE_SESSION },
    environment: "test",
    action: "childMode:returnToAdult",
    payload,
    claims: { fva: [0, -1], iat, exp: iat + 120 },
    nowMs: Date.now(),
  });
  if (!recentAuthProof) throw new Error("Expected synthetic adult-return proof");
  expect(
    await invoke(childMode.returnToAdult, db.recipient, { ...payload, recentAuthProof }),
  ).toEqual({ state: "adult" });
}

async function startSyntheticCapture(safety: Safety, attached: boolean) {
  const { db, internal, invoke } = fixture;
  const closureLease = await invoke(closure.claim, internal, {
    intentId: row("handoffClosureIntents")._id,
  });
  if (!closureLease) throw new Error("Expected handoff closure lease");
  await invoke(closure.settle, internal, { ...closureLease, roomAbsent: true });
  const lease = await invoke(provision.claim, internal, {
    intentId: row("chapterProvisionIntents")._id,
  });
  if (!lease) throw new Error("Expected chapter provision lease");
  const admission = await invoke(provision.dispatchPrepare, internal, lease);
  if (!admission) throw new Error("Expected chapter room admission");
  const roomSid = "RM_synthetic_safety_alert";
  expect(await invoke(provision.admitPrepare, internal, admission)).toEqual({ admitted: true });
  expect(await invoke(provision.settlePrepare, internal, { ...admission, roomSid })).toBe(true);
  expect(await invoke(provision.complete, internal, lease)).toMatchObject({ kind: "completed" });
  const call = row("callSessions");
  const chapter = row("chapters");
  const version = Number(call.version) + 1;
  const authorityRevision = Number(call.authorityRevision);
  const remoteParticipantSid = "PA_synthetic_remote";
  const childParticipantSid = "PA_synthetic_child";
  await db.db.patch(call._id, { status: "ACTIVE", version });
  await db.db.patch(chapter._id, { status: "STORY_ACTIVE" });
  await db.db.insert("chapterRecordings", {
    schemaVersion: 1,
    callId: call._id,
    chapterId: chapter._id,
    binding: { ...admission.binding, roomSid },
    phase: "recording",
    version: 1,
    boundaryVersion: 1,
    startedAt: Date.now(),
    startCallVersion: version,
    startAuthorityRevision: authorityRevision,
    remoteParticipantSid,
    childParticipantSid,
    activation: { requestId: request(608), status: "confirmed", attempt: 1, dueAt: Date.now() },
  });
  if (attached) {
    for (const [role, identity, connectionId] of [
      ["remote", admission.binding.remoteParticipantId, remoteParticipantSid],
      ["child", admission.binding.childParticipantId, childParticipantSid],
    ]) {
      await db.db.insert("chapterPresence", {
        schemaVersion: 1,
        environment: call.environment,
        callId: call._id,
        chapterId: chapter._id,
        provisionIntentId: lease.intentId,
        roomName: admission.binding.chapterRoomName,
        roomSid,
        callVersion: version,
        authorityRevision,
        role,
        identity,
        connectionId,
        occurredAt: Date.now(),
        kind: "joined",
      });
    }
  }
  return {
    callId: safety.callId,
    expectedCallVersion: version,
    expectedAuthorityRevision: authorityRevision,
    expectedBoundaryVersion: 1,
    requestId: request(609),
    remoteParticipantSid,
    childParticipantSid,
  };
}

async function closeSyntheticCapture() {
  const { internal, invoke } = fixture;
  const recordingId = row("chapterRecordings")._id;
  const shutdown = await invoke(chapterShutdown.claim, internal, {
    intentId: row("chapterShutdownIntents")._id,
  });
  if (!shutdown) throw new Error("Expected exact chapter shutdown lease");
  await invoke(chapterShutdown.settle, internal, { ...shutdown, roomAbsent: true });

  const revocation = await invoke(recording.claimRevocationLease, internal, { recordingId });
  if (!revocation) throw new Error("Expected exact chapter revocation lease");
  await invoke(recording.settleRevocationResult, internal, {
    recordingId,
    attempt: revocation.attempt,
    requestId: revocation.requestId,
    outcome: { kind: "confirmed" },
  });
  await expect(invoke(finalization.reconcile, internal, { recordingId })).resolves.toBe("ended");
  expect(row("callSessions")).toMatchObject({ status: "ENDED", open: false });
  expect(row("chapterRecordings")).toMatchObject({ phase: "stopped" });
}

function childRecordingCommand(capture: Awaited<ReturnType<typeof startSyntheticCapture>>) {
  return {
    callId: capture.callId,
    expectedCallVersion: capture.expectedCallVersion,
    expectedAuthorityRevision: capture.expectedAuthorityRevision,
    expectedBoundaryVersion: capture.expectedBoundaryVersion,
    participantSid: capture.childParticipantSid,
    requestId: capture.requestId,
  };
}

async function deliverFreshTerminalSignals(
  safety: Safety,
  command: Omit<RecordingCommand, "command">,
  firstRequest: number,
) {
  const { db, invoke } = fixture;
  const { version, authorityRevision } = row("callSessions");
  for (const [index, action] of (["stop", "help"] as const).entries()) {
    const requestId = request(firstRequest + index);
    await expect(send({ ...safety, action, requestId })).resolves.toEqual({ ok: true });
    await expect(
      invoke(recording.command, db.recipient, {
        ...command,
        command: action,
        requestId,
        expectedCallVersion: Number(version),
        expectedAuthorityRevision: Number(authorityRevision),
      }),
    ).resolves.toBeNull();
  }
}

describe("adult child safety alerts", () => {
  it("keeps a content-free alert for each adult through terminal state and verified return", async () => {
    const { db, invoke } = fixture;
    const safety = await handoff();
    const { callId } = safety;
    const alert = { callId, childSafetyRequested: true };
    await expect(list(db.caller)).resolves.toEqual([]);
    await expect(send(safety)).resolves.toEqual({ ok: true });
    expect(row("callSessions")).toMatchObject({ open: false, status: "CANCELLED" });
    await expect(list(db.caller)).resolves.toEqual([alert]);
    await expect(list(tablet())).resolves.toEqual([alert]);
    await expect(list(db.recipient)).rejects.toMatchObject({ data: { code: "child_mode_locked" } });
    await expect(dismiss(db.recipient, callId)).rejects.toMatchObject({
      data: { code: "child_mode_locked" },
    });
    await expect(invoke(childMode.call, db.recipient, { callId })).resolves.toEqual({
      status: "CANCELLED",
    });
    await expect(invoke(inbox.detail, db.caller, { callId })).resolves.toMatchObject(alert);
    await expect(invoke(inbox.list, db.caller, {})).resolves.toEqual([
      expect.objectContaining(alert),
    ]);

    const call = row("callSessions");
    for (let i = 0; i < 10; i += 1) {
      await db.db.insert("callSessions", {
        callerAdultId: call.callerAdultId,
        callerDeviceId: call.callerDeviceId,
        profileId: call.profileId,
        familyId: call.familyId,
        environment: call.environment,
        open: false,
        status: "CANCELLED",
      });
    }
    expect(await invoke(inbox.list, db.caller, {})).not.toContainEqual(
      expect.objectContaining({ callId }),
    );
    await expect(list(db.caller)).resolves.toEqual([alert]);

    await expect(dismiss(db.caller, callId)).resolves.toEqual({ ok: true });
    await expect(dismiss(db.caller, callId)).resolves.toEqual({ ok: true });
    await expect(send({ ...safety, action: "stop", requestId: request(606) })).resolves.toEqual({
      ok: true,
    });
    await expect(list(db.caller)).resolves.toEqual([]);
    await expect(invoke(inbox.detail, db.caller, { callId })).resolves.toMatchObject(alert);
    await expect(list(tablet())).resolves.toEqual([alert]);

    await settleLobbyShutdown();
    await returnToAdult(safety);
    await expect(list(db.recipient)).resolves.toEqual([alert]);
    await expect(invoke(inbox.detail, db.recipient, { callId })).resolves.toMatchObject(alert);
    await expect(dismiss(db.recipient, callId)).resolves.toEqual({ ok: true });
    await expect(list(tablet())).resolves.toEqual([]);
  });

  it("denies stale lock revisions and sessions without the exact lock", async () => {
    const safety = await handoff();
    const before = fixture.db.snapshot();
    for (const [input, ctx] of [
      [{ ...safety, expectedRevision: 2 }, fixture.db.recipient],
      [{ ...safety, lockId: "other-lock" }, fixture.db.recipient],
      [safety, tablet()],
      [safety, fixture.db.caller],
    ] as const) {
      await expect(send(input, ctx)).rejects.toMatchObject({
        data: { code: "child_mode_unavailable" },
      });
    }
    expect(fixture.db.snapshot()).toEqual(before);
    await expect(list(fixture.db.caller)).resolves.toEqual([]);
  });

  it("offers pending alerts to a fresh verified adult session before Calls registration", async () => {
    const { db, invoke } = fixture;
    const fresh = db.bind(GUARDIAN_ID, "sess_AlertOnly");
    const withoutSession = db.asAdult(OWNER_ID, { issuer });
    const safety = await handoff();
    await send(safety);
    await expect(list(fresh)).resolves.toEqual([
      { callId: safety.callId, childSafetyRequested: true },
    ]);
    await expect(list(withoutSession)).rejects.toMatchObject({
      data: { code: "child_mode_session_unavailable" },
    });
    await expect(invoke(inbox.list, fresh, {})).rejects.toMatchObject({
      data: { code: "call_device_unavailable" },
    });
    await expect(dismiss(fresh, safety.callId)).resolves.toEqual({ ok: true });
    await expect(list(tablet())).resolves.toEqual([]);
    await expect(list(db.caller)).resolves.toEqual([
      { callId: safety.callId, childSafetyRequested: true },
    ]);
  });

  it("does not attribute an adult cancellation or a late child retry to the child", async () => {
    const safety = await handoff();
    const { db, invoke } = fixture;
    const cancel = invoke(calls.cancel, db.caller, {
      callId: safety.callId,
      expectedVersion: Number(row("callSessions").version),
      requestId: request(607),
    });
    const childRetry = send(safety);
    await expect(cancel).resolves.toMatchObject({ status: "CANCELLED" });
    await expect(childRetry).resolves.toEqual({ ok: true });
    await expect(list(db.caller)).resolves.toEqual([]);
    await expect(list(tablet())).resolves.toEqual([]);
    expect(await invoke(inbox.detail, db.caller, { callId: safety.callId })).not.toHaveProperty(
      "childSafetyRequested",
    );
  });

  it("hides alerts from an unrelated authenticated adult and a revoked participant", async () => {
    const { db, invoke } = fixture;
    const unrelated = db.bind(OTHER_ID, "sess_Unrelated");
    const safety = await handoff();
    const { callId } = safety;
    await send(safety);
    await expect(list(unrelated)).resolves.toEqual([]);
    await expect(dismiss(unrelated, callId)).rejects.toMatchObject({
      data: { code: "call_access_denied" },
    });
    await expect(invoke(inbox.detail, unrelated, { callId })).rejects.toMatchObject({
      data: { code: "call_device_unavailable" },
    });
    await db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
    await expect(list(tablet())).resolves.toEqual([]);
    await expect(dismiss(tablet(), callId)).rejects.toMatchObject({
      data: { code: "call_access_denied" },
    });
    await expect(list(db.caller)).resolves.toEqual([{ callId, childSafetyRequested: true }]);
  });

  it.each(["locked", "attached", "remote"] as const)(
    "attributes a recording stop from the %s path correctly",
    async (source) => {
      const { db, invoke } = fixture;
      const safety = await handoff();
      const { remoteParticipantSid, childParticipantSid, ...expected } =
        await startSyntheticCapture(safety, source !== "locked");
      if (source === "locked") {
        await expect(send(safety)).resolves.toEqual({ ok: true });
      } else {
        const isChild = source === "attached";
        await expect(
          invoke(recording.command, isChild ? db.recipient : db.caller, {
            ...expected,
            participantSid: isChild ? childParticipantSid : remoteParticipantSid,
            command: "help",
          }),
        ).resolves.toMatchObject({ phase: "stopping", canPublish: false });
        if (!isChild) await expect(send(safety)).resolves.toEqual({ ok: true });
      }
      const alerts =
        source === "remote" ? [] : [{ callId: safety.callId, childSafetyRequested: true }];
      await expect(list(db.caller)).resolves.toEqual(alerts);
      await expect(list(tablet())).resolves.toEqual(alerts);
      expect(row("callSessions")).toMatchObject({ status: "ENDING", open: true });
      expect(row("chapterRecordings")).toMatchObject({ phase: "stopping" });
    },
  );

  it.each([
    { source: "attached", action: "stop", firstRole: "caller" },
    { source: "attached", action: "help", firstRole: "recipient" },
    { source: "reconnecting lock", action: "stop", firstRole: "recipient" },
    { source: "reconnecting lock", action: "help", firstRole: "caller" },
  ] as const)(
    "preserves $firstRole dismissal after $action via the $source and terminal closure",
    async ({ source, action, firstRole }) => {
      const { db, invoke } = fixture;
      const safety = { ...(await handoff()), action };
      const command = childRecordingCommand(
        await startSyntheticCapture(safety, source === "attached"),
      );
      const attached = { ...command, command: action };
      const alert = { callId: safety.callId, childSafetyRequested: true };
      if (source === "attached") {
        await expect(invoke(recording.command, db.recipient, attached)).resolves.toMatchObject({
          phase: "stopping",
          canPublish: false,
        });
      } else {
        const startedAt = Date.now();
        await db.db.patch(safety.callId, {
          status: "RECONNECTING",
          version: command.expectedCallVersion + 1,
          reconnect: {
            startedAt,
            deadlineAt: startedAt + 60_000,
            role: "child",
            lostParticipantSid: command.participantSid,
          },
        });
        await expect(send(safety)).resolves.toEqual({ ok: true });
      }
      expect(row("callSessions")).toMatchObject({ status: "ENDING", open: true });
      await expect(list(db.caller)).resolves.toEqual([alert]);
      await expect(list(tablet())).resolves.toEqual([alert]);
      await closeSyntheticCapture();

      const [first, other] = firstRole === "caller" ? [db.caller, tablet()] : [tablet(), db.caller];
      for (const [adult, remaining, firstRequest] of [
        [first, [alert], 611],
        [other, [], 613],
      ] as const) {
        // Acknowledgment removes only this adult's pending flag. Keep the child lock active so
        // redelivery actually reaches the safety handlers after transport has closed.
        await expect(dismiss(adult, safety.callId)).resolves.toEqual({ ok: true });
        const before = db.snapshot();
        await expect(send(safety)).resolves.toEqual({ ok: true });
        await expect(invoke(recording.command, db.recipient, attached)).resolves.toBeNull();
        await deliverFreshTerminalSignals(safety, command, firstRequest);
        expect(db.snapshot()).toEqual(before);
        expect(row("callSessions").childSafetyRequested).toBe(true);
        await expect(list(first)).resolves.toEqual([]);
        await expect(list(other)).resolves.toEqual(remaining);
      }
      expect(row("callSessions").callerSafetyAlertPending).toBeUndefined();
      expect(row("callSessions").recipientSafetyAlertPending).toBeUndefined();
    },
  );

  it("does not attribute an adult-ended recording to late child Stop or Help", async () => {
    const { db, invoke } = fixture;
    const safety = await handoff();
    const capture = await startSyntheticCapture(safety, true);
    const command = childRecordingCommand(capture);
    await expect(
      invoke(recording.command, db.caller, {
        ...command,
        participantSid: capture.remoteParticipantSid,
        command: "stop",
      }),
    ).resolves.toMatchObject({ phase: "stopping", canPublish: false });
    await closeSyntheticCapture();
    const before = db.snapshot();
    await deliverFreshTerminalSignals(safety, command, 611);
    expect(db.snapshot()).toEqual(before);
    expect(row("callSessions").childSafetyRequested).toBeUndefined();
    expect(row("callSessions").callerSafetyAlertPending).toBeUndefined();
    expect(row("callSessions").recipientSafetyAlertPending).toBeUndefined();
    await expect(list(db.caller)).resolves.toEqual([]);
    await expect(list(tablet())).resolves.toEqual([]);
  });

  it.each([
    { status: "ACTIVE", open: false },
    { status: "RECONNECTING", open: false },
    { status: "ENDED", open: true },
  ] as const)("denies Stop and Help when status is $status and open is $open", async (state) => {
    const { db, invoke } = fixture;
    const safety = await handoff();
    const command = childRecordingCommand(await startSyntheticCapture(safety, true));
    await db.db.patch(safety.callId, state);
    const before = db.snapshot();
    for (const action of ["stop", "help"] as const) {
      await expect(send({ ...safety, action })).rejects.toMatchObject({
        data: { code: "child_mode_stop_unavailable" },
      });
      await expect(
        invoke(recording.command, db.recipient, { ...command, command: action }),
      ).resolves.toBeNull();
    }
    expect(db.snapshot()).toEqual(before);
    expect(row("callSessions").childSafetyRequested).toBeUndefined();
    await expect(list(db.caller)).resolves.toEqual([]);
    await expect(list(tablet())).resolves.toEqual([]);
  });

  it("rolls the alert back when teardown cannot commit", async () => {
    const safety = await handoff();
    const { db } = fixture;
    const before = db.snapshot();
    const ctx = {
      ...db.recipient,
      scheduler: { runAt: vi.fn().mockRejectedValue(new Error("synthetic scheduler failure")) },
    };
    await expect(send(safety, ctx)).rejects.toThrow("synthetic scheduler failure");
    expect(db.snapshot()).toEqual(before);
    await expect(list(db.caller)).resolves.toEqual([]);
    await expect(send(safety)).resolves.toEqual({ ok: true });
    await expect(list(db.caller)).resolves.toEqual([
      { callId: safety.callId, childSafetyRequested: true },
    ]);
  });

  it("hides quarantined alerts and erases both pending notices with the call", async () => {
    const safety = await handoff();
    await startSyntheticCapture(safety, false);
    await send(safety);
    const { db, internal, invoke } = fixture;
    const call = row("callSessions");
    const chapter = row("chapters");
    const capture = row("chapterRecordings");
    await expect(list(db.caller)).resolves.toEqual([
      { callId: call._id, childSafetyRequested: true },
    ]);
    vi.setSystemTime(ISSUED_AT + 1_000);
    await db.db.patch(capture._id, { phase: "stopped", stoppedAt: Date.now() });
    await db.db.patch(call._id, { status: "ENDED", open: false });
    const lease = await invoke(chapterShutdown.claim, internal, {
      intentId: row("chapterShutdownIntents")._id,
    });
    if (!lease) throw new Error("Expected exact chapter shutdown lease");
    await invoke(chapterShutdown.settle, internal, { ...lease, roomAbsent: true });
    await db.db.patch(capture._id, {
      revocation: {
        requestId: request(610),
        status: "confirmed",
        attempt: 1,
        dueAt: Date.now(),
        confirmedAt: Date.now(),
      },
    });
    await db.db.patch(chapter._id, { status: "DELETING" });
    const deletionId = await db.db.insert("chapterDeletionRequests", {
      environment: call.environment,
      familyId: call.familyId,
      profileId: call.profileId,
      chapterId: chapter._id,
      callId: call._id,
      requestedByUserId: OWNER_ID,
      status: "quarantined",
      version: 1,
      updatedAt: Date.now(),
    });
    await expect(list(db.caller)).resolves.toEqual([]);
    expect(await fixture.invoke(inbox.detail, db.caller, { callId: call._id })).not.toHaveProperty(
      "childSafetyRequested",
    );
    let status: string | undefined;
    for (let step = 0; step < 70 && status !== "completed"; step += 1) {
      status = await db.runMutation(() => purge.reconcilePurge(internal, deletionId));
    }
    expect(status).toBe("completed");
    expect(db.tables.callSessions).toHaveLength(0);
    await expect(send(safety)).resolves.toEqual({ ok: true });
    await returnToAdult(safety);
    await expect(list(db.recipient)).resolves.toEqual([]);
    await expect(list(db.caller)).resolves.toEqual([]);
  });
});
