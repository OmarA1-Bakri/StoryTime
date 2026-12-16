import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { adultLobbyRoomName } from "./adultLobby";
import { schedulePreactiveLobbyShutdown } from "./callShutdown";
import { isJoiningLobby } from "./callState";
import { actingAdultDevice, callEnvironment, requireRequestId } from "./calls";

/**
 * Authenticated pre-active lobby exit for either bound adult.
 *
 * Leaving is a terminal, unrecorded outcome: it cannot issue media, capture or child authority. It
 * is intentionally available even when current consent/membership authority has gone stale, because
 * trapping an adult in an already-provisioned room is never safer than closing it. Authorization is
 * limited to the exact caller device or the claimed nearby device resolved from the trusted session.
 */

type Call = Doc<"callSessions">;
type Lobby = NonNullable<Call["adultLobby"]>;
type Role = "remote" | "nearby";
type ExitArgs = {
  callId: Id<"callSessions">;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
};
type ExitOutcome = {
  callId: Id<"callSessions">;
  status: "CANCELLED";
  version: number;
  authorityRevision: number;
};

const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;

function deny(code: string): never {
  throw new ConvexError({ code });
}

function identityFor(role: Role, adultId: Id<"users">, deviceId: Id<"trustedDevices">) {
  return `${role}-${adultId}-${deviceId}`;
}

function participantRole(call: Call, adultId: Id<"users">, deviceId: Id<"trustedDevices">) {
  if (call.callerAdultId === adultId && call.callerDeviceId === deviceId) return "remote" as const;
  if (
    call.recipientDeviceId !== undefined &&
    call.recipientAdultId === adultId &&
    call.recipientDeviceId === deviceId
  ) {
    return "nearby" as const;
  }
  return null;
}

/**
 * The lobby must still describe this exact call revision and the full participant pair. A committed
 * handoff rotates call authority while keeping the old room, so such a call is not leaveable here;
 * its bound-media teardown comes from the canonical cancel/fail path instead.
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

function outcome(row: {
  callId: Id<"callSessions">;
  status: "CANCELLED";
  version: number;
  authorityRevision: number;
}): ExitOutcome {
  return {
    callId: row.callId,
    status: row.status,
    version: row.version,
    authorityRevision: row.authorityRevision,
  };
}

async function closeNotification(ctx: MutationCtx, call: Call, timestamp: number) {
  const intents = await ctx.db
    .query("callNotificationIntents")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (intents.length > 1) deny("call_lobby_closed");
  if (intents[0]) {
    await ctx.db.patch(intents[0]._id, {
      status: "CLOSED",
      deliveredDeviceIds: [],
      updatedAt: timestamp,
    });
  }
}

export async function leaveAdultLobby(ctx: MutationCtx, args: ExitArgs): Promise<ExitOutcome> {
  requireRequestId(args.requestId);
  if (
    !Number.isSafeInteger(args.expectedCallVersion) ||
    args.expectedCallVersion < 1 ||
    !Number.isSafeInteger(args.expectedAuthorityRevision) ||
    args.expectedAuthorityRevision < 1
  ) {
    deny("call_version_invalid");
  }

  const environment = callEnvironment();
  const { adult, device } = await actingAdultDevice(ctx, environment);
  const call = await ctx.db.get(args.callId);
  if (!call || call.environment !== environment) deny("call_unavailable");

  const role = participantRole(call, adult._id, device._id);
  if (!role) deny("call_lobby_exit_forbidden");

  const receipt = await ctx.db
    .query("adultLobbyExitReceipts")
    .withIndex("by_call_actor_request", (q) =>
      q.eq("callId", call._id).eq("adultId", adult._id).eq("requestId", args.requestId),
    )
    .unique();
  if (receipt) {
    if (
      receipt.deviceId !== device._id ||
      receipt.role !== role ||
      receipt.expectedCallVersion !== args.expectedCallVersion ||
      receipt.expectedAuthorityRevision !== args.expectedAuthorityRevision
    ) {
      deny("call_request_conflict");
    }
    if (
      receipt.status !== call.status ||
      receipt.version !== call.version ||
      receipt.authorityRevision !== call.authorityRevision
    ) {
      deny("call_authority_changed");
    }
    return outcome(receipt);
  }

  if (!call.open || !isJoiningLobby(call.status)) deny("call_lobby_closed");
  const timestamp = Date.now();
  if (!boundLobby(call, timestamp)) deny("call_lobby_closed");
  if (call.version !== args.expectedCallVersion) deny("call_version_conflict");
  if (call.authorityRevision !== args.expectedAuthorityRevision) {
    deny("call_authority_changed");
  }

  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.status !== "DRAFT" ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId
  ) {
    deny("call_lobby_closed");
  }

  const version = call.version + 1;
  const authorityRevision = call.authorityRevision + 1;
  await schedulePreactiveLobbyShutdown(
    ctx,
    call,
    {
      status: "CANCELLED",
      version,
      authorityRevision,
      command: "leave",
      actorAdultId: adult._id,
      actorDeviceId: device._id,
    },
    timestamp,
  );
  await closeNotification(ctx, call, timestamp);
  await ctx.db.patch(chapter._id, {
    status: "CANCELLED",
    version: chapter.version + 1,
    updatedAt: timestamp,
  });
  await ctx.db.patch(call._id, {
    status: "CANCELLED",
    open: false,
    version,
    authorityRevision,
    adultLobby: undefined,
    updatedAt: timestamp,
  });
  await ctx.db.insert("adultLobbyExitReceipts", {
    callId: call._id,
    adultId: adult._id,
    deviceId: device._id,
    role,
    requestId: args.requestId,
    expectedCallVersion: args.expectedCallVersion,
    expectedAuthorityRevision: args.expectedAuthorityRevision,
    status: "CANCELLED",
    version,
    authorityRevision,
    createdAt: timestamp,
  });
  await ctx.db.insert("auditLogs", {
    actorUserId: adult._id,
    action: "call.lobby.leave",
    targetId: call._id,
    targetType: "call_session",
    createdAt: timestamp,
  });

  return { callId: call._id, status: "CANCELLED", version, authorityRevision };
}
