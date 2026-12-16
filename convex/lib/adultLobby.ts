import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { isJoiningLobby } from "./callState";
import { actingDevice, callEnvironment, requireCurrentAuthority, requireRequestId } from "./calls";
import { DomainError } from "./errors";
import { requireRecentAuthentication } from "./recentAuth";

type Call = Doc<"callSessions">;
type Lobby = NonNullable<Call["adultLobby"]>;
type Role = "remote" | "nearby";
type Presence = NonNullable<Lobby[Role]["presence"]>;
type Binding = { callId: Id<"callSessions">; expectedAuthorityRevision: number };
type VersionedBinding = Binding & { expectedCallVersion: number };
type VerifyArgs = VersionedBinding & {
  requestId: string;
  callerConfirmed: boolean;
  /** Optional ADR-031 proof; absent preserves the trusted-claim path. */
  recentAuthProof?: string;
};
type TransportEvent = Binding & Presence & { roomName: string; roomSid: string; identity: string };

const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;

function deny(code: string): never {
  throw new ConvexError({ code });
}

export function adultLobbyRoomName(call: Pick<Call, "_id" | "environment" | "authorityRevision">) {
  return `st-lobby-${call.environment}-${call._id}-${call.authorityRevision}`;
}

function identity(role: Role, adultId: Id<"users">, deviceId: Id<"trustedDevices">) {
  return `${role}-${adultId}-${deviceId}`;
}

function boundLobby(call: Call, authorityRevision: number) {
  const lobby = call.adultLobby;
  if (
    !lobby ||
    !call.recipientDeviceId ||
    call.callerAdultId === call.recipientAdultId ||
    call.callerDeviceId === call.recipientDeviceId ||
    lobby.authorityRevision !== authorityRevision ||
    lobby.roomName !== adultLobbyRoomName({ ...call, authorityRevision }) ||
    lobby.remote.adultId !== call.callerAdultId ||
    lobby.remote.deviceId !== call.callerDeviceId ||
    lobby.remote.identity !== identity("remote", call.callerAdultId, call.callerDeviceId) ||
    lobby.nearby.adultId !== call.recipientAdultId ||
    lobby.nearby.deviceId !== call.recipientDeviceId ||
    lobby.nearby.identity !== identity("nearby", call.recipientAdultId, call.recipientDeviceId)
  ) {
    return null;
  }
  return lobby;
}

export function connectedAdultLobby(call: Call, authorityRevision = call.authorityRevision) {
  const lobby = boundLobby(call, authorityRevision);
  if (!lobby) return null;
  const remote = lobby.remote.presence;
  const nearby = lobby.nearby.presence;
  return remote?.kind === "joined" &&
    nearby?.kind === "joined" &&
    remote.eventId !== nearby.eventId &&
    remote.connectionId !== nearby.connectionId
    ? { lobby, remote, nearby }
    : null;
}

export function adultLobbyVerification(call: Call, authorityRevision = call.authorityRevision) {
  const connected = connectedAdultLobby(call, authorityRevision);
  const verification = connected?.lobby.verification;
  if (
    !connected ||
    !verification ||
    verification.remoteEventId !== connected.remote.eventId ||
    verification.nearbyEventId !== connected.nearby.eventId ||
    verification.verifiedAt < Math.max(connected.remote.occurredAt, connected.nearby.occurredAt)
  ) {
    return null;
  }
  return verification;
}

async function load(ctx: MutationCtx, args: Binding) {
  const environment = callEnvironment();
  const call = await ctx.db.get(args.callId);
  if (!call?.open || call.environment !== environment) deny("call_lobby_closed");
  if (call.authorityRevision !== args.expectedAuthorityRevision) deny("call_authority_changed");
  return call;
}

async function requireLobbyAuthority(ctx: MutationCtx, call: Call, timestamp: number) {
  await requireCurrentAuthority(ctx, call, timestamp);
  for (const status of ["requested", "processing"] as const) {
    const pending = await ctx.db
      .query("dataRemovalRequests")
      .withIndex("by_profile_status", (q) => q.eq("profileId", call.profileId).eq("status", status))
      .first();
    if (pending) deny("call_lobby_closed");
  }
}

function outcome(call: Call) {
  return {
    callId: call._id,
    status: call.status,
    version: call.version,
    authorityRevision: call.authorityRevision,
  };
}

async function persist(
  ctx: MutationCtx,
  call: Call,
  status: "JOINING" | "ADULT_LOBBY" | "ADULT_VERIFIED",
  lobby: Lobby,
  action: "begin" | "joined" | "left" | "verify",
  timestamp: number,
  actorUserId?: Id<"users">,
) {
  const next = { status, adultLobby: lobby, version: call.version + 1, updatedAt: timestamp };
  await ctx.db.patch(call._id, next);
  await ctx.db.insert("auditLogs", {
    actorUserId,
    action: `call.lobby.${action}`,
    targetId: call._id,
    targetType: "call_session",
    createdAt: timestamp,
  });
  return outcome({ ...call, ...next });
}

function roomBinding(lobby: Lobby) {
  return {
    roomName: lobby.roomName,
    roomSid: lobby.roomSid,
    remoteIdentity: lobby.remote.identity,
    nearbyIdentity: lobby.nearby.identity,
  };
}

/** `recentAuthProof` itself is excluded from the proof's command payload. */
function verifyRecentAuthentication(args: VerifyArgs) {
  return {
    action: "adultLobby:verify" as const,
    payload: {
      callId: args.callId,
      expectedCallVersion: args.expectedCallVersion,
      expectedAuthorityRevision: args.expectedAuthorityRevision,
      requestId: args.requestId,
      callerConfirmed: true,
    },
    proof: args.recentAuthProof,
  };
}

export async function beginAdultLobby(
  ctx: MutationCtx,
  args: VersionedBinding & { roomSid: string },
) {
  if (!opaqueId.test(args.roomSid)) deny("call_lobby_evidence_invalid");
  const call = await load(ctx, args);
  const timestamp = Date.now();
  const existing = boundLobby(call, call.authorityRevision);
  if (isJoiningLobby(call.status) && existing) {
    if (
      existing.roomSid !== args.roomSid ||
      existing.openedFromVersion !== args.expectedCallVersion
    ) {
      deny("call_lobby_conflict");
    }
    await requireLobbyAuthority(ctx, call, timestamp);
    return { ...outcome(call), ...roomBinding(existing) };
  }
  if (call.status !== "ACCEPTED" || call.adultLobby) deny("call_lobby_closed");
  if (call.version !== args.expectedCallVersion) deny("call_version_conflict");
  if (!call.recipientDeviceId || call.callerDeviceId === call.recipientDeviceId) {
    deny("call_device_unavailable");
  }
  await requireLobbyAuthority(ctx, call, timestamp);
  const lobby = {
    roomName: adultLobbyRoomName(call),
    roomSid: args.roomSid,
    authorityRevision: call.authorityRevision,
    openedFromVersion: call.version,
    openedAt: timestamp,
    remote: {
      adultId: call.callerAdultId,
      deviceId: call.callerDeviceId,
      identity: identity("remote", call.callerAdultId, call.callerDeviceId),
    },
    nearby: {
      adultId: call.recipientAdultId,
      deviceId: call.recipientDeviceId,
      identity: identity("nearby", call.recipientAdultId, call.recipientDeviceId),
    },
  };
  return {
    ...(await persist(ctx, call, "JOINING", lobby, "begin", timestamp)),
    ...roomBinding(lobby),
  };
}

export async function recordAdultPresence(ctx: MutationCtx, args: TransportEvent) {
  const call = await load(ctx, args);
  if (!isJoiningLobby(call.status)) deny("call_lobby_closed");
  const lobby = boundLobby(call, call.authorityRevision);
  if (!lobby || args.roomName !== lobby.roomName || args.roomSid !== lobby.roomSid) {
    deny("call_lobby_evidence_invalid");
  }
  const timestamp = Date.now();
  const { kind, connectionId, eventId, occurredAt } = args;
  if (
    !opaqueId.test(connectionId) ||
    !opaqueId.test(eventId) ||
    !Number.isSafeInteger(occurredAt) ||
    occurredAt < lobby.openedAt ||
    occurredAt > timestamp
  ) {
    deny("call_lobby_evidence_invalid");
  }

  const role =
    args.identity === lobby.remote.identity
      ? "remote"
      : args.identity === lobby.nearby.identity
        ? "nearby"
        : null;
  if (!role) deny("call_lobby_evidence_invalid");
  const participant = lobby[role];
  const previous = participant.presence;
  const other = lobby[role === "remote" ? "nearby" : "remote"].presence;
  if (eventId === other?.eventId || connectionId === other?.connectionId) {
    deny("call_lobby_evidence_invalid");
  }
  if (kind === "joined") await requireLobbyAuthority(ctx, call, timestamp);
  if (previous?.eventId === eventId) {
    if (
      previous.kind !== kind ||
      previous.connectionId !== connectionId ||
      previous.occurredAt !== occurredAt
    ) {
      deny("call_lobby_evidence_invalid");
    }
    return outcome(call);
  }
  // A departure wins equal-time evidence. An earlier delivery cannot resurrect a departed adult.
  if (
    previous &&
    (occurredAt < previous.occurredAt ||
      (occurredAt === previous.occurredAt && (kind === "joined" || previous.kind === "left")))
  ) {
    return outcome(call);
  }
  const next: Lobby = {
    ...lobby,
    [role]: { ...participant, presence: { kind, connectionId, eventId, occurredAt } },
  };
  delete next.verification;
  const status = connectedAdultLobby({ ...call, adultLobby: next }) ? "ADULT_LOBBY" : "JOINING";
  return persist(ctx, call, status, next, kind, timestamp, participant.adultId);
}

export async function verifyAdultLobby(ctx: MutationCtx, args: VerifyArgs) {
  requireRequestId(args.requestId);
  const device = await actingDevice(ctx, callEnvironment());
  const call = await load(ctx, args);
  if (device.adultUserId !== call.recipientAdultId || device._id !== call.recipientDeviceId) {
    deny("call_lobby_verifier_invalid");
  }
  if (args.callerConfirmed !== true) deny("call_lobby_confirmation_required");
  const connected = connectedAdultLobby(call);
  if (!connected || (call.status !== "ADULT_LOBBY" && call.status !== "ADULT_VERIFIED")) {
    deny("call_lobby_incomplete");
  }
  const timestamp = Date.now();
  await requireLobbyAuthority(ctx, call, timestamp);
  // Consume a supplied proof before the idempotent replay branch so a consumed proof can never
  // authorize a second command. A fresh proof with the original request ID recovers a lost response.
  try {
    await requireRecentAuthentication(ctx, timestamp, verifyRecentAuthentication(args));
  } catch (error) {
    if (error instanceof DomainError) deny(error.code);
    throw error;
  }
  if (call.status === "ADULT_VERIFIED") {
    const verification = adultLobbyVerification(call);
    if (
      verification?.requestId === args.requestId &&
      verification.version === call.version &&
      verification.version === args.expectedCallVersion + 1
    ) {
      return outcome(call);
    }
    deny("call_lobby_conflict");
  }
  if (call.version !== args.expectedCallVersion) deny("call_version_conflict");
  const verification = {
    requestId: args.requestId,
    version: call.version + 1,
    verifiedAt: timestamp,
    remoteEventId: connected.remote.eventId,
    nearbyEventId: connected.nearby.eventId,
  };
  return persist(
    ctx,
    call,
    "ADULT_VERIFIED",
    { ...connected.lobby, verification },
    "verify",
    timestamp,
    device.adultUserId,
  );
}
