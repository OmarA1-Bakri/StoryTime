import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { adultLobbyRoomName } from "./adultLobby";
import { isJoiningLobby } from "./callState";
import { actingDevice, callEnvironment, requireCurrentAuthority } from "./calls";
import { DomainError } from "./errors";

/**
 * Authenticated launch authorization for the unrecorded adult lobby (ST-205).
 *
 * The browser never supplies a participant identity, role, room SID or provider credential. Convex
 * derives the adult and device from the verified Clerk session, resolves the participant role from
 * the claimed call row, and re-evaluates current authority before provisioning and again
 * immediately before access is returned. A provider room SID reaches Convex only through the
 * separate service boundary, which is invoked after provider confirmation.
 */

type Call = Doc<"callSessions">;
type Device = Doc<"trustedDevices">;
type Role = "remote" | "nearby";

export type AdultLobbyBinding = {
  callId: Id<"callSessions">;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};

export type AdultLobbyProvisioning = {
  stage: "provision" | "bound";
  callId: Id<"callSessions">;
  role: Role;
  roomName: string;
  // Present only when the canonical room was already bound from a previous provisioning attempt.
  roomSid: string | null;
};

export type AdultLobbyAccess = {
  callId: Id<"callSessions">;
  role: Role;
  roomName: string;
  roomSid: string;
  identity: string;
  version: number;
  authorityRevision: number;
};

function deny(code: string): never {
  throw new ConvexError({ code });
}

function requireExpectedInteger(value: number, code: string) {
  if (!Number.isSafeInteger(value) || value < 1) deny(code);
}

function identityFor(role: Role, call: Call) {
  const adultId = role === "remote" ? call.callerAdultId : call.recipientAdultId;
  const deviceId = role === "remote" ? call.callerDeviceId : call.recipientDeviceId;
  return deviceId ? `${role}-${adultId}-${deviceId}` : null;
}

function participantFor(call: Call, device: Device): Role {
  if (
    !call.recipientDeviceId ||
    call.callerAdultId === call.recipientAdultId ||
    call.callerDeviceId === call.recipientDeviceId
  ) {
    deny("call_lobby_closed");
  }
  if (device.adultUserId === call.callerAdultId && device._id === call.callerDeviceId)
    return "remote";
  if (device.adultUserId === call.recipientAdultId && device._id === call.recipientDeviceId) {
    return "nearby";
  }
  // An authenticated adult who is not a claimed participant of this call learns nothing further.
  deny("call_transport_denied");
}

async function requireCurrentAdultLobbyAuthority(ctx: MutationCtx, call: Call, timestamp: number) {
  try {
    await requireCurrentAuthority(ctx, call, timestamp, undefined, "call_lobby_closed");
  } catch (error) {
    if (error instanceof DomainError) deny(error.code);
    throw error;
  }
}

async function loadClaimedParticipant(ctx: MutationCtx, args: AdultLobbyBinding) {
  requireExpectedInteger(args.expectedCallVersion, "call_version_conflict");
  requireExpectedInteger(args.expectedAuthorityRevision, "call_authority_changed");
  const environment = callEnvironment();
  const device = await actingDevice(ctx, environment);
  const call = await ctx.db.get(args.callId);
  if (!call || !call.open || call.environment !== environment) deny("call_transport_denied");
  // Resolve participant membership before version details so an unrelated adult cannot probe state.
  const role = participantFor(call, device);
  if (call.authorityRevision !== args.expectedAuthorityRevision) deny("call_authority_changed");
  return { call, device, role, timestamp: Date.now() };
}

function requireBoundLobby(call: Call, role: Role, args: AdultLobbyBinding) {
  const lobby = call.adultLobby;
  if (!lobby || !isJoiningLobby(call.status)) deny("call_lobby_closed");
  if (lobby.authorityRevision !== args.expectedAuthorityRevision) deny("call_authority_changed");
  // Fresh joins use the projected call version. The original opening request can also finish
  // or retry after begin advances the version, while intermediate bindings go stale normally.
  if (
    args.expectedCallVersion !== call.version &&
    args.expectedCallVersion !== lobby.openedFromVersion
  ) {
    deny("call_version_conflict");
  }

  const expected = {
    remote: { adultId: call.callerAdultId, deviceId: call.callerDeviceId },
    nearby: { adultId: call.recipientAdultId, deviceId: call.recipientDeviceId },
  } as const;
  const otherRole: Role = role === "remote" ? "nearby" : "remote";
  const bound = lobby[role];
  const other = lobby[otherRole];
  if (
    expected[role].deviceId === undefined ||
    expected[otherRole].deviceId === undefined ||
    bound.adultId !== expected[role].adultId ||
    bound.deviceId !== expected[role].deviceId ||
    bound.identity !== identityFor(role, call) ||
    other.adultId !== expected[otherRole].adultId ||
    other.deviceId !== expected[otherRole].deviceId ||
    other.identity !== identityFor(otherRole, call) ||
    lobby.roomName !== adultLobbyRoomName(call)
  ) {
    deny("call_lobby_conflict");
  }
  return lobby;
}

/** First phase: authorize room provisioning for this exact authenticated participant. */
export async function requestAdultLobbyProvisioning(
  ctx: MutationCtx,
  args: AdultLobbyBinding,
): Promise<AdultLobbyProvisioning> {
  const { call, role, timestamp } = await loadClaimedParticipant(ctx, args);

  if (call.status === "ACCEPTED" && !call.adultLobby) {
    if (call.version !== args.expectedCallVersion) deny("call_version_conflict");
    await requireCurrentAdultLobbyAuthority(ctx, call, timestamp);
    return {
      stage: "provision",
      callId: call._id,
      role,
      roomName: adultLobbyRoomName(call),
      roomSid: null,
    };
  }

  const lobby = requireBoundLobby(call, role, args);
  await requireCurrentAdultLobbyAuthority(ctx, call, timestamp);
  return {
    stage: "bound",
    callId: call._id,
    role,
    roomName: lobby.roomName,
    roomSid: lobby.roomSid,
  };
}

/**
 * Second phase: re-derive the participant and current authority after the provider room SID has
 * been bound. Called by the trusted server bridge immediately before it signs a token.
 */
export async function authorizeAdultLobbyAccess(
  ctx: MutationCtx,
  args: AdultLobbyBinding,
): Promise<AdultLobbyAccess> {
  const { call, role, timestamp } = await loadClaimedParticipant(ctx, args);
  const lobby = requireBoundLobby(call, role, args);
  await requireCurrentAdultLobbyAuthority(ctx, call, timestamp);
  const bound = lobby[role];
  return {
    callId: call._id,
    role,
    roomName: lobby.roomName,
    roomSid: lobby.roomSid,
    identity: bound.identity,
    version: call.version,
    authorityRevision: call.authorityRevision,
  };
}
