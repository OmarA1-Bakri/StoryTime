import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { adultLobbyRoomName, adultLobbyVerification } from "./adultLobby";
import { isAdultLobby, isJoiningLobby } from "./callState";
import { actingAdultDevice, callEnvironment, requireCurrentAuthority } from "./calls";
import { readProfileConsentAuthority } from "./consentGrants";
import { DomainError } from "./errors";
import { currentRecordingNoticeVersion } from "./recordingDecisions";

/**
 * Read-only projection of one participant's adult-lobby state.
 *
 * The query never accepts a participant identity, role or device. It resolves the authenticated
 * adult and trusted device from the server session, requires that exact device to be the original
 * caller or the claimed nearby device, re-derives current family/consent/device/chapter authority,
 * and then projects only the contract fields. Nothing here writes: presence and acceptance evidence
 * are read from persisted rows and a stale lobby binding is hidden instead of repaired.
 */

type Call = Doc<"callSessions">;
type Lobby = NonNullable<Call["adultLobby"]>;
type Presence = NonNullable<Lobby["remote"]["presence"]>;
type Acceptance = Doc<"recordingAcceptances">;
type Role = "remote" | "nearby";

export type AdultLobbyView = {
  callId: Id<"callSessions">;
  status: Call["status"];
  version: number;
  authorityRevision: number;
  role: Role;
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

/** Two participating adults can persist at most one acceptance each. */
const acceptanceReadLimit = 3;
const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const handoffConsentScopes = ["child_session", "chapter_capture"] as const;

function identityFor(role: Role, adultId: Id<"users">, deviceId: Id<"trustedDevices">) {
  return `${role}-${adultId}-${deviceId}`;
}

/**
 * The persisted lobby must still describe this exact call revision and participant pair. A
 * version bump without a matching lobby binding (for example a committed handoff that rotated the
 * call revision) makes the read ineligible instead of presenting stale presence.
 */
function boundLobby(call: Call, timestamp: number): Lobby | null {
  const lobby = call.adultLobby;
  const nearbyDeviceId = call.recipientDeviceId;
  if (!lobby || !nearbyDeviceId) return null;
  if (call.callerAdultId === call.recipientAdultId) return null;
  if (call.callerDeviceId === nearbyDeviceId) return null;
  if (lobby.authorityRevision !== call.authorityRevision) return null;
  if (lobby.roomName !== adultLobbyRoomName(call)) return null;
  if (!opaqueId.test(lobby.roomSid)) return null;
  if (!Number.isSafeInteger(lobby.openedFromVersion) || lobby.openedFromVersion < 1) return null;
  if (lobby.openedFromVersion > call.version) return null;
  if (!Number.isSafeInteger(lobby.openedAt) || lobby.openedAt < 0 || lobby.openedAt > timestamp) {
    return null;
  }
  if (
    lobby.remote.adultId !== call.callerAdultId ||
    lobby.remote.deviceId !== call.callerDeviceId ||
    lobby.remote.identity !== identityFor("remote", call.callerAdultId, call.callerDeviceId) ||
    lobby.nearby.adultId !== call.recipientAdultId ||
    lobby.nearby.deviceId !== nearbyDeviceId ||
    lobby.nearby.identity !== identityFor("nearby", call.recipientAdultId, nearbyDeviceId)
  ) {
    return null;
  }
  return lobby;
}

/**
 * Presence counts only when it is a well-formed join event for this lobby attempt. A later leave
 * event, malformed time, or evidence shared with the other participant is not presence. The role
 * is treated as absent rather than failing the whole read, so a disconnect stays observable.
 */
function joinedPresence(lobby: Lobby, role: Role, timestamp: number): Presence | null {
  const presence = lobby[role].presence;
  if (!presence || presence.kind !== "joined") return null;
  if (!opaqueId.test(presence.eventId) || !opaqueId.test(presence.connectionId)) return null;
  if (!Number.isSafeInteger(presence.occurredAt)) return null;
  if (presence.occurredAt < lobby.openedAt || presence.occurredAt > timestamp) return null;
  const other = lobby[role === "remote" ? "nearby" : "remote"].presence;
  if (other?.eventId === presence.eventId || other?.connectionId === presence.connectionId) {
    return null;
  }
  return presence;
}

function participantRole(
  call: Call,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
): Role | null {
  if (call.callerAdultId === adultId && call.callerDeviceId === deviceId) return "remote";
  if (
    call.recipientDeviceId &&
    call.recipientAdultId === adultId &&
    call.recipientDeviceId === deviceId
  ) {
    return "nearby";
  }
  return null;
}

/**
 * The same live authority the lobby commands require: both adults' membership and profile
 * assignment, current child-session consent bound to the call, an active entitlement, both active
 * trusted devices, and the matching draft chapter. A pending profile deletion is also decisive.
 */
async function hasCurrentLobbyAuthority(ctx: QueryCtx, call: Call, timestamp: number) {
  try {
    await requireCurrentAuthority(ctx, call, timestamp);
  } catch (error) {
    if (error instanceof DomainError || error instanceof ConvexError) return false;
    throw error;
  }
  for (const status of ["requested", "processing"] as const) {
    const pending = await ctx.db
      .query("dataRemovalRequests")
      .withIndex("by_profile_status", (q) => q.eq("profileId", call.profileId).eq("status", status))
      .first();
    if (pending) return false;
  }
  return true;
}

function acceptanceMatches(
  row: Acceptance,
  call: Call,
  lobby: Lobby,
  role: Role,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
  noticeVersion: string,
  timestamp: number,
) {
  const acceptedAt = row.acceptedAt;
  return (
    row.schemaVersion === 1 &&
    row.status === "ACCEPTED" &&
    row.version === 1 &&
    row.callId === call._id &&
    row.chapterId === call.chapterId &&
    row.familyId === call.familyId &&
    row.profileId === call.profileId &&
    row.adultId === adultId &&
    row.deviceId === deviceId &&
    row.role === role &&
    row.noticeVersion === noticeVersion &&
    row.authorityRevision === call.authorityRevision &&
    row.lobbyOpenedFromVersion === lobby.openedFromVersion &&
    typeof acceptedAt === "number" &&
    Number.isSafeInteger(acceptedAt) &&
    acceptedAt >= lobby.openedAt &&
    acceptedAt <= timestamp &&
    row.refusedAt === undefined &&
    row.invalidatedAt === undefined
  );
}

type AcceptanceState = {
  remote: boolean;
  nearby: boolean;
  /** Any persisted decision blocks a second accept/refuse, even when its notice is now stale. */
  viewerDecided: boolean;
};

async function readAcceptanceState(
  ctx: QueryCtx,
  call: Call,
  lobby: Lobby,
  role: Role,
  noticeVersion: string,
  timestamp: number,
): Promise<AcceptanceState | null> {
  const rows = await ctx.db
    .query("recordingAcceptances")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(acceptanceReadLimit);
  if (rows.length > 2) return null;
  if (
    rows.some((row) => row.adultId !== call.callerAdultId && row.adultId !== call.recipientAdultId)
  ) {
    return null;
  }
  if (rows.length === 2 && rows[0].adultId === rows[1].adultId) return null;

  const acceptedFor = (
    expectedRole: Role,
    adultId: Id<"users">,
    deviceId: Id<"trustedDevices">,
  ) => {
    const row = rows.find((candidate) => candidate.adultId === adultId);
    return row
      ? acceptanceMatches(
          row,
          call,
          lobby,
          expectedRole,
          adultId,
          deviceId,
          noticeVersion,
          timestamp,
        )
      : false;
  };
  const nearbyDeviceId = claimedNearbyDevice(call);
  if (!nearbyDeviceId) return null;
  const viewerAdultId = role === "remote" ? call.callerAdultId : call.recipientAdultId;
  return {
    remote: acceptedFor("remote", call.callerAdultId, call.callerDeviceId),
    nearby: acceptedFor("nearby", call.recipientAdultId, nearbyDeviceId),
    viewerDecided: rows.some((row) => row.adultId === viewerAdultId),
  };
}

/**
 * Kept separate so TypeScript narrows the optional claimed device once. `boundLobby` has already
 * proved it exists for every call this projection reads.
 */
function claimedNearbyDevice(call: Call): Id<"trustedDevices"> | null {
  return call.recipientDeviceId ?? null;
}

async function handoffConsentCurrent(ctx: QueryCtx, call: Call, timestamp: number) {
  const consent = await readProfileConsentAuthority(
    ctx,
    { familyId: call.familyId, profileId: call.profileId },
    [...handoffConsentScopes],
    timestamp,
  );
  return (
    consent.allowed &&
    consent.grantId === call.consentGrantId &&
    consent.grantVersion === call.consentGrantVersion
  );
}

async function hasCommittedHandoff(ctx: QueryCtx, call: Call) {
  const rows = await ctx.db
    .query("recordingHandoffs")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  return rows.length > 0;
}

/**
 * The handoff command rotates the call authority revision and leaves the persisted lobby on the
 * previous revision. The committed handoff row is therefore the only current evidence for this
 * closed lobby. The read still projects it so clients can prove a committed handoff after a lost
 * response instead of mistaking it for an ineligible call; every lobby action is closed.
 */
async function readCommittedHandoffView(
  ctx: QueryCtx,
  call: Call,
  role: Role,
  timestamp: number,
): Promise<AdultLobbyView | null> {
  if (!call.recipientDeviceId) return null;
  const rows = await ctx.db
    .query("recordingHandoffs")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (rows.length !== 1) return null;
  const handoff = rows[0];
  const noticeVersion = handoff.noticeVersion;
  if (
    handoff.schemaVersion !== 1 ||
    handoff.version !== 1 ||
    handoff.status !== "COMMITTED" ||
    handoff.callId !== call._id ||
    handoff.chapterId !== call.chapterId ||
    handoff.familyId !== call.familyId ||
    handoff.profileId !== call.profileId ||
    handoff.remoteAdultId !== call.callerAdultId ||
    handoff.nearbyAdultId !== call.recipientAdultId ||
    handoff.supervisorDeviceId !== call.recipientDeviceId ||
    handoff.consentGrantId !== call.consentGrantId ||
    handoff.consentGrantVersion !== call.consentGrantVersion ||
    handoff.callerConfirmed !== true ||
    typeof noticeVersion !== "string" ||
    noticeVersion.length === 0 ||
    noticeVersion !== noticeVersion.trim() ||
    noticeVersion.length > 128 ||
    handoff.authorityRevision !== call.authorityRevision - 1 ||
    handoff.lobbyVerificationVersion !== call.version - 1 ||
    !Number.isSafeInteger(handoff.committedAt) ||
    handoff.committedAt > timestamp
  ) {
    return null;
  }
  return {
    callId: call._id,
    status: call.status,
    version: call.version,
    authorityRevision: call.authorityRevision,
    role,
    noticeVersion,
    // The lobby binding belongs to the previous revision; no live presence is current here.
    remotePresent: false,
    nearbyPresent: false,
    // The committed handoff is proof of history, not a current acceptance in this closed lobby.
    remoteAccepted: false,
    nearbyAccepted: false,
    canJoin: false,
    canVerify: false,
    canAccept: false,
    canRefuse: false,
    canHandoff: false,
    canLeave: false,
  };
}

export async function readAdultLobbyView(
  ctx: QueryCtx,
  callId: Id<"callSessions">,
): Promise<AdultLobbyView | null> {
  const environment = callEnvironment();
  const timestamp = Date.now();
  const { adult, device } = await actingAdultDevice(ctx, environment);
  const call = await ctx.db.get(callId);
  if (!call || call.environment !== environment || !call.open) return null;

  const role = participantRole(call, adult._id, device._id);
  if (!role) return null;
  const lobbyStatus =
    call.status === "ACCEPTED" ||
    isJoiningLobby(call.status) ||
    call.status === "HANDOFF_CONFIRMED";
  if (!lobbyStatus) return null;
  if (!(await hasCurrentLobbyAuthority(ctx, call, timestamp))) return null;

  if (call.status === "HANDOFF_CONFIRMED") {
    return readCommittedHandoffView(ctx, call, role, timestamp);
  }

  const shared = {
    callId: call._id,
    status: call.status,
    version: call.version,
    authorityRevision: call.authorityRevision,
    role,
  } as const;

  if (call.status === "ACCEPTED") {
    // An accepted call may provision the deterministic room, but it has no persisted lobby evidence.
    if (call.adultLobby) return null;
    return {
      ...shared,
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
    };
  }

  const lobby = boundLobby(call, timestamp);
  if (!lobby) return null;
  const noticeVersion = currentRecordingNoticeVersion();
  const acceptances = await readAcceptanceState(ctx, call, lobby, role, noticeVersion, timestamp);
  if (!acceptances) return null;

  const remotePresent = joinedPresence(lobby, "remote", timestamp) !== null;
  const nearbyPresent = joinedPresence(lobby, "nearby", timestamp) !== null;
  const connected = remotePresent && nearbyPresent;
  const lobbyOpen = isAdultLobby(call.status);
  const canDecide = connected && lobbyOpen && !acceptances.viewerDecided;

  let canHandoff = false;
  if (
    role === "nearby" &&
    call.status === "ADULT_VERIFIED" &&
    connected &&
    acceptances.remote &&
    acceptances.nearby
  ) {
    const verification = adultLobbyVerification(call);
    if (
      verification &&
      verification.version === call.version &&
      Number.isSafeInteger(verification.verifiedAt) &&
      verification.verifiedAt <= timestamp &&
      !(await hasCommittedHandoff(ctx, call)) &&
      (await handoffConsentCurrent(ctx, call, timestamp))
    ) {
      canHandoff = true;
    }
  }

  return {
    ...shared,
    noticeVersion,
    remotePresent,
    nearbyPresent,
    remoteAccepted: acceptances.remote,
    nearbyAccepted: acceptances.nearby,
    // Presence is recorded evidence, not a lockout: an authorized participant may still obtain a
    // fresh room token to rejoin after a crash or network loss.
    canJoin: true,
    canVerify: role === "nearby" && call.status === "ADULT_LOBBY" && connected,
    canAccept: canDecide,
    canRefuse: canDecide,
    canHandoff,
    canLeave: true,
  };
}
