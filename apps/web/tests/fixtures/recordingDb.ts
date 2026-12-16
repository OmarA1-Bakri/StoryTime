import { vi } from "vitest";
import { createCallFixture, GRANT_ID, TABLET_SESSION } from "./callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  PROFILE_ID,
  type Row,
  type TestContext,
} from "./invitationDb";

export const RECORDING_NOTICE_VERSION = "recording-notice-1";
export const RECORDING_REQUEST_IDS = {
  remoteAccept: "00000000-0000-4000-8000-000000000101",
  nearbyAccept: "00000000-0000-4000-8000-000000000102",
  remoteRefuse: "00000000-0000-4000-8000-000000000103",
  nearbyRefuse: "00000000-0000-4000-8000-000000000104",
  handoff: "00000000-0000-4000-8000-000000000105",
  handoffRetry: "00000000-0000-4000-8000-000000000106",
} as const;

/**
 * Deterministic fixture for ST-107 recording acceptance persistence.
 *
 * It extends the canonical call fixture so tests drive real `calls` handlers for creation, delivery
 * and claim, then exercise the real recording handlers against persisted call/chapter rows.
 */
export function createRecordingFixture() {
  const fixture = createCallFixture();
  fixture.tables.recordingAcceptances = [];
  fixture.tables.recordingHandoffs = [];
  fixture.tables.recordingCommandReceipts = [];
  fixture.tables.dataRemovalRequests = [];
  return fixture;
}

export function pendingDeletion(): Row {
  return {
    _id: "deletion-profile-request",
    requestedByUserId: "user-owner",
    profileId: "profile",
    status: "requested",
    scope: "profile",
    requestedAt: 1,
  };
}

export const request = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const baseCreate = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  recipientAdultId: GUARDIAN_ID,
  requestId: request(1),
};

export type LobbyResult = {
  callId: string;
  status: string;
  version: number;
  authorityRevision: number;
};
export type CallResult = LobbyResult & { chapterId: string; expiresAt: number };
type Command = { callId: string; expectedVersion: number; requestId: string };
type LobbyCommand = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};
type Room = { roomName: string; roomSid: string; remoteIdentity: string; nearbyIdentity: string };
type PresenceEvent = Omit<LobbyCommand, "expectedCallVersion"> &
  Pick<Room, "roomName" | "roomSid"> & {
    identity: string;
    connectionId: string;
    eventId: string;
    kind: "joined" | "left";
    occurredAt: number;
  };
type Handler<Args, Result = CallResult> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
  isInternal?: boolean;
  isPublic?: boolean;
};

export const calls = await vi.importActual<{
  create: Handler<typeof baseCreate>;
  beginNotification: Handler<Command>;
  recordDelivery: Handler<Command & { intentId: string; deviceIds: string[] }>;
  accept: Handler<Command>;
  decline: Handler<Command>;
  cancel: Handler<Command>;
  expire: Handler<Command>;
  fail: Handler<Command>;
}>("../../../../convex/calls");

export const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "ios" }, { deviceId: string }>;
}>("../../../../convex/devices");

export const lobby = await vi.importActual<{
  begin: Handler<LobbyCommand & Pick<Room, "roomSid">, LobbyResult & Room>;
  recordPresence: Handler<PresenceEvent, LobbyResult>;
  verify: Handler<LobbyCommand & { requestId: string; callerConfirmed: boolean }, LobbyResult>;
}>("../../../../convex/adultLobby");

export function callCommand(call: CallResult, n: number): Command {
  return { callId: call.callId, expectedVersion: call.version, requestId: request(n) };
}

export function lobbyCommand(call: LobbyResult): LobbyCommand {
  return {
    callId: call.callId,
    expectedCallVersion: call.version,
    expectedAuthorityRevision: call.authorityRevision,
  };
}

export function verificationArgs(call: LobbyResult, requestId = request(110)) {
  return { ...lobbyCommand(call), requestId, callerConfirmed: true };
}

export function presenceEvent(
  room: LobbyResult & Room,
  role: "remote" | "nearby",
  overrides: Partial<PresenceEvent> = {},
): PresenceEvent {
  return {
    callId: room.callId,
    expectedAuthorityRevision: room.authorityRevision,
    roomName: room.roomName,
    roomSid: room.roomSid,
    identity: role === "remote" ? room.remoteIdentity : room.nearbyIdentity,
    connectionId: `${role}-synthetic-connection`,
    eventId: `${role}-synthetic-join`,
    kind: "joined",
    occurredAt: Date.now(),
    ...overrides,
  };
}

export async function setupRecordingTest() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  vi.stubEnv("STORYTIME_RECORDING_NOTICE_VERSION", RECORDING_NOTICE_VERSION);

  const db = createRecordingFixture();
  const grant = db.tables.consentGrants.find((row) => row._id === GRANT_ID)!;
  grant.scopes = ["child_session", "chapter_capture"];
  const internal = db.asAdult(null);
  const tablet = db.bind(GUARDIAN_ID, TABLET_SESSION);
  function invoke<Args, Output>(handler: Handler<Args, Output>, ctx: TestContext, args: Args) {
    return db.runMutation(() => handler._handler(ctx, args));
  }
  const register = (ctx: TestContext) =>
    invoke(devices.register, ctx, { environment: "test", platform: "ios" });
  const { deviceId: callerDeviceId } = await register(db.caller);
  const { deviceId: phoneId } = await register(db.recipient);
  const { deviceId: tabletId } = await register(tablet);

  async function claim(createRequestId = baseCreate.requestId) {
    const created = await invoke(calls.create, db.caller, {
      ...baseCreate,
      requestId: createRequestId,
    });
    const notifying = await invoke(calls.beginNotification, internal, callCommand(created, 2));
    const intent = db.tables.callNotificationIntents.find(
      (row) => row.callId === notifying.callId,
    )!;
    const ringing = await invoke(calls.recordDelivery, internal, {
      ...callCommand(notifying, 3),
      intentId: intent._id,
      deviceIds: [phoneId, tabletId],
    });
    return invoke(calls.accept, db.recipient, callCommand(ringing, 4));
  }

  function begin(call: CallResult) {
    return invoke(lobby.begin, internal, { ...lobbyCommand(call), roomSid: "synthetic-room-sid" });
  }

  async function join(call: CallResult) {
    const room = await begin(call);
    await invoke(lobby.recordPresence, internal, presenceEvent(room, "remote"));
    const connected = await invoke(lobby.recordPresence, internal, presenceEvent(room, "nearby"));
    return { ...call, ...connected };
  }

  return { db, internal, callerDeviceId, phoneId, tabletId, invoke, claim, begin, join };
}
