import { afterEach, describe, expect, it, vi } from "vitest";
import { PHONE_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  lobby,
  presenceEvent,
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

type Handler<Args, Output = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Output>;
};
type Lease = { intentId: string; attempt: number };
type Versions = { version: number; authorityRevision: number };
type Room = { binding: { roomSid: string }; call: Row };

const shutdown = await vi.importActual<{
  resolveChapterRoomShutdownBinding: (ctx: TestContext, call: Row) => Promise<Room | null>;
  enqueueResolvedChapterShutdown: (
    ctx: TestContext,
    room: Room,
    reason: string,
    evidence: Record<string, string>,
    callVersion: number,
    authorityRevision: number,
    now: number,
  ) => Promise<string>;
  claimShutdown: (ctx: TestContext, args: Pick<Lease, "intentId">) => Promise<Lease | null>;
  heartbeatShutdown: (ctx: TestContext, lease: Lease) => Promise<unknown>;
  settleShutdown: (ctx: TestContext, result: Lease & { roomAbsent: true }) => Promise<void>;
  readCompletedChapterShutdown: (ctx: TestContext, callId: string) => Promise<unknown>;
}>("../../../convex/lib/chapterShutdown");
const closure = await vi.importActual<{
  claim: Handler<Pick<Lease, "intentId">, Lease | null>;
  settle: Handler<Lease & { roomAbsent: true }>;
}>("../../../convex/handoffClosure");
type ExpectedCall = { expectedCallVersion: number; expectedAuthorityRevision: number };
const media = await vi.importActual<{
  prepare: Handler<
    ExpectedCall & { callId: string; handoffId: string },
    {
      chapterRoomName: string;
      remoteParticipantId: string;
      childParticipantId: string;
      supervisorParticipantId: string;
    }
  >;
}>("../../../convex/chapterMedia");
const recording = await vi.importActual<{
  accept: Handler<ExpectedCall & { callId: string; noticeVersion: string; requestId: string }>;
  confirmHandoff: Handler<
    ReturnType<typeof verificationArgs>,
    Versions & { handoff: { handoffId: string } }
  >;
}>("../../../convex/recordingOps");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function prepareShutdown(capture = false) {
  const { db, internal, invoke, claim, begin } = await setupRecordingTest();
  const lobbyRoom = await begin(await claim());
  await invoke(lobby.recordPresence, internal, presenceEvent(lobbyRoom, "remote"));
  const joined = await invoke(lobby.recordPresence, internal, presenceEvent(lobbyRoom, "nearby"));
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const notice = {
    callId: verified.callId,
    expectedCallVersion: verified.version,
    expectedAuthorityRevision: verified.authorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await invoke(recording.accept, db.caller, { ...notice, requestId: request(201) });
  await invoke(recording.accept, nearby, { ...notice, requestId: request(202) });
  const committed = await invoke(
    recording.confirmHandoff,
    nearby,
    verificationArgs(verified, request(203)),
  );
  const closureLease = await invoke(closure.claim, internal, {
    intentId: db.tables.handoffClosureIntents[0]._id,
  });
  if (!closureLease) throw new Error("Missing synthetic lobby closure lease");
  await invoke(closure.settle, internal, { ...closureLease, roomAbsent: true });
  const provision = db.tables.chapterProvisionIntents[0];
  const prepared = await invoke(media.prepare, internal, {
    callId: verified.callId,
    handoffId: committed.handoff.handoffId,
    expectedCallVersion: committed.version,
    expectedAuthorityRevision: committed.authorityRevision,
  });
  const roomSid = "RM_synthetic_profile_shutdown";
  await db.db.patch(provision._id, {
    chapterRoomName: prepared.chapterRoomName,
    remoteParticipantId: prepared.remoteParticipantId,
    childParticipantId: prepared.childParticipantId,
    supervisorParticipantId: prepared.supervisorParticipantId,
    status: "COMPLETED",
    operation: "verify",
    roomSid,
    completedAt: ISSUED_AT,
  });
  const call = db.tables.callSessions[0];
  if (capture) {
    await db.db.patch(call._id, { status: "ACTIVE" });
    await db.db.patch(db.tables.chapters[0]._id, { status: "STORY_ACTIVE" });
  }
  const room = await shutdown.resolveChapterRoomShutdownBinding(internal, structuredClone(call));
  if (!room) throw new Error("Missing synthetic provision binding");

  const version = committed.version + 1;
  const authorityRevision = committed.authorityRevision + 1;
  await db.db.patch(call._id, {
    version,
    authorityRevision,
    status: capture ? "ENDING" : "CANCELLED",
    open: capture,
    adultLobby: undefined,
  });
  await db.db.patch(PROFILE_ID, { status: "archived", updatedAt: ISSUED_AT });
  const deviceId = await db.db.insert("trustedDevices", {
    adultUserId: OTHER_ID,
    environment: "test",
    status: "active",
  });
  const removalRequestId = await db.db.insert("dataRemovalRequests", {
    requestedByUserId: OTHER_ID,
    profileId: PROFILE_ID,
    requestedAt: ISSUED_AT,
    scope: "profile",
    status: "requested",
  });
  const profileDeletionJobId = await db.db.insert("profileDeletionJobs", {
    schemaVersion: 1,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    requestedByUserId: OTHER_ID,
    deviceId,
    requestId: request(204),
    removalRequestId,
    createdAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
    version: 1,
    status: "queued",
    attempt: 0,
    notBefore: ISSUED_AT,
  });
  const enqueue = (
    reason = "profile_deletion",
    evidence: Record<string, string> = { profileDeletionJobId },
    versions: Versions = { version, authorityRevision },
    resolved = room,
  ) =>
    db.runMutation(() =>
      shutdown.enqueueResolvedChapterShutdown(
        internal,
        resolved,
        reason,
        evidence,
        versions.version,
        versions.authorityRevision,
        ISSUED_AT,
      ),
    );

  return {
    db,
    internal,
    call,
    room,
    roomSid,
    profileDeletionJobId,
    removalRequestId,
    version,
    authorityRevision,
    enqueue,
  };
}

describe("chapter room shutdown bound to profile deletion", () => {
  it.each(["cancel", "fail", "stop", "consent", "device", "membership", "recovery"])(
    "rejects a profile job as evidence for %s",
    async (reason) => {
      const { db, enqueue } = await prepareShutdown();
      await expect(enqueue(reason)).rejects.toThrow();
      expect(db.tables.chapterShutdownIntents ?? []).toHaveLength(0);
    },
  );

  it("rejects a sibling job, missing job, fabricated room, mixed evidence, and stale versions", async () => {
    const { db, enqueue, room, profileDeletionJobId, version, authorityRevision } =
      await prepareShutdown();
    await expect(enqueue("profile_deletion", {})).rejects.toThrow();
    await expect(
      enqueue("profile_deletion", { profileDeletionJobId, adultId: OTHER_ID }),
    ).rejects.toThrow();
    await expect(
      enqueue(undefined, undefined, { version: version - 1, authorityRevision }),
    ).rejects.toThrow();
    await expect(
      enqueue(undefined, undefined, { version, authorityRevision: authorityRevision - 1 }),
    ).rejects.toThrow();
    await expect(
      enqueue(undefined, undefined, undefined, {
        ...room,
        binding: { ...room.binding, roomSid: "RM_other" },
      }),
    ).rejects.toThrow();
    await db.db.patch(profileDeletionJobId, { profileId: SECOND_PROFILE_ID });
    await expect(enqueue()).rejects.toThrow();
    expect(db.tables.chapterShutdownIntents ?? []).toHaveLength(0);
  });

  it.each([false, true])("reconciles the original room once with capture=%s", async (capture) => {
    const {
      db,
      internal,
      call,
      enqueue,
      profileDeletionJobId,
      roomSid,
      version,
      authorityRevision,
    } = await prepareShutdown(capture);
    const [intentId, duplicate] = await Promise.all([enqueue(), enqueue()]);
    expect(duplicate).toBe(intentId);
    expect(db.tables.chapterShutdownIntents).toHaveLength(1);
    const intent = db.tables.chapterShutdownIntents[0];
    expect(intent.authorityLoss).toEqual({
      reason: "profile_deletion",
      callVersion: version,
      authorityRevision,
      profileDeletionJobId,
    });
    expect(intent).toMatchObject({ roomSid, recordingMayExist: capture });
    const lease = await shutdown.claimShutdown(internal, { intentId });
    if (!lease) throw new Error("Missing profile deletion shutdown lease");
    await expect(shutdown.heartbeatShutdown(internal, lease)).resolves.toMatchObject({
      binding: { roomSid },
    });
    await shutdown.settleShutdown(internal, { ...lease, roomAbsent: true });
    await shutdown.settleShutdown(internal, { ...lease, roomAbsent: true });
    if (capture)
      await db.db.patch(call._id, { status: "ENDED", open: false, version: version + 1 });
    await expect(enqueue()).resolves.toBe(intentId);
    await expect(shutdown.readCompletedChapterShutdown(internal, call._id)).resolves.toMatchObject({
      _id: intentId,
      roomAbsentConfirmedAt: ISSUED_AT,
      recordingMayExist: capture,
    });
    expect(
      db.tables.auditLogs.filter((row) => row.action === "chapter.room.shutdown_confirmed"),
    ).toHaveLength(1);
  });

  it.each<[string, { authorityLoss?: Record<string, unknown>; roomSid?: string }]>([
    ["mixed evidence", { authorityLoss: { actorAdultId: OTHER_ID } }],
    ["stale call fence", { authorityLoss: { callVersion: ISSUED_AT } }],
    ["stale authority fence", { authorityLoss: { authorityRevision: 1 } }],
    ["substituted room", { roomSid: "RM_other" }],
  ])("refuses to claim an intent with %s", async (_label, patch) => {
    const { db, internal, enqueue } = await prepareShutdown();
    const intentId = await enqueue();
    const { authorityLoss, ...fields } = patch;
    await db.db.patch(intentId, {
      ...fields,
      ...(authorityLoss === undefined
        ? {}
        : {
            authorityLoss: {
              ...(db.tables.chapterShutdownIntents[0].authorityLoss as Record<string, unknown>),
              ...authorityLoss,
            },
          }),
    });
    await expect(shutdown.claimShutdown(internal, { intentId })).resolves.toBeNull();
    expect(db.tables.chapterShutdownIntents[0]).toMatchObject({
      status: "DEAD_LETTER",
      terminalReason: "binding_invalid",
    });
  });

  it("revalidates removal evidence before accepting an absence receipt", async () => {
    const { db, internal, enqueue, removalRequestId } = await prepareShutdown(true);
    const intentId = await enqueue();
    const lease = await shutdown.claimShutdown(internal, { intentId });
    if (!lease) throw new Error("Missing profile deletion shutdown lease");
    await db.db.patch(removalRequestId, { profileId: SECOND_PROFILE_ID });
    await shutdown.settleShutdown(internal, { ...lease, roomAbsent: true });
    expect(db.tables.chapterShutdownIntents[0]).toMatchObject({
      status: "DEAD_LETTER",
      terminalReason: "binding_invalid",
    });
    expect(db.tables.chapterShutdownIntents[0]).not.toHaveProperty("roomAbsentConfirmedAt");
  });
});
