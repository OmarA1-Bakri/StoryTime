import type { FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_SESSION } from "./fixtures/callDb";
import {
  assignment,
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  baseCreate,
  calls,
  callCommand,
  lobby,
  lobbyCommand,
  pendingDeletion,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
  type CallResult,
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
type Handoff = CallResult & { handoff: { handoffId: string } };
type Effects = {
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease, unknown>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
};
const loss = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  assignmentId: GUARDIAN_ASSIGNMENT_ID,
  memberUserId: GUARDIAN_ID,
  actorUserId: OWNER_ID,
  now: ISSUED_AT + 2,
};
const { endCallsForMemberLoss } = await vi.importActual<{
  endCallsForMemberLoss: (ctx: TestContext, args: typeof loss) => Promise<void>;
}>("../../../convex/lib/memberCallShutdown");
const lobbyShutdown = await vi.importActual<Effects>("../../../convex/callShutdown");
const closure = await vi.importActual<Effects>("../../../convex/handoffClosure");
const roomShutdown = await vi.importActual<Effects>("../../../convex/chapterShutdown");
const recording = await vi.importActual<{
  accept: Handler<ReturnType<typeof lobbyCommand> & { noticeVersion: string; requestId: string }>;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>, Handoff>;
}>("../../../convex/recordingOps");
const media = await vi.importActual<{
  prepare: Handler<
    {
      callId: string;
      handoffId: string;
      expectedCallVersion: number;
      expectedAuthorityRevision: number;
    },
    {
      callId: string;
      chapterId: string;
      authorityRevision: number;
      environment: string;
      chapterRoomName: string;
      remoteParticipantId: string;
      childParticipantId: string;
      supervisorParticipantId: string;
    }
  >;
}>("../../../convex/chapterMedia");
const finalization = await vi.importActual<{
  reconcile: Handler<{ recordingId: string }, string>;
}>("../../../convex/chapterFinalization");
const chapterRecording = await vi.importActual<{
  settleActivationResult: Handler<{
    recordingId: string;
    attempt: number;
    requestId: string;
    outcome: { kind: "confirmed" };
  }>;
}>("../../../convex/chapterRecording");
const betaGrants = await vi.importActual<{
  issue: Handler<
    {
      familyId: string;
      ownerUserId: string;
      environment: "test";
      expiresAt: number;
      operationId: string;
      credits: number;
      storageLimitBytes: number;
    },
    { grantId: string } | null
  >;
}>("../../../convex/betaGrants");
const credits = await vi.importActual<{
  reserveRecordedChapter: Handler<{ callId: string }, boolean>;
}>("../../../convex/chapterCredits");

let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
const call = () => fixture.db.tables.callSessions[0];
const mutate = <Args, Result>(handler: Handler<Args, Result>, args: Args) =>
  fixture.invoke(handler, fixture.internal, args);

beforeEach(async () => {
  fixture = await setupRecordingTest();
  const scheduler = (
    fixture.internal as TestContext & {
      scheduler: {
        runAt: (
          at: number,
          ref: FunctionReference<"action" | "mutation">,
          args: unknown,
        ) => Promise<unknown>;
        runAfter?: (
          delay: number,
          ref: FunctionReference<"action" | "mutation">,
          args: unknown,
        ) => Promise<unknown>;
      };
    }
  ).scheduler;
  scheduler.runAfter = (delay, ref, args) => scheduler.runAt(Date.now() + delay, ref, args);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unexpected network request")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function removeAssignment(args = loss) {
  vi.setSystemTime(loss.now);
  await fixture.db.runMutation(async () => {
    await fixture.db.db.patch(GUARDIAN_MEMBERSHIP_ID, {
      role: "approved_adult",
      canInviteApprovedAdults: false,
    });
    await fixture.db.db.patch(loss.assignmentId, {
      status: "revoked",
      revokedAt: loss.now,
      updatedAt: loss.now,
      revokedByUserId: OWNER_ID,
    });
    await endCallsForMemberLoss(fixture.internal, args);
  });
}

async function commitHandoff() {
  const { db, invoke } = fixture;
  const connected = await fixture.join(await fixture.claim());
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(connected));
  const acceptance = { ...lobbyCommand(verified), noticeVersion: RECORDING_NOTICE_VERSION };
  await invoke(recording.accept, db.caller, { ...acceptance, requestId: request(201) });
  await invoke(recording.accept, nearby, { ...acceptance, requestId: request(202) });
  return invoke(recording.confirmHandoff, nearby, verificationArgs(verified, request(203)));
}

async function provision({ complete }: { complete: boolean }) {
  const handoff = await commitHandoff();
  const lease = await mutate(closure.claim, {
    intentId: fixture.db.tables.handoffClosureIntents[0]._id,
  });
  if (!lease) throw new Error("missing lobby closure lease");
  await mutate(closure.settle, { ...lease, roomAbsent: true });
  const [intent] = fixture.db.tables.chapterProvisionIntents;
  if (!complete) return;
  const view = await mutate(media.prepare, {
    callId: handoff.callId,
    handoffId: handoff.handoff.handoffId,
    expectedCallVersion: handoff.version,
    expectedAuthorityRevision: handoff.authorityRevision,
  });
  const binding = { ...view, roomSid: "RM_member_chapter" };
  await fixture.db.db.patch(intent._id, {
    status: "COMPLETED",
    operation: "verify",
    chapterRoomName: view.chapterRoomName,
    remoteParticipantId: view.remoteParticipantId,
    childParticipantId: view.childParticipantId,
    supervisorParticipantId: view.supervisorParticipantId,
    roomSid: binding.roomSid,
    completedAt: Date.now(),
    attempt: 1,
  });
  return binding;
}

describe("shutdown on scoped approved-adult assignment loss", () => {
  it("cancels a ringing call, clears delivery and keeps sibling and unrelated calls", async () => {
    const { db, invoke, internal, phoneId } = fixture;
    const created = await invoke(calls.create, db.caller, baseCreate);
    const notifying = await invoke(calls.beginNotification, internal, callCommand(created, 2));
    const [notification] = db.tables.callNotificationIntents;
    await invoke(calls.recordDelivery, internal, {
      ...callCommand(notifying, 3),
      intentId: notification._id,
      deviceIds: [phoneId],
    });
    const before = { ...call() };
    const sibling = { ...before, _id: "sibling-call", profileId: SECOND_PROFILE_ID };
    const unrelated = { ...before, _id: "unrelated-call", recipientAdultId: "different-adult" };
    db.tables.callSessions.push(sibling, unrelated);
    db.tables.familyProfileAssignments.push(
      assignment({
        id: "sibling-assignment",
        profileId: SECOND_PROFILE_ID,
        memberId: GUARDIAN_MEMBERSHIP_ID,
      }),
    );
    const memberVersion = (await db.db.get(GUARDIAN_MEMBERSHIP_ID))?.updatedAt;
    await removeAssignment();
    expect(call()).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: Number(before.version) + 1,
      authorityRevision: Number(before.authorityRevision) + 1,
    });
    expect(notification).toMatchObject({ status: "CLOSED", deliveredDeviceIds: [] });
    expect(db.tables.chapters[0]).toMatchObject({ status: "CANCELLED" });
    expect(db.tables.callSessions.slice(1)).toEqual([sibling, unrelated]);
    expect(await db.db.get("sibling-assignment")).toMatchObject({ status: "active" });
    expect(await db.db.get(GUARDIAN_MEMBERSHIP_ID)).toMatchObject({ updatedAt: memberVersion });
  });

  it("pairs a committed handoff with exact lobby removal and rejects the stale closure receipt", async () => {
    await commitHandoff();
    const { db } = fixture;
    const [oldIntent] = db.tables.handoffClosureIntents;
    const oldLease = await mutate(closure.claim, { intentId: oldIntent._id });
    if (!oldLease) throw new Error("missing old closure lease");
    await removeAssignment();
    expect(call()).toMatchObject({ status: "CANCELLED", open: false });
    expect(call()).not.toHaveProperty("adultLobby");
    expect(db.tables.recordingAcceptances.map((row) => row.status)).toEqual([
      "INVALIDATED",
      "INVALIDATED",
    ]);
    await mutate(closure.settle, { ...oldLease, roomAbsent: true });
    expect(db.tables.chapterProvisionIntents ?? []).toEqual([]);
    const [intent] = db.tables.callShutdownIntents;
    expect(intent).toMatchObject({
      memberLoss: { assignmentId: loss.assignmentId, revokedAt: loss.now },
      lobbyRoom: { roomName: oldIntent.roomName, roomSid: oldIntent.roomSid },
      stopRecording: false,
    });
    const newLease = await mutate(lobbyShutdown.claim, { intentId: intent._id });
    if (!newLease) throw new Error("missing membership lobby lease");
    await mutate(lobbyShutdown.settle, { ...newLease, roomAbsent: true });
    expect(intent.status).toBe("COMPLETED");
    expect(call().status).toBe("CANCELLED");
  });

  it("fences incomplete chapter preparation for a handoff with no capture", async () => {
    await provision({ complete: false });
    const { db } = fixture;
    const [intent] = db.tables.chapterProvisionIntents;
    await removeAssignment();
    expect(intent).toMatchObject({ status: "DEAD_LETTER", fenceReason: "authority_lost" });
    expect(call().status).toBe("CANCELLED");
    expect(db.tables.chapterShutdownIntents ?? []).toEqual([]);
  });

  it("releases an unused reservation and tears down an already provisioned room", async () => {
    const binding = await provision({ complete: true });
    if (!binding) throw new Error("missing verified room");
    const grant = await mutate(betaGrants.issue, {
      familyId: FAMILY_ID,
      ownerUserId: OWNER_ID,
      environment: "test",
      expiresAt: ISSUED_AT + 1_000,
      operationId: "issue-member-shutdown-credit",
      credits: 1,
      storageLimitBytes: 1_024,
    });
    if (!grant) throw new Error("missing synthetic credit grant");
    await expect(mutate(credits.reserveRecordedChapter, { callId: call()._id })).resolves.toBe(
      true,
    );
    await removeAssignment();
    const { db } = fixture;
    expect(db.tables.chapterCreditLedger.map((row) => row.kind)).toEqual(["RESERVE", "RELEASE"]);
    expect(db.tables.betaGrants[0]).toMatchObject({ remainingAdventureCredits: 1, reserved: 0 });
    expect(db.tables.chapterShutdownIntents[0]).toMatchObject({
      roomSid: binding.roomSid,
      recordingMayExist: false,
      authorityLoss: { reason: "membership" },
    });
  });

  it.each(["ACTIVE", "RECONNECTING"])(
    "stops a recorded %s call and waits for independent stop evidence",
    async (status) => {
      const binding = await provision({ complete: true });
      if (!binding) throw new Error("missing verified room");
      const { db } = fixture;
      const chapter = db.tables.chapters[0];
      const startCallVersion = Number(call().version) + 1;
      const startAuthorityRevision = Number(call().authorityRevision);
      await db.db.patch(call()._id, {
        status,
        version: startCallVersion,
        reconnect: { deadlineAt: ISSUED_AT + 10_000 },
      });
      await db.db.patch(chapter._id, { status: "STORY_ACTIVE" });
      const recordingId = await db.db.insert("chapterRecordings", {
        schemaVersion: 1,
        callId: call()._id,
        chapterId: chapter._id,
        binding,
        phase: "recording",
        startedAt: ISSUED_AT,
        startCallVersion,
        startAuthorityRevision,
        boundaryVersion: 1,
        version: 1,
        remoteParticipantSid: "PA_member_remote",
        childParticipantSid: "PA_member_child",
        activation: {
          requestId: request(204),
          status: "running",
          attempt: 1,
          leaseUntil: ISSUED_AT + 5_000,
          dueAt: ISSUED_AT,
        },
      });
      const segmentId = await db.db.insert("chapterSegments", {
        recordingId,
        chapter: binding,
        role: "remote",
        source: "camera",
        open: true,
        startDispatched: true,
        stopRequested: false,
      });
      await removeAssignment();
      expect(call()).toMatchObject({ status: "ENDING", open: true, version: startCallVersion + 1 });
      expect(call()).not.toHaveProperty("reconnect");
      expect(chapter.status).toBe("FINALIZING");
      expect(await db.db.get(recordingId)).toMatchObject({
        phase: "stopping",
        stopRequestedAt: loss.now,
        revocation: { status: "pending", dueAt: ISSUED_AT + 6_000 },
      });
      expect(await db.db.get(segmentId)).toMatchObject({ stopRequested: true, open: true });
      const [intent] = db.tables.chapterShutdownIntents;
      expect(intent).toMatchObject({
        roomSid: binding.roomSid,
        recordingMayExist: true,
        authorityLoss: { reason: "membership", memberLoss: { assignmentId: loss.assignmentId } },
      });
      const beforeRetry = db.snapshot();
      await removeAssignment();
      expect(db.snapshot()).toEqual(beforeRetry);
      const lease = await mutate(roomShutdown.claim, { intentId: intent._id });
      if (!lease) throw new Error("missing membership chapter lease");
      await mutate(roomShutdown.settle, { ...lease, roomAbsent: true });
      expect(intent).toMatchObject({ status: "COMPLETED", roomAbsentConfirmedAt: loss.now });
      expect(call().status).toBe("ENDING");
      expect(await db.db.get(recordingId)).toMatchObject({ phase: "stopping" });
      await mutate(chapterRecording.settleActivationResult, {
        recordingId,
        requestId: request(204),
        attempt: 1,
        outcome: { kind: "confirmed" },
      });
      expect(await db.db.get(recordingId)).toMatchObject({
        phase: "stopping",
        activation: { status: "confirmed" },
        revocation: { status: "pending", dueAt: ISSUED_AT + 6_000 },
      });
      expect(await db.db.get(segmentId)).toMatchObject({ stopRequested: true, open: true });

      // Inject independently confirmed stop and permission evidence after room settlement.
      const stoppedAt = ISSUED_AT + 6_000;
      vi.setSystemTime(stoppedAt);
      await db.db.patch(segmentId, { open: false });
      await db.db.patch(recordingId, {
        phase: "stopped",
        stoppedAt,
        revocation: { status: "confirmed", confirmedAt: stoppedAt, requestId: request(205) },
      });
      await expect(mutate(finalization.reconcile, { recordingId })).resolves.toBe("ended");
      expect(call()).toMatchObject({ status: "ENDED", open: false });
    },
  );

  it("keeps a pending deletion in control of chapter state", async () => {
    await fixture.join(await fixture.claim());
    const { db } = fixture;
    db.tables.dataRemovalRequests.push(pendingDeletion());
    await removeAssignment();
    expect(call().status).toBe("CANCELLED");
    expect(db.tables.chapters[0].status).toBe("DRAFT");
    expect(db.tables.callShutdownIntents).toHaveLength(1);
  });

  it.each([
    ["wrong profile", { profileId: SECOND_PROFILE_ID }],
    ["wrong adult", { memberUserId: OWNER_ID }],
    ["stale revocation", { now: ISSUED_AT + 1 }],
  ])("rolls back assignment removal for %s", async (_name, change) => {
    await fixture.claim();
    const before = fixture.db.snapshot();
    await expect(removeAssignment({ ...loss, ...change })).rejects.toThrow(
      "member_loss_assignment_binding_invalid",
    );
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it("rolls back previous call changes when a subsequent room binding is unsafe", async () => {
    await fixture.join(await fixture.claim());
    fixture.db.tables.callSessions.push({
      ...call(),
      _id: "corrupt-call",
      chapterId: "foreign-chapter",
    });
    const before = fixture.db.snapshot();
    await expect(removeAssignment()).rejects.toThrow("member_loss_call_binding_invalid");
    expect(fixture.db.snapshot()).toEqual(before);
  });
});
