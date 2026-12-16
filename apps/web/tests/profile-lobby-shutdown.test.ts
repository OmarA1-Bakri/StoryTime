import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  lobby,
  lobbyCommand,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
  type CallResult,
} from "./fixtures/recordingDb";
import { PHONE_SESSION } from "./fixtures/callDb";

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

type Lease = { intentId: string; attempt: number };
type Participant = { adultId: string; deviceId: string; identity: string };
type Lobby = {
  roomName: string;
  roomSid: string;
  authorityRevision: number;
  remote: Participant;
  nearby: Participant;
};
type Handler<Args> = { _handler: (ctx: TestContext, args: Args) => Promise<unknown> };
const recording = await vi.importActual<{
  accept: Handler<ReturnType<typeof lobbyCommand> & { noticeVersion: string; requestId: string }>;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>>;
}>("../../../convex/recordingOps");
const { scheduleProfileLobbyShutdown, claimShutdown, heartbeatShutdown, settleShutdown } =
  await vi.importActual<{
    scheduleProfileLobbyShutdown: (
      ctx: TestContext,
      call: Row,
      jobId: string,
      now: number,
    ) => Promise<unknown>;
    claimShutdown: (ctx: TestContext, args: { intentId: string }) => Promise<Lease | null>;
    heartbeatShutdown: (ctx: TestContext, lease: Lease) => Promise<unknown>;
    settleShutdown: (ctx: TestContext, result: Lease & { roomAbsent: boolean }) => Promise<void>;
  }>("../../../convex/lib/callShutdown");

const now = ISSUED_AT + 100;
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
let original: Row;
let room: Lobby;
let connected: CallResult;

beforeEach(async () => {
  fixture = await setupRecordingTest();
  connected = await fixture.join(await fixture.claim());
  original = structuredClone(fixture.db.tables.callSessions[0]);
  room = original.adultLobby as Lobby;
  vi.setSystemTime(now);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unexpected network request")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function saveRemoval(actorId: string, jobChanges: Record<string, unknown> = {}) {
  const { db } = fixture.db;
  const deviceId = await db.insert("trustedDevices", {
    ...(await db.get(fixture.callerDeviceId)),
    adultUserId: actorId,
  });
  const removalRequestId = await db.insert("dataRemovalRequests", {
    requestedByUserId: actorId,
    profileId: PROFILE_ID,
    status: "requested",
    scope: "profile",
    requestedAt: now,
  });
  await db.patch(PROFILE_ID, { status: "archived", updatedAt: now });
  return db.insert("profileDeletionJobs", {
    schemaVersion: 1,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    requestedByUserId: actorId,
    deviceId,
    requestId: request(401),
    removalRequestId,
    createdAt: now,
    updatedAt: now,
    version: 1,
    status: "queued",
    attempt: 0,
    notBefore: now,
    ...jobChanges,
  });
}

async function transition(jobId: string, { duplicate = false, ending = false } = {}) {
  const { db, internal } = fixture;
  await scheduleProfileLobbyShutdown(internal, original, jobId, now);
  if (duplicate) await scheduleProfileLobbyShutdown(internal, original, jobId, now);
  await db.db.patch(original._id, {
    status: ending ? "ENDING" : "CANCELLED",
    open: ending,
    version: Number(original.version) + 1,
    authorityRevision: Number(original.authorityRevision) + 1,
    adultLobby: undefined,
    updatedAt: now,
  });
}

function intent() {
  const [row] = fixture.db.tables.callShutdownIntents ?? [];
  if (!row) throw new Error("missing profile lobby shutdown intent");
  return row;
}

async function savedTransition(ending = false) {
  await fixture.db.runMutation(async () => {
    await transition(await saveRemoval(OWNER_ID), { duplicate: true, ending });
  });
  return { intentId: intent()._id };
}

async function claimLease() {
  const lease = await claimShutdown(fixture.internal, { intentId: intent()._id });
  if (!lease) throw new Error("missing profile lobby shutdown lease");
  return lease;
}

describe("lobby closure on saved profile removal", () => {
  it.each([
    ["sibling profile job", { profileId: SECOND_PROFILE_ID }],
    ["foreign family job", { familyId: "foreign-family" }],
    ["stale job timestamp", { createdAt: now - 1 }],
  ])("rolls back the saved request and quarantine for a %s", async (_name, change) => {
    const before = fixture.db.snapshot();
    await expect(
      fixture.db.runMutation(async () => transition(await saveRemoval(OWNER_ID, change))),
    ).rejects.toThrow("profile_deletion_lobby_binding_invalid");
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it.each([
    ["changed authority revision", "call", { authorityRevision: 73 }],
    ["wrong room name", "intent", { lobbyRoom: { roomName: "ordinary-room", roomSid: "RM_x" } }],
    ["mixed consent evidence", "intent", { consentAuthorityLossId: "other-loss" }],
    ["mixed membership evidence", "intent", { memberLoss: {} }],
    ["mixed exit evidence", "intent", { terminalExit: {} }],
    ["inferred recording stop", "intent", { stopRecording: true }],
  ])("denies claim for %s", async (_name, target, change) => {
    const args = await savedTransition();
    await fixture.db.db.patch(target === "call" ? original._id : args.intentId, change);
    await expect(claimShutdown(fixture.internal, args)).resolves.toBeNull();
    expect(intent().status).toBe("DEAD_LETTER");
  });

  it("denies an ambiguous duplicate intent", async () => {
    const args = await savedTransition();
    fixture.db.tables.callShutdownIntents.push({ ...intent(), _id: "duplicate-intent" });
    await expect(claimShutdown(fixture.internal, args)).resolves.toBeNull();
    expect(intent().status).toBe("DEAD_LETTER");
  });

  it("rolls back an already queued room when a second lobby binding is malformed", async () => {
    const other = { ...original, _id: "second-call" };
    fixture.db.tables.callSessions.push(other);
    const before = fixture.db.snapshot();
    await expect(
      fixture.db.runMutation(async () => {
        const jobId = await saveRemoval(OWNER_ID);
        await transition(jobId);
        await scheduleProfileLobbyShutdown(fixture.internal, other, jobId, now);
      }),
    ).rejects.toThrow("profile_deletion_lobby_binding_invalid");
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it.each(["heartbeat", "settlement"])("revalidates removal evidence at %s", async (step) => {
    await savedTransition();
    const lease = await claimLease();
    const [removal] = fixture.db.tables.dataRemovalRequests;
    await fixture.db.db.patch(removal._id, { scope: "account" });
    if (step === "heartbeat") {
      await expect(heartbeatShutdown(fixture.internal, lease)).resolves.toBeNull();
    } else {
      await settleShutdown(fixture.internal, { ...lease, roomAbsent: true });
    }
    expect(intent().status).toBe("DEAD_LETTER");
  });

  it.each([
    ["owner", OWNER_ID, GUARDIAN_ID],
    ["guardian", GUARDIAN_ID, OWNER_ID],
  ])(
    "closes the original room for a saved nonparticipant %s request",
    async (_role, actor, other) => {
      // The lobby binds participants independently of who had rights to request profile removal.
      const savedLobby = original.adultLobby as Lobby;
      const role = actor === OWNER_ID ? "remote" : "nearby";
      const adultId = role === "remote" ? "other-remote" : "other-nearby";
      const participant = savedLobby[role];
      savedLobby[role] = {
        ...participant,
        adultId,
        identity: `${role}-${adultId}-${participant.deviceId}`,
      };
      const participantField = role === "remote" ? "callerAdultId" : "recipientAdultId";
      original[participantField] = adultId;
      expect([original.callerAdultId, original.recipientAdultId]).toContain(other);
      await fixture.db.db.patch(original._id, {
        [participantField]: adultId,
        adultLobby: savedLobby,
      });
      const ordinary = { ...original, _id: "ordinary-call", profileId: SECOND_PROFILE_ID };
      fixture.db.tables.callSessions.push(ordinary);
      await fixture.db.runMutation(async () => {
        await transition(await saveRemoval(actor), { duplicate: true });
      });
      expect(fixture.db.tables.callShutdownIntents).toHaveLength(1);
      expect(intent()).toMatchObject({ stopRecording: false, status: "PENDING", createdAt: now });
      const lease = await claimLease();
      await expect(heartbeatShutdown(fixture.internal, lease)).resolves.toEqual({
        lobby: {
          intentId: lease.intentId,
          callId: original._id,
          environment: "test",
          authorityRevision: room.authorityRevision + 1,
          roomName: room.roomName,
          roomSid: room.roomSid,
        },
      });
      await settleShutdown(fixture.internal, { ...lease, roomAbsent: false });
      expect(intent()).toMatchObject({ status: "PENDING", notBefore: now + 1_000 });
      vi.setSystemTime(now + 1_000);
      const retry = await claimLease();
      expect(retry.attempt).toBe(2);
      await settleShutdown(fixture.internal, { ...lease, roomAbsent: true });
      expect(intent().status).toBe("RUNNING");
      await settleShutdown(fixture.internal, { ...retry, roomAbsent: true });
      expect(intent().status).toBe("COMPLETED");
      expect(await fixture.db.db.get(original._id)).toMatchObject({
        status: "CANCELLED",
        open: false,
      });
      expect(await fixture.db.db.get(ordinary._id)).toEqual(ordinary);
    },
  );

  it("retains the original room revision through a committed handoff", async () => {
    const { db, invoke } = fixture;
    const nearby = db.asAdult(GUARDIAN_ID, {
      issuer: "https://synthetic.example",
      sid: PHONE_SESSION,
      storytime_reauthenticated_at: now,
    });
    const verified = await invoke(lobby.verify, nearby, verificationArgs(connected));
    const acceptance = { ...lobbyCommand(verified), noticeVersion: RECORDING_NOTICE_VERSION };
    await invoke(recording.accept, db.caller, { ...acceptance, requestId: request(402) });
    await invoke(recording.accept, nearby, { ...acceptance, requestId: request(403) });
    await invoke(recording.confirmHandoff, nearby, verificationArgs(verified, request(404)));
    original = structuredClone(db.tables.callSessions[0]);
    expect(original).toMatchObject({
      status: "HANDOFF_CONFIRMED",
      authorityRevision: room.authorityRevision + 1,
    });
    await savedTransition();
    const lease = await claimLease();
    await expect(heartbeatShutdown(fixture.internal, lease)).resolves.toMatchObject({
      lobby: {
        authorityRevision: room.authorityRevision + 2,
        roomName: room.roomName,
        roomSid: room.roomSid,
      },
    });
  });

  it("settles the lobby while an ending call still awaits its own closure evidence", async () => {
    await savedTransition(true);
    const lease = await claimLease();
    const ending = structuredClone(await fixture.db.db.get(original._id));
    await settleShutdown(fixture.internal, { ...lease, roomAbsent: true });
    expect(intent().status).toBe("COMPLETED");
    expect(await fixture.db.db.get(original._id)).toEqual(ending);
  });
});
