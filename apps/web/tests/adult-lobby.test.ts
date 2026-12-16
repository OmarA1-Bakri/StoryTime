import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GRANT_ID, TABLET_SESSION } from "./fixtures/callDb";
import {
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  callCommand,
  calls,
  lobby,
  lobbyCommand,
  presenceEvent,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
  type LobbyResult,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
type Room = Awaited<ReturnType<Fixture["begin"]>>;
type RecordingHandler<Args> = { _handler: (ctx: TestContext, args: Args) => Promise<unknown> };
type RecordingCommand = ReturnType<typeof verificationArgs>;
const recording = await vi.importActual<{
  accept: RecordingHandler<Omit<RecordingCommand, "callerConfirmed"> & { noticeVersion: string }>;
  confirmHandoff: RecordingHandler<RecordingCommand>;
}>("../../../convex/recordingOps");

let fixture: Fixture;
const error = (code: string) => ({ data: { code } });

beforeEach(async () => {
  fixture = await setupRecordingTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function supervisor(reauthenticatedAt = ISSUED_AT) {
  return fixture.db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: "sess_Phone",
    storytime_reauthenticated_at: reauthenticatedAt,
  });
}

function record(event: ReturnType<typeof presenceEvent>) {
  return fixture.invoke(lobby.recordPresence, fixture.internal, event);
}

function verify(call: LobbyResult, auth = supervisor()) {
  return fixture.invoke(lobby.verify, auth, verificationArgs(call));
}

async function connect(room: Room) {
  await record(presenceEvent(room, "remote"));
  return record(presenceEvent(room, "nearby"));
}

async function denyPrematureRecording(call: LobbyResult) {
  const { db, invoke } = fixture;
  const command = { ...lobbyCommand(call), requestId: request(120) };
  const snapshot = db.snapshot();
  await expect(
    invoke(recording.confirmHandoff, supervisor(), { ...command, callerConfirmed: true }),
  ).rejects.toMatchObject(error("recording_closed"));
  if (call.status !== "ADULT_LOBBY") {
    await expect(
      invoke(recording.accept, db.caller, { ...command, noticeVersion: RECORDING_NOTICE_VERSION }),
    ).rejects.toMatchObject(error("recording_closed"));
  }
  expect(db.snapshot()).toEqual(snapshot);
}

describe("persisted adult lobby handlers", () => {
  it("keeps room and presence evidence internal-only", () => {
    expect(lobby.begin.isInternal).toBe(true);
    expect(lobby.recordPresence.isInternal).toBe(true);
    expect(lobby.verify.isPublic).toBe(true);
  });

  it.each(["remote", "nearby"] as const)("requires both joins with %s first", async (first) => {
    const { claim, begin, db } = fixture;
    const accepted = await claim();
    await denyPrematureRecording(accepted);
    await expect(verify(accepted)).rejects.toMatchObject(error("call_lobby_incomplete"));
    const room = await begin(accepted);
    expect(room).toMatchObject({ status: "JOINING", version: accepted.version + 1 });
    expect(await begin(accepted)).toEqual(room);
    await denyPrematureRecording(room);
    const partial = await record(presenceEvent(room, first));
    expect(partial).toMatchObject({ status: "JOINING", version: room.version + 1 });
    await expect(verify(partial)).rejects.toMatchObject(error("call_lobby_incomplete"));
    await denyPrematureRecording(partial);

    const connected = await record(presenceEvent(room, first === "remote" ? "nearby" : "remote"));
    expect(connected).toMatchObject({ status: "ADULT_LOBBY", version: partial.version + 1 });
    await denyPrematureRecording(connected);
    const verified = await verify(connected);
    expect(verified).toMatchObject({ status: "ADULT_VERIFIED", version: connected.version + 1 });
    expect(await verify(connected)).toEqual(verified);
    expect(db.tables.callSessions[0]).toMatchObject({ status: "ADULT_VERIFIED" });
    expect(db.tables.auditLogs.filter((row) => row.action === "call.lobby.verify")).toHaveLength(1);
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("rejects unbound and conflicting evidence without changing lobby state", async () => {
    const { db, claim, begin, invoke, internal } = fixture;
    const accepted = await claim();
    const room = await begin(accepted);
    const remote = presenceEvent(room, "remote");
    const current = await record(remote);
    const before = db.snapshot();
    const nearby = presenceEvent(room, "nearby");
    for (const override of [
      { callId: "different-call" },
      { roomName: "wrong-room" },
      { roomSid: "replacement-room" },
      { identity: `nearby-${GUARDIAN_ID}-${fixture.tabletId}` },
      { connectionId: remote.connectionId },
      { eventId: remote.eventId },
      { occurredAt: ISSUED_AT - 1 },
      { occurredAt: ISSUED_AT + 1 },
    ]) {
      await expect(record({ ...nearby, ...override })).rejects.toMatchObject(
        error(override.callId ? "call_lobby_closed" : "call_lobby_evidence_invalid"),
      );
    }
    await expect(record({ ...nearby, expectedAuthorityRevision: 1 })).rejects.toMatchObject(
      error("call_authority_changed"),
    );
    await expect(record({ ...remote, kind: "left" })).rejects.toMatchObject(
      error("call_lobby_evidence_invalid"),
    );
    await expect(
      invoke(lobby.begin, internal, { ...lobbyCommand(accepted), roomSid: "different-room" }),
    ).rejects.toMatchObject(error("call_lobby_conflict"));
    expect(await record(remote)).toEqual(current);
    expect(db.snapshot()).toEqual(before);
  });

  it("requires explicit confirmation with recent authentication on the claimed supervisor device", async () => {
    const { claim, begin, db, invoke } = fixture;
    const connected = await connect(await begin(await claim()));
    const before = db.snapshot();
    await expect(verify(connected, db.caller)).rejects.toMatchObject(
      error("call_lobby_verifier_invalid"),
    );
    await expect(verify(connected, db.bind(GUARDIAN_ID, TABLET_SESSION))).rejects.toMatchObject(
      error("call_lobby_verifier_invalid"),
    );
    for (const auth of [db.recipient, supervisor(ISSUED_AT - 300_001), supervisor(ISSUED_AT + 1)]) {
      await expect(verify(connected, auth)).rejects.toMatchObject(
        error("recent_authentication_required"),
      );
    }
    const args = verificationArgs(connected);
    await expect(
      invoke(lobby.verify, supervisor(), { ...args, callerConfirmed: false }),
    ).rejects.toMatchObject(error("call_lobby_confirmation_required"));
    await expect(
      invoke(lobby.verify, supervisor(), { ...args, expectedCallVersion: connected.version - 1 }),
    ).rejects.toMatchObject(error("call_version_conflict"));
    expect(db.snapshot()).toEqual(before);
    expect(await verify(connected, supervisor(ISSUED_AT - 300_000))).toMatchObject({
      status: "ADULT_VERIFIED",
    });
  });

  it("rejects a verified status without corresponding persisted adult proof", async () => {
    const { claim, begin, db, invoke } = fixture;
    const connected = await connect(await begin(await claim()));
    await db.db.patch(connected.callId, { status: "ADULT_VERIFIED" });
    const before = db.snapshot();
    await expect(
      invoke(recording.confirmHandoff, supervisor(), verificationArgs(connected)),
    ).rejects.toMatchObject(error("recording_caller_unverified"));
    expect(db.snapshot()).toEqual(before);
  });

  it("revokes verification on disconnect and never revives it through stale events", async () => {
    const { claim, begin, db } = fixture;
    const room = await begin(await claim());
    const connected = await connect(room);
    const verified = await verify(connected);
    const original = presenceEvent(room, "remote");
    const left = { ...original, kind: "left" as const, eventId: "remote-synthetic-left" };
    const waiting = await record(left);
    expect(waiting).toMatchObject({ status: "JOINING", version: verified.version + 1 });
    expect(await record(left)).toEqual(waiting);
    expect(await record(original)).toEqual(waiting);
    await denyPrematureRecording(waiting);
    expect(db.tables.callSessions[0].adultLobby).not.toHaveProperty("verification");

    vi.setSystemTime(ISSUED_AT + 1);
    const reconnected = await record(
      presenceEvent(room, "remote", {
        connectionId: "replacement-connection",
        eventId: "replacement-join",
      }),
    );
    expect(reconnected.status).toBe("ADULT_LOBBY");
    expect(await record(left)).toEqual(reconnected);
    await denyPrematureRecording(reconnected);
    await expect(verify(connected)).rejects.toMatchObject(error("call_version_conflict"));
    expect(await verify(reconnected)).toMatchObject({ status: "ADULT_VERIFIED" });
  });

  it.each(["membership", "device", "consent"] as const)(
    "denies verification after %s revocation",
    async (authority) => {
      const { claim, begin, db, callerDeviceId } = fixture;
      const room = await begin(await claim());
      const connected = await connect(room);
      const revoked = {
        membership: [GUARDIAN_MEMBERSHIP_ID, "revoked", "call_access_denied"],
        device: [callerDeviceId, "revoked", "call_device_unavailable"],
        consent: [GRANT_ID, "REVOKED", "call_consent_unavailable"],
      }[authority];
      await db.db.patch(revoked[0], { status: revoked[1] });
      const snapshot = db.snapshot();
      await expect(verify(connected)).rejects.toMatchObject(error(revoked[2]));
      await expect(record(presenceEvent(room, "remote"))).rejects.toMatchObject(error(revoked[2]));
      expect(db.snapshot()).toEqual(snapshot);
    },
  );

  it("closes a verified lobby on caller cancellation and rejects later evidence", async () => {
    const { claim, begin, db, invoke } = fixture;
    const accepted = await claim();
    const room = await begin(accepted);
    const verified = await verify(await connect(room));
    const command = callCommand({ ...accepted, ...verified }, 130);
    const cancelled = await invoke(calls.cancel, db.caller, command);
    expect(cancelled.status).toBe("CANCELLED");
    expect(await invoke(calls.cancel, db.caller, command)).toEqual(cancelled);
    await expect(record(presenceEvent(room, "remote"))).rejects.toMatchObject(
      error("call_lobby_closed"),
    );
    await expect(verify(verified)).rejects.toMatchObject(error("call_lobby_closed"));
    expect(db.tables.chapters[0].status).toBe("CANCELLED");
  });

  it("rolls back membership evidence and verification when audit persistence fails", async () => {
    const { claim, begin, db } = fixture;
    const room = await begin(await claim());
    await record(presenceEvent(room, "remote"));
    const nearby = presenceEvent(room, "nearby");
    const partial = db.snapshot();
    db.failNextAudit();
    await expect(record(nearby)).rejects.toThrow("synthetic audit write failure");
    expect(db.snapshot()).toEqual(partial);
    const connected = await record(nearby);
    const unverified = db.snapshot();
    db.failNextAudit();
    await expect(verify(connected)).rejects.toThrow("synthetic audit write failure");
    expect(db.snapshot()).toEqual(unverified);
    expect(await verify(connected)).toMatchObject({ status: "ADULT_VERIFIED" });
  });
});
