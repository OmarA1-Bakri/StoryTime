import type { FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  baseCreate,
  calls,
  callCommand,
  lobby,
  lobbyCommand,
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
const now = ISSUED_AT + 2;
const { shutdownProfileCalls } = await vi.importActual<{
  shutdownProfileCalls: (ctx: TestContext, job: Row, now: number) => Promise<void>;
}>("../../../convex/lib/profileCallShutdown");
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

async function quarantine(jobPatch: Record<string, unknown> = {}) {
  vi.setSystemTime(now);
  const { db, internal } = fixture;
  await db.runMutation(async () => {
    await db.db.patch(PROFILE_ID, { status: "archived", updatedAt: now });
    const removalRequestId = await db.db.insert("dataRemovalRequests", {
      profileId: PROFILE_ID,
      scope: "profile",
      status: "requested",
      requestedAt: now,
      requestedByUserId: OWNER_ID,
    });
    const jobId = await db.db.insert("profileDeletionJobs", {
      schemaVersion: 1,
      environment: "test",
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      requestedByUserId: OWNER_ID,
      deviceId: fixture.tabletId,
      removalRequestId,
      requestId: request(601),
      createdAt: now,
      updatedAt: now,
      version: 1,
      status: "queued",
      attempt: 0,
      notBefore: now,
      ...jobPatch,
    });
    const job = await db.db.get(jobId);
    if (!job) throw new Error("Missing synthetic profile deletion job");
    await shutdownProfileCalls(internal, job, now);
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
  const binding = { ...view, roomSid: "RM_profile_chapter" };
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

describe("shutdown in the profile quarantine transaction", () => {
  it("quarantines a profile with no open calls", async () => {
    await quarantine();
    expect(await fixture.db.db.get(PROFILE_ID)).toMatchObject({ status: "archived" });
    expect(fixture.db.tables.callShutdownIntents ?? []).toEqual([]);
    expect(fixture.db.tables.chapterShutdownIntents ?? []).toEqual([]);
  });

  it("closes ringing delivery and preserves an open sibling call", async () => {
    const { db, invoke, internal, phoneId } = fixture;
    const created = await invoke(calls.create, db.caller, baseCreate);
    const notifying = await invoke(calls.beginNotification, internal, callCommand(created, 2));
    const [notification] = db.tables.callNotificationIntents;
    await invoke(calls.recordDelivery, internal, {
      ...callCommand(notifying, 3),
      intentId: notification._id,
      deviceIds: [phoneId],
    });
    const promptId = await db.db.insert("jobs", {
      kind: "CALL_NOTIFICATION",
      payload: { callId: created.callId, deviceId: phoneId },
      // The fixture resolves index fields by their literal names.
      "payload.callId": created.callId,
      status: "QUEUED",
      version: 1,
    });
    const sibling = { ...call(), _id: "sibling-call", profileId: SECOND_PROFILE_ID };
    db.tables.callSessions.push(structuredClone(sibling));

    await quarantine();

    expect(call()).toMatchObject({ status: "CANCELLED", open: false });
    expect(notification).toMatchObject({ status: "CLOSED", deliveredDeviceIds: [] });
    expect(db.tables.chapters[0]).toMatchObject({ status: "CANCELLED" });
    expect(await db.db.get(sibling._id)).toEqual(sibling);
    expect(await db.db.get(promptId)).toMatchObject({ status: "CANCELLED", version: 2 });
  });

  it("queues unrecorded lobby removal and clears the call lobby", async () => {
    await fixture.join(await fixture.claim());
    const oldLobby = call().adultLobby;
    await quarantine();
    expect(call()).toMatchObject({ status: "CANCELLED", open: false });
    expect(call()).not.toHaveProperty("adultLobby");
    expect(fixture.db.tables.callShutdownIntents[0]).toMatchObject({
      lobbyRoom: { roomSid: (oldLobby as { roomSid: string }).roomSid },
      stopRecording: false,
      profileDeletionJobId: fixture.db.tables.profileDeletionJobs[0]._id,
    });
  });

  it("pairs a committed handoff with exact lobby removal and rejects the stale closure receipt", async () => {
    await commitHandoff();
    const { db } = fixture;
    const [oldIntent] = db.tables.handoffClosureIntents;
    const oldLease = await mutate(closure.claim, { intentId: oldIntent._id });
    if (!oldLease) throw new Error("missing old closure lease");
    await quarantine();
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
      profileDeletionJobId: db.tables.profileDeletionJobs[0]._id,
      lobbyRoom: { roomName: oldIntent.roomName, roomSid: oldIntent.roomSid },
      stopRecording: false,
    });
    const newLease = await mutate(lobbyShutdown.claim, { intentId: intent._id });
    if (!newLease) throw new Error("missing profile lobby lease");
    await mutate(lobbyShutdown.settle, { ...newLease, roomAbsent: true });
    expect(intent.status).toBe("COMPLETED");
    expect(call().status).toBe("CANCELLED");
  });

  it("fences incomplete chapter preparation for a handoff with no capture", async () => {
    await provision({ complete: false });
    const { db } = fixture;
    const [intent] = db.tables.chapterProvisionIntents;
    await quarantine();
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
      operationId: "issue-profile-shutdown-credit",
      credits: 1,
      storageLimitBytes: 1_024,
    });
    if (!grant) throw new Error("missing synthetic credit grant");
    await expect(mutate(credits.reserveRecordedChapter, { callId: call()._id })).resolves.toBe(
      true,
    );
    await quarantine();
    const { db } = fixture;
    expect(db.tables.chapterCreditLedger.map((row) => row.kind)).toEqual(["RESERVE", "RELEASE"]);
    expect(db.tables.betaGrants[0]).toMatchObject({ remainingAdventureCredits: 1, reserved: 0 });
    expect(db.tables.chapterShutdownIntents[0]).toMatchObject({
      roomSid: binding.roomSid,
      recordingMayExist: false,
      authorityLoss: { reason: "profile_deletion" },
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
        remoteParticipantSid: "PA_profile_remote",
        childParticipantSid: "PA_profile_child",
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
      await quarantine();
      expect(call()).toMatchObject({ status: "ENDING", open: true, version: startCallVersion + 1 });
      expect(call()).not.toHaveProperty("reconnect");
      expect(chapter.status).toBe("FINALIZING");
      expect(await db.db.get(recordingId)).toMatchObject({
        phase: "stopping",
        stopRequestedAt: now,
        revocation: { status: "pending", dueAt: ISSUED_AT + 6_000 },
      });
      expect(await db.db.get(segmentId)).toMatchObject({ stopRequested: true, open: true });
      const [intent] = db.tables.chapterShutdownIntents;
      expect(intent).toMatchObject({
        roomSid: binding.roomSid,
        recordingMayExist: true,
        authorityLoss: {
          reason: "profile_deletion",
          profileDeletionJobId: db.tables.profileDeletionJobs[0]._id,
        },
      });
      const beforeRetry = db.snapshot();
      await db.runMutation(() =>
        shutdownProfileCalls(fixture.internal, db.tables.profileDeletionJobs[0], now),
      );
      expect(db.snapshot()).toEqual(beforeRetry);
      const lease = await mutate(roomShutdown.claim, { intentId: intent._id });
      if (!lease) throw new Error("missing profile chapter lease");
      await mutate(roomShutdown.settle, { ...lease, roomAbsent: true });
      expect(intent).toMatchObject({ status: "COMPLETED", roomAbsentConfirmedAt: now });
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

  it.each(["duplicate open call", "mismatched chapter", "mismatched job environment"])(
    "rolls back archive, removal and shutdown for %s",
    async (problem) => {
      const { db } = fixture;
      await fixture.join(await fixture.claim());
      if (problem === "duplicate open call") {
        db.tables.callSessions.push({ ...call(), _id: "duplicate-call" });
      }
      if (problem === "mismatched chapter") {
        await db.db.patch(db.tables.chapters[0]._id, { profileId: SECOND_PROFILE_ID });
      }
      const before = db.snapshot();
      await expect(
        quarantine(problem === "mismatched job environment" ? { environment: "development" } : {}),
      ).rejects.toThrow(/profile_deletion_/);
      expect(db.snapshot()).toEqual(before);
    },
  );

  it("rolls back lobby scheduling and cancellation when a reservation cannot be released", async () => {
    const { db } = fixture;
    await fixture.join(await fixture.claim());
    const chapter = db.tables.chapters[0];
    await db.db.insert("chapterCreditLedger", {
      chapterId: chapter._id,
      operationKey: "malformed-reservation-key",
      kind: "RESERVE",
    });
    const before = db.snapshot();

    await expect(quarantine()).rejects.toThrow("profile_deletion_call_credit_release_denied");

    expect(db.snapshot()).toEqual(before);
  });
});
