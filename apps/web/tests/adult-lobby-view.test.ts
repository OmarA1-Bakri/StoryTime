import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GRANT_ID, TABLET_SESSION } from "./fixtures/callDb";
import {
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  RECORDING_NOTICE_VERSION,
  baseCreate,
  callCommand,
  calls,
  lobby,
  lobbyCommand,
  presenceEvent,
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
type View = {
  callId: string;
  status: string;
  version: number;
  authorityRevision: number;
  role: "remote" | "nearby";
  noticeVersion: string | null;
  remotePresent: boolean;
  nearbyPresent: boolean;
  remoteAccepted: boolean;
  nearbyAccepted: boolean;
  canJoin: boolean;
  canVerify: boolean;
  canAccept: boolean;
  canRefuse: boolean;
  canHandoff: boolean;
  canLeave: boolean;
};
type Handler<Args, Output> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Output>;
  exportArgs?: () => string;
  isInternal?: boolean;
  isPublic?: boolean;
};
type RecordingCommand = ReturnType<typeof verificationArgs>;

type RecordingResult = {
  callId: string;
  recording: "ACCEPTED" | "REFUSED" | "HANDOFF_CONFIRMED";
  version: number;
  authorityRevision: number;
  noticeVersion: string;
  acceptances: { remote: string; nearby: string };
};

const viewModule = await vi.importActual<{ read: Handler<{ callId: string }, View | null> }>(
  "../../../convex/adultLobbyView",
);
const recording = await vi.importActual<{
  accept: Handler<
    Omit<RecordingCommand, "callerConfirmed"> & { noticeVersion: string },
    RecordingResult
  >;
  confirmHandoff: Handler<RecordingCommand, RecordingResult>;
}>("../../../convex/recordingOps");
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" | "ios" }, { deviceId: string }>;
}>("../../../convex/devices");

const error = (code: string) => ({ data: { code } });
const viewKeys = [
  "authorityRevision",
  "callId",
  "canAccept",
  "canHandoff",
  "canJoin",
  "canLeave",
  "canRefuse",
  "canVerify",
  "nearbyAccepted",
  "nearbyPresent",
  "noticeVersion",
  "remoteAccepted",
  "remotePresent",
  "role",
  "status",
  "version",
];

let fixture: Fixture;

beforeEach(async () => {
  fixture = await setupRecordingTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function read(ctx: TestContext, callId: string) {
  return viewModule.read._handler(ctx, { callId });
}

function supervisor(reauthenticatedAt = ISSUED_AT) {
  return fixture.db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: "sess_Phone",
    storytime_reauthenticated_at: reauthenticatedAt,
  });
}

function acceptNotice(
  ctx: TestContext,
  call: LobbyResult,
  requestId: string,
  noticeVersion = RECORDING_NOTICE_VERSION,
) {
  return fixture.invoke(recording.accept, ctx, {
    ...lobbyCommand(call),
    requestId,
    noticeVersion,
  });
}

function verify(call: LobbyResult, auth = supervisor()) {
  return fixture.invoke(lobby.verify, auth, verificationArgs(call));
}

async function connect() {
  const accepted = await fixture.claim();
  const room = await fixture.begin(accepted);
  const remote = await fixture.invoke(
    lobby.recordPresence,
    fixture.internal,
    presenceEvent(room, "remote"),
  );
  const connected = await fixture.invoke(
    lobby.recordPresence,
    fixture.internal,
    presenceEvent(room, "nearby"),
  );
  return { accepted, room, remote, connected };
}

async function connectAndVerify() {
  const state = await connect();
  const verified = await verify(state.connected);
  return { ...state, verified };
}

async function acceptBoth(call: LobbyResult) {
  await acceptNotice(fixture.db.caller, call, request(300));
  return acceptNotice(fixture.db.recipient, call, request(301));
}

describe("adult lobby view contract", () => {
  it("exposes exactly one authenticated read query with only the call binding", () => {
    expect(Object.keys(viewModule)).toEqual(["read"]);
    expect(viewModule.read.isPublic).toBe(true);
    expect(viewModule.read.isInternal).toBeUndefined();
    expect(Object.keys(JSON.parse(viewModule.read.exportArgs?.() ?? "{}").value)).toEqual([
      "callId",
    ]);
  });

  it("rejects unauthenticated and unbound sessions before reading a call", async () => {
    const { callId } = await fixture.claim();
    await expect(read(fixture.db.asAdult(null), callId)).rejects.toMatchObject(
      error("authentication_required"),
    );
    await expect(read(fixture.db.bind(GUARDIAN_ID, "sess_Unbound"), callId)).rejects.toMatchObject(
      error("call_device_unavailable"),
    );
    expect(await read(fixture.db.caller, "legacy-session")).toBeNull();
  });

  it("returns null before acceptance and for foreign or losing devices", async () => {
    const created = await fixture.invoke(calls.create, fixture.db.caller, baseCreate);
    expect(await read(fixture.db.caller, created.callId)).toBeNull();

    const accepted = await fixture.claim();
    const other = fixture.db.bind(OTHER_ID, "sess_Other");
    await fixture.invoke(devices.register, other, { environment: "test", platform: "web" });
    expect(await read(other, accepted.callId)).toBeNull();

    const callerWeb = fixture.db.bind(OWNER_ID, "sess_CallerWeb");
    await fixture.invoke(devices.register, callerWeb, { environment: "test", platform: "web" });
    expect(await read(callerWeb, accepted.callId)).toBeNull();

    // The nearby adult has two registered devices but only the accepting phone claimed the call.
    expect(await read(fixture.db.bind(GUARDIAN_ID, TABLET_SESSION), accepted.callId)).toBeNull();
  });

  it("projects an accepted call without inventing lobby evidence", async () => {
    const accepted = await fixture.claim();
    const caller = await read(fixture.db.caller, accepted.callId);
    const nearby = await read(fixture.db.recipient, accepted.callId);
    expect(caller).toEqual({
      callId: accepted.callId,
      status: "ACCEPTED",
      version: accepted.version,
      authorityRevision: accepted.authorityRevision,
      role: "remote",
      noticeVersion: null,
      remotePresent: false,
      nearbyPresent: false,
      remoteAccepted: false,
      nearbyAccepted: false,
      canJoin: true,
      canVerify: false,
      canAccept: false,
      canRefuse: false,
      canHandoff: false,
      canLeave: false,
    });
    expect(nearby).toEqual({ ...caller, role: "nearby" });
    expect(Object.keys(caller ?? {}).sort()).toEqual(viewKeys);
  });

  it("exposes joining, presence, notice and verification actions from persisted evidence", async () => {
    const accepted = await fixture.claim();
    const room = await fixture.begin(accepted);
    expect(await read(fixture.db.caller, room.callId)).toMatchObject({
      status: "JOINING",
      noticeVersion: RECORDING_NOTICE_VERSION,
      remotePresent: false,
      nearbyPresent: false,
      canJoin: true,
      canVerify: false,
      canAccept: false,
      canRefuse: false,
      canHandoff: false,
      canLeave: true,
    });

    const remote = await fixture.invoke(
      lobby.recordPresence,
      fixture.internal,
      presenceEvent(room, "remote"),
    );
    expect(await read(fixture.db.caller, room.callId)).toMatchObject({
      status: "JOINING",
      version: remote.version,
      remotePresent: true,
      nearbyPresent: false,
      canVerify: false,
      canAccept: false,
      canRefuse: false,
    });
    expect(await read(fixture.db.recipient, room.callId)).toMatchObject({
      status: "JOINING",
      remotePresent: true,
      nearbyPresent: false,
      canJoin: true,
    });

    const connected = await fixture.invoke(
      lobby.recordPresence,
      fixture.internal,
      presenceEvent(room, "nearby"),
    );
    const remoteView = await read(fixture.db.caller, room.callId);
    const nearbyView = await read(fixture.db.recipient, room.callId);
    expect(remoteView).toMatchObject({
      status: "ADULT_LOBBY",
      version: connected.version,
      noticeVersion: RECORDING_NOTICE_VERSION,
      remotePresent: true,
      nearbyPresent: true,
      remoteAccepted: false,
      nearbyAccepted: false,
      canJoin: true,
      canVerify: false,
      canAccept: true,
      canRefuse: true,
      canHandoff: false,
      canLeave: true,
    });
    expect(nearbyView).toMatchObject({
      role: "nearby",
      canVerify: true,
      canAccept: true,
      canRefuse: true,
    });

    const verified = await verify(connected);
    expect(await read(fixture.db.caller, room.callId)).toMatchObject({
      status: "ADULT_VERIFIED",
      version: verified.version,
      canVerify: false,
      canAccept: true,
      canRefuse: true,
      canHandoff: false,
    });
    expect(await read(fixture.db.recipient, room.callId)).toMatchObject({
      status: "ADULT_VERIFIED",
      canVerify: false,
      canHandoff: false,
    });
  });

  it("binds acceptances to the current notice, lobby, revision and device", async () => {
    const { accepted, verified } = await connectAndVerify();
    expect(await read(fixture.db.caller, accepted.callId)).toMatchObject({
      remoteAccepted: false,
      nearbyAccepted: false,
      canHandoff: false,
    });

    await acceptBoth(verified);
    expect(await read(fixture.db.caller, accepted.callId)).toMatchObject({
      remoteAccepted: true,
      nearbyAccepted: true,
      canAccept: false,
      canRefuse: false,
      canHandoff: false,
    });
    expect(await read(fixture.db.recipient, accepted.callId)).toMatchObject({
      remoteAccepted: true,
      nearbyAccepted: true,
      canHandoff: true,
      canAccept: false,
      canRefuse: false,
    });

    vi.stubEnv("STORYTIME_RECORDING_NOTICE_VERSION", "recording-notice-2");
    expect(await read(fixture.db.caller, accepted.callId)).toMatchObject({
      noticeVersion: "recording-notice-2",
      remoteAccepted: false,
      nearbyAccepted: false,
      canAccept: false,
      canRefuse: false,
      canHandoff: false,
    });
    expect(await read(fixture.db.recipient, accepted.callId)).toMatchObject({
      noticeVersion: "recording-notice-2",
      canHandoff: false,
    });
  });

  it("refuses handoff without the chapter-capture consent scope", async () => {
    await fixture.db.db.patch(GRANT_ID, { scopes: ["child_session"] });
    const { accepted, verified } = await connectAndVerify();
    await acceptBoth(verified);
    expect(await read(fixture.db.recipient, accepted.callId)).toMatchObject({
      remoteAccepted: true,
      nearbyAccepted: true,
      canAccept: false,
      canHandoff: false,
    });
  });

  it("keeps a disconnect truthful and ignores stale presence evidence", async () => {
    const { accepted, room, verified } = await connectAndVerify();
    await acceptBoth(verified);
    expect(await read(fixture.db.recipient, accepted.callId)).toMatchObject({
      canHandoff: true,
    });

    const left = await fixture.invoke(lobby.recordPresence, fixture.internal, {
      ...presenceEvent(room, "remote"),
      kind: "left",
      eventId: "remote-synthetic-left",
      occurredAt: ISSUED_AT,
    });
    expect(left).toMatchObject({ status: "JOINING" });
    expect(await read(fixture.db.recipient, accepted.callId)).toMatchObject({
      status: "JOINING",
      version: left.version,
      remotePresent: false,
      nearbyPresent: true,
      remoteAccepted: true,
      nearbyAccepted: true,
      canJoin: true,
      canVerify: false,
      canAccept: false,
      canRefuse: false,
      canHandoff: false,
      canLeave: true,
    });

    const stale = await fixture.invoke(
      lobby.recordPresence,
      fixture.internal,
      presenceEvent(room, "remote"),
    );
    expect(stale).toEqual(left);
    expect(await read(fixture.db.recipient, accepted.callId)).toMatchObject({
      remotePresent: false,
      canVerify: false,
    });

    vi.setSystemTime(ISSUED_AT + 1);
    const reconnected = await fixture.invoke(
      lobby.recordPresence,
      fixture.internal,
      presenceEvent(room, "remote", {
        connectionId: "remote-reconnected-connection",
        eventId: "remote-reconnected-join",
      }),
    );
    expect(reconnected).toMatchObject({ status: "ADULT_LOBBY" });
    expect(await read(fixture.db.recipient, accepted.callId)).toMatchObject({
      status: "ADULT_LOBBY",
      remotePresent: true,
      nearbyPresent: true,
      canVerify: true,
      canHandoff: false,
    });
  });

  it("fails closed on revocation, deletion, stale revisions and stale acceptance rows", async () => {
    const { accepted, room, verified } = await connectAndVerify();
    await acceptBoth(verified);
    const callId = accepted.callId;

    await fixture.db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
    expect(await read(fixture.db.caller, callId)).toBeNull();
    await fixture.db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "active" });

    await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
    expect(await read(fixture.db.caller, callId)).toBeNull();
    await fixture.db.db.patch(GRANT_ID, { status: "VERIFIED" });

    const call = fixture.db.tables.callSessions[0]!;
    await fixture.db.db.insert("dataRemovalRequests", {
      requestedByUserId: OWNER_ID,
      profileId: call.profileId,
      status: "requested",
      scope: "profile",
      requestedAt: ISSUED_AT,
    });
    expect(await read(fixture.db.caller, callId)).toBeNull();
    fixture.db.tables.dataRemovalRequests = [];
    expect(await read(fixture.db.caller, callId)).toMatchObject({ remoteAccepted: true });

    await fixture.db.db.patch(room.callId, {
      authorityRevision: room.authorityRevision + 1,
    });
    expect(await read(fixture.db.caller, callId)).toBeNull();
  });

  it("does not treat an acceptance from another revision as current", async () => {
    const { accepted, verified } = await connectAndVerify();
    await acceptBoth(verified);
    const nearbyRow = fixture.db.tables.recordingAcceptances.find(
      (row) => row.adultId === GUARDIAN_ID,
    );
    if (!nearbyRow) throw new Error("expected the nearby acceptance");
    await fixture.db.db.patch(nearbyRow._id, {
      authorityRevision: Number(nearbyRow.authorityRevision) + 1,
    });
    expect(await read(fixture.db.recipient, accepted.callId)).toMatchObject({
      remoteAccepted: true,
      nearbyAccepted: false,
      canAccept: false,
      canRefuse: false,
      canHandoff: false,
    });
  });

  it("projects handoff for the remote adult and keeps the nearby session locked through cancellation", async () => {
    const { accepted, verified } = await connectAndVerify();
    await acceptBoth(verified);
    const before = fixture.db.snapshot();
    await read(fixture.db.caller, accepted.callId);
    await read(fixture.db.recipient, accepted.callId);
    expect(fixture.db.snapshot()).toEqual(before);

    const handoff = await fixture.invoke(recording.confirmHandoff, supervisor(), {
      ...lobbyCommand(verified),
      requestId: request(200),
      callerConfirmed: true,
    });
    expect(handoff.recording).toBe("HANDOFF_CONFIRMED");
    expect(fixture.db.tables.childModeLocks).toMatchObject([
      {
        callId: accepted.callId,
        deviceId: fixture.phoneId,
        userId: GUARDIAN_ID,
      },
    ]);
    const committed = fixture.db.snapshot();
    expect(await read(fixture.db.caller, accepted.callId)).toMatchObject({
      callId: accepted.callId,
      status: "HANDOFF_CONFIRMED",
      version: handoff.version,
      authorityRevision: handoff.authorityRevision,
      role: "remote",
      noticeVersion: RECORDING_NOTICE_VERSION,
      remotePresent: false,
      nearbyPresent: false,
      remoteAccepted: false,
      nearbyAccepted: false,
      canJoin: false,
      canVerify: false,
      canAccept: false,
      canRefuse: false,
      canHandoff: false,
      canLeave: false,
    });
    await expect(read(fixture.db.recipient, accepted.callId)).rejects.toMatchObject(
      error("child_mode_locked"),
    );
    expect(fixture.db.snapshot()).toEqual(committed);

    const cancelled = await fixture.invoke(
      calls.cancel,
      fixture.db.caller,
      callCommand({ ...accepted, ...handoff }, 201),
    );
    expect(cancelled.status).toBe("CANCELLED");
    const closed = fixture.db.snapshot();
    expect(await read(fixture.db.caller, accepted.callId)).toBeNull();
    await expect(read(supervisor(), accepted.callId)).rejects.toMatchObject(
      error("child_mode_locked"),
    );
    expect(fixture.db.snapshot()).toEqual(closed);
  });

  it("rejects unsupported environments and revoked participant devices", async () => {
    const { accepted } = await connect();
    await fixture.db.db.patch(fixture.phoneId, { status: "revoked" });
    await expect(read(fixture.db.recipient, accepted.callId)).rejects.toMatchObject(
      error("call_device_unavailable"),
    );
    expect(await read(fixture.db.caller, accepted.callId)).toBeNull();
    await fixture.db.db.patch(fixture.phoneId, { status: "active" });
    const before = fixture.db.snapshot();

    vi.stubEnv("APP_ENV", "production");
    await expect(read(fixture.db.caller, accepted.callId)).rejects.toMatchObject(
      error("calls_unavailable"),
    );
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it("leaks no identifier beyond the call id", async () => {
    const { accepted, verified } = await connectAndVerify();
    await acceptBoth(verified);
    const serialized = JSON.stringify(await read(fixture.db.caller, accepted.callId));
    expect(serialized).not.toMatch(
      /st-lobby|synthetic-room|user-|family|profile|chapter|trustedDevices|sess_|subject/,
    );
    expect(JSON.parse(serialized).callId).toBe(accepted.callId);
  });
});
