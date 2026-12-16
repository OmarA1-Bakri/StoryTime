import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { adultLobbyRoomName } from "./adultLobby";
import { matchesProfileDeletion } from "./profileDeletionBinding";

type Intent = Doc<"callShutdownIntents">;
type Call = Doc<"callSessions">;
type Lobby = NonNullable<Call["adultLobby"]>;
type Handoff = Doc<"recordingHandoffs">;
export type MemberLossBinding = NonNullable<Intent["memberLoss"]>;
export type TerminalExitBinding = NonNullable<Intent["terminalExit"]>;
export type TerminalExitCommand = TerminalExitBinding["command"];
export type PreactiveExit = {
  status: TerminalExitBinding["status"];
  version: number;
  authorityRevision: number;
  command: TerminalExitCommand;
  actorAdultId: Id<"users">;
  actorDeviceId: Id<"trustedDevices">;
};
export type ShutdownArgs = { intentId: Id<"callShutdownIntents"> };
export type ShutdownLease = ShutdownArgs & { attempt: number };
export type ShutdownResult = ShutdownLease & { roomAbsent: boolean };
type LobbyRequest = ShutdownArgs &
  Pick<Call, "environment" | "authorityRevision"> &
  NonNullable<Intent["lobbyRoom"]> & { callId: Id<"callSessions"> };
export type ShutdownEffects = { lobby: LobbyRequest | null };
/**
 * The lobby-removal wire request is shared by two independent intent tables: a pre-active or
 * consent-authority shutdown carries a `callShutdownIntents` ID, while a committed-handoff
 * closure carries a `handoffClosureIntents` ID. Accept exactly those two branded IDs so each
 * caller keeps its own table-specific type without widening to a plain string or casting.
 */
export type LobbyRemovalRequest = Omit<LobbyRequest, "intentId"> & {
  intentId: Id<"callShutdownIntents"> | Id<"handoffClosureIntents">;
};

const maxAttempts = 5;
const leaseMs = 30_000;
const timeoutMs = 5_000;
const batchSize = 25;
const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const processShutdown = makeFunctionReference<"action", ShutdownArgs>("callShutdown:process");

export function scheduleCallShutdown(ctx: MutationCtx, intentId: Intent["_id"], timestamp: number) {
  return ctx.scheduler.runAt(timestamp, processShutdown, { intentId });
}

export function hasCanonicalLobby(
  call: Call,
  lobby: Pick<Lobby, "authorityRevision" | "roomName" | "roomSid">,
) {
  return (
    Number.isSafeInteger(lobby.authorityRevision) &&
    lobby.authorityRevision > 0 &&
    lobby.roomName ===
      adultLobbyRoomName({ ...call, authorityRevision: lobby.authorityRevision }) &&
    opaqueId.test(lobby.roomSid)
  );
}

function lobbyIdentity(
  role: "remote" | "nearby",
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
) {
  return `${role}-${adultId}-${deviceId}`;
}

function boundLobbyParticipants(call: Call, lobby: Lobby) {
  const nearbyDeviceId = call.recipientDeviceId;
  return (
    nearbyDeviceId !== undefined &&
    call.callerAdultId !== call.recipientAdultId &&
    call.callerDeviceId !== nearbyDeviceId &&
    lobby.remote.adultId === call.callerAdultId &&
    lobby.remote.deviceId === call.callerDeviceId &&
    lobby.remote.identity === lobbyIdentity("remote", call.callerAdultId, call.callerDeviceId) &&
    lobby.nearby.adultId === call.recipientAdultId &&
    lobby.nearby.deviceId === nearbyDeviceId &&
    lobby.nearby.identity === lobbyIdentity("nearby", call.recipientAdultId, nearbyDeviceId)
  );
}

export async function matchesMemberLoss(
  ctx: Pick<QueryCtx, "db">,
  scope: Pick<Call, "familyId" | "profileId">,
  loss: MemberLossBinding,
) {
  const assignment = await ctx.db.get(loss.assignmentId);
  if (
    assignment?.familyId !== scope.familyId ||
    assignment.profileId !== scope.profileId ||
    assignment.status !== "revoked" ||
    assignment.revokedByUserId !== loss.actorUserId ||
    assignment.revokedAt !== loss.revokedAt ||
    assignment.updatedAt !== loss.revokedAt
  )
    return false;
  const member = await ctx.db.get(assignment.memberId);
  return (
    member?.familyId === scope.familyId &&
    member.adultUserId === loss.memberUserId &&
    member.role === "approved_adult"
  );
}

export function memberWasParticipant(call: Call, loss: MemberLossBinding) {
  return call.callerAdultId === loss.memberUserId || call.recipientAdultId === loss.memberUserId;
}

export async function scheduleMemberLobbyShutdown(
  ctx: MutationCtx,
  call: Call,
  memberLoss: MemberLossBinding,
  stopRecording: boolean,
) {
  const lobby = call.adultLobby;
  if (!lobby) return;
  const handoffs = await handoffForCall(ctx, call._id);
  const handoff = handoffs[0] ?? null;
  const roomRevision = call.authorityRevision - (handoff ? 1 : 0);
  if (
    handoffs.length > 1 ||
    lobby.authorityRevision !== roomRevision ||
    !hasCanonicalLobby(call, lobby) ||
    !boundLobbyParticipants(call, lobby) ||
    !consistentHandoff(handoff, call, roomRevision, memberLoss.revokedAt)
  )
    throw new Error("member_loss_lobby_binding_invalid");
  const intentId = await ctx.db.insert("callShutdownIntents", {
    callId: call._id,
    chapterId: call.chapterId,
    memberLoss,
    authorityRevision: call.authorityRevision + 1,
    lobbyRoom: { roomName: lobby.roomName, roomSid: lobby.roomSid },
    stopRecording,
    status: "PENDING",
    attempt: 0,
    notBefore: memberLoss.revokedAt,
    createdAt: memberLoss.revokedAt,
    updatedAt: memberLoss.revokedAt,
  });
  await scheduleCallShutdown(ctx, intentId, memberLoss.revokedAt);
}

function exitActorMatches(
  call: Call,
  exit: Pick<PreactiveExit, "command" | "actorAdultId" | "actorDeviceId">,
) {
  const caller =
    exit.actorAdultId === call.callerAdultId && exit.actorDeviceId === call.callerDeviceId;
  if (exit.command === "cancel" || exit.command === "fail") return caller;
  return (
    caller ||
    (call.recipientDeviceId !== undefined &&
      exit.actorAdultId === call.recipientAdultId &&
      exit.actorDeviceId === call.recipientDeviceId)
  );
}

function expectedTerminalStatus(command: TerminalExitCommand): TerminalExitBinding["status"] {
  return command === "fail" ? "FAILED" : "CANCELLED";
}

function terminalExitBinding(call: Call, exit: PreactiveExit): TerminalExitBinding | null {
  if (
    exit.status !== expectedTerminalStatus(exit.command) ||
    exit.version !== call.version + 1 ||
    exit.authorityRevision !== call.authorityRevision + 1 ||
    !exitActorMatches(call, exit)
  ) {
    return null;
  }
  return {
    status: exit.status,
    version: exit.version,
    command: exit.command,
    actorAdultId: exit.actorAdultId,
    actorDeviceId: exit.actorDeviceId,
  };
}

function terminalExitMatches(
  call: Call,
  exit: TerminalExitBinding,
  authorityRevision: number,
): boolean {
  return (
    exit.status === expectedTerminalStatus(exit.command) &&
    exit.version === call.version &&
    authorityRevision === call.authorityRevision &&
    exitActorMatches(call, exit)
  );
}

function consistentHandoff(
  handoff: Handoff | null,
  call: Call,
  roomRevision: number,
  deadline: number,
) {
  if (!handoff) return true;
  return (
    handoff.status === "COMMITTED" &&
    handoff.callId === call._id &&
    handoff.chapterId === call.chapterId &&
    handoff.familyId === call.familyId &&
    handoff.profileId === call.profileId &&
    handoff.remoteAdultId === call.callerAdultId &&
    handoff.nearbyAdultId === call.recipientAdultId &&
    handoff.supervisorDeviceId === call.recipientDeviceId &&
    handoff.consentGrantId === call.consentGrantId &&
    handoff.consentGrantVersion === call.consentGrantVersion &&
    handoff.authorityRevision === roomRevision &&
    handoff.committedAt <= deadline
  );
}

async function handoffForCall(ctx: MutationCtx, callId: Id<"callSessions">) {
  return ctx.db
    .query("recordingHandoffs")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(2);
}

function shutdownsForCall(ctx: MutationCtx, callId: Call["_id"]) {
  return ctx.db
    .query("callShutdownIntents")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(2);
}

function hasOtherShutdownAuthority(intent: Intent) {
  return Boolean(intent.consentAuthorityLossId || intent.memberLoss || intent.terminalExit);
}

/** Queue lobby removal inside the transaction that archives the profile and fences the call. */
export async function scheduleProfileLobbyShutdown(
  ctx: MutationCtx,
  original: Call,
  profileDeletionJobId: Id<"profileDeletionJobs">,
  now: number,
) {
  if (!original.adultLobby) return;

  const [call, chapter, handoffs, intents] = await Promise.all([
    ctx.db.get(original._id),
    ctx.db.get(original.chapterId),
    handoffForCall(ctx, original._id),
    shutdownsForCall(ctx, original._id),
  ]);
  const lobby = call?.adultLobby;
  const handoff = handoffs[0] ?? null;
  const invalid = () => new Error("profile_deletion_lobby_binding_invalid");
  if (
    !call?.open ||
    !lobby ||
    call.version !== original.version ||
    call.authorityRevision !== original.authorityRevision ||
    call.chapterId !== original.chapterId ||
    call.familyId !== original.familyId ||
    call.profileId !== original.profileId ||
    lobby.roomSid !== original.adultLobby.roomSid ||
    lobby.roomName !== original.adultLobby.roomName ||
    chapter?.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    (call.environment !== "development" && call.environment !== "test") ||
    process.env.APP_ENV !== call.environment ||
    !Number.isSafeInteger(call.version + 1) ||
    !Number.isSafeInteger(call.authorityRevision + 1) ||
    handoffs.length > 1 ||
    (handoff
      ? !["HANDOFF_CONFIRMED", "ACTIVE", "RECONNECTING"].includes(call.status)
      : !["JOINING", "ADULT_LOBBY", "ADULT_VERIFIED"].includes(call.status)) ||
    lobby.authorityRevision !== call.authorityRevision - (handoff ? 1 : 0) ||
    !hasCanonicalLobby(call, lobby) ||
    !boundLobbyParticipants(call, lobby) ||
    !consistentHandoff(handoff, call, lobby.authorityRevision, now) ||
    !(await matchesProfileDeletion(ctx, call, profileDeletionJobId, now))
  ) {
    throw invalid();
  }

  const authorityRevision = call.authorityRevision + 1;
  const [existing] = intents;
  if (existing) {
    if (
      intents.length === 1 &&
      existing.status === "PENDING" &&
      existing.profileDeletionJobId === profileDeletionJobId &&
      !hasOtherShutdownAuthority(existing) &&
      !existing.stopRecording &&
      existing.chapterId === call.chapterId &&
      existing.authorityRevision === authorityRevision &&
      existing.createdAt === now &&
      existing.lobbyRoom?.roomName === lobby.roomName &&
      existing.lobbyRoom.roomSid === lobby.roomSid
    ) {
      return;
    }
    throw invalid();
  }

  const intentId = await ctx.db.insert("callShutdownIntents", {
    callId: call._id,
    chapterId: call.chapterId,
    profileDeletionJobId,
    authorityRevision,
    lobbyRoom: { roomName: lobby.roomName, roomSid: lobby.roomSid },
    stopRecording: false,
    status: "PENDING",
    attempt: 0,
    notBefore: now,
    createdAt: now,
    updatedAt: now,
  });
  await scheduleCallShutdown(ctx, intentId, now);
}

/**
 * Atomically pairs the terminal pre-active call close with a fenced lobby-removal intent.
 *
 * The binding is strictly separate from a consent-authority loss: it names the exact terminal
 * status, version, actor pair and originating lobby revision. The intent is written in the same
 * transaction that clears `adultLobby`, so the room can never be lost between those two states.
 */
export async function schedulePreactiveLobbyShutdown(
  ctx: MutationCtx,
  call: Call,
  exit: PreactiveExit,
  timestamp: number,
): Promise<Id<"callShutdownIntents"> | null> {
  const lobby = call.adultLobby;
  if (!lobby) return null;
  const terminalExit = terminalExitBinding(call, exit);
  if (!terminalExit) throw new Error("invalid preactive lobby exit binding");
  const handoffs = await handoffForCall(ctx, call._id);
  const handoff = handoffs.length === 1 ? handoffs[0] : null;
  const roomRevision = exit.authorityRevision - (handoff ? 2 : 1);
  const valid =
    handoffs.length <= 1 &&
    (handoff ? call.status === "HANDOFF_CONFIRMED" : call.status !== "HANDOFF_CONFIRMED") &&
    roomRevision >= 1 &&
    lobby.authorityRevision === roomRevision &&
    lobby.roomName === adultLobbyRoomName({ ...call, authorityRevision: roomRevision }) &&
    opaqueId.test(lobby.roomSid) &&
    boundLobbyParticipants(call, lobby) &&
    consistentHandoff(handoff, call, roomRevision, timestamp);
  const intentId = await ctx.db.insert("callShutdownIntents", {
    callId: call._id,
    chapterId: call.chapterId,
    terminalExit,
    authorityRevision: exit.authorityRevision,
    lobbyRoom: { roomName: lobby.roomName, roomSid: lobby.roomSid },
    stopRecording: false,
    status: valid ? "PENDING" : "DEAD_LETTER",
    attempt: 0,
    notBefore: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  if (valid) await scheduleCallShutdown(ctx, intentId, timestamp);
  return intentId;
}

async function resolveTerminalBinding(
  ctx: MutationCtx,
  intent: Intent,
  exit: TerminalExitBinding,
): Promise<{ call: Call; effects: ShutdownEffects } | null> {
  const [call, chapter, handoffs] = await Promise.all([
    ctx.db.get(intent.callId),
    ctx.db.get(intent.chapterId),
    handoffForCall(ctx, intent.callId),
  ]);
  const lobby = intent.lobbyRoom;
  if (
    !call ||
    call.open ||
    call.status !== exit.status ||
    call.version !== exit.version ||
    call.authorityRevision !== intent.authorityRevision ||
    call.chapterId !== intent.chapterId ||
    call.adultLobby !== undefined ||
    intent.stopRecording ||
    (call.environment !== "development" && call.environment !== "test") ||
    process.env.APP_ENV !== call.environment ||
    !lobby ||
    chapter?.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    handoffs.length > 1 ||
    !terminalExitMatches(call, exit, intent.authorityRevision)
  ) {
    return null;
  }
  const handoff = handoffs[0] ?? null;
  // A committed handoff advanced authority once while the room kept its original revision. Every
  // voluntary or infrastructure exit advances authority once more, so the only valid gaps are one
  // (no handoff) and two (handoff committed before the exit).
  const roomRevision = call.authorityRevision - (handoff ? 2 : 1);
  if (
    roomRevision < 1 ||
    !opaqueId.test(lobby.roomName) ||
    !opaqueId.test(lobby.roomSid) ||
    lobby.roomName !== adultLobbyRoomName({ ...call, authorityRevision: roomRevision }) ||
    !consistentHandoff(handoff, call, roomRevision, intent.createdAt)
  ) {
    return null;
  }
  return {
    call,
    effects: {
      lobby: {
        intentId: intent._id,
        callId: call._id,
        environment: call.environment,
        authorityRevision: call.authorityRevision,
        ...lobby,
      },
    },
  };
}

async function resolveMemberLobbyBinding(
  ctx: MutationCtx,
  intent: Intent,
  loss: MemberLossBinding,
): Promise<{ call: Call; effects: ShutdownEffects } | null> {
  const [call, chapter, handoffs] = await Promise.all([
    ctx.db.get(intent.callId),
    ctx.db.get(intent.chapterId),
    handoffForCall(ctx, intent.callId),
  ]);
  const lobby = intent.lobbyRoom;
  if (
    !call ||
    !lobby ||
    call.adultLobby ||
    call.chapterId !== intent.chapterId ||
    chapter?.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    !Number.isSafeInteger(call.authorityRevision) ||
    call.authorityRevision < intent.authorityRevision ||
    (intent.stopRecording
      ? !(call.open ? call.status === "ENDING" : call.status === "ENDED")
      : call.open || call.status !== "CANCELLED") ||
    (call.environment !== "development" && call.environment !== "test") ||
    process.env.APP_ENV !== call.environment ||
    intent.createdAt !== loss.revokedAt ||
    handoffs.length > 1 ||
    !memberWasParticipant(call, loss) ||
    !(await matchesMemberLoss(ctx, call, loss))
  )
    return null;

  const handoff = handoffs[0] ?? null;
  const roomRevision = intent.authorityRevision - (handoff ? 2 : 1);
  if (
    !Number.isSafeInteger(roomRevision) ||
    roomRevision < 1 ||
    !consistentHandoff(handoff, call, roomRevision, intent.createdAt) ||
    lobby.roomName !== adultLobbyRoomName({ ...call, authorityRevision: roomRevision }) ||
    ![intent._id, call._id, lobby.roomName, lobby.roomSid].every((id) => opaqueId.test(id))
  )
    return null;

  return {
    call,
    effects: {
      lobby: {
        intentId: intent._id,
        callId: call._id,
        environment: call.environment,
        authorityRevision: intent.authorityRevision,
        ...lobby,
      },
    },
  };
}

async function resolveProfileLobbyBinding(
  ctx: MutationCtx,
  intent: Intent,
  profileDeletionJobId: Id<"profileDeletionJobs">,
): Promise<{ call: Call; effects: ShutdownEffects } | null> {
  if (hasOtherShutdownAuthority(intent) || intent.stopRecording || !intent.lobbyRoom) return null;

  const [call, chapter, handoffs, intents] = await Promise.all([
    ctx.db.get(intent.callId),
    ctx.db.get(intent.chapterId),
    handoffForCall(ctx, intent.callId),
    shutdownsForCall(ctx, intent.callId),
  ]);
  const lobby = intent.lobbyRoom;
  if (
    !call ||
    call.adultLobby ||
    (call.open ? call.status !== "ENDING" : !["CANCELLED", "ENDED"].includes(call.status)) ||
    call.chapterId !== intent.chapterId ||
    chapter?.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    (call.environment !== "development" && call.environment !== "test") ||
    process.env.APP_ENV !== call.environment ||
    call.authorityRevision !== intent.authorityRevision ||
    intents.length !== 1 ||
    intents[0]._id !== intent._id ||
    handoffs.length > 1 ||
    !(await matchesProfileDeletion(ctx, call, profileDeletionJobId, intent.createdAt))
  ) {
    return null;
  }

  const handoff = handoffs[0] ?? null;
  const roomRevision = intent.authorityRevision - (handoff ? 2 : 1);
  if (
    !hasCanonicalLobby(call, { ...lobby, authorityRevision: roomRevision }) ||
    !consistentHandoff(handoff, call, roomRevision, intent.createdAt) ||
    ![intent._id, call._id, lobby.roomName].every((id) => opaqueId.test(id))
  ) {
    return null;
  }

  return {
    call,
    effects: {
      lobby: {
        intentId: intent._id,
        callId: call._id,
        environment: call.environment,
        authorityRevision: intent.authorityRevision,
        ...lobby,
      },
    },
  };
}

async function resolveBinding(ctx: MutationCtx, intent: Intent) {
  if (intent.profileDeletionJobId) {
    return resolveProfileLobbyBinding(ctx, intent, intent.profileDeletionJobId);
  }
  if (intent.memberLoss) {
    if (intent.terminalExit || intent.consentAuthorityLossId) return null;
    return resolveMemberLobbyBinding(ctx, intent, intent.memberLoss);
  }
  if (intent.terminalExit) return resolveTerminalBinding(ctx, intent, intent.terminalExit);
  const { consentAuthorityLossId } = intent;
  if (!consentAuthorityLossId) return null;
  const [call, chapter, loss] = await Promise.all([
    ctx.db.get(intent.callId),
    ctx.db.get(intent.chapterId),
    ctx.db.get(consentAuthorityLossId),
  ]);
  if (
    !call?.open ||
    call.status !== "ENDING" ||
    call.adultLobby ||
    !Number.isSafeInteger(intent.authorityRevision) ||
    call.authorityRevision !== intent.authorityRevision ||
    (call.environment !== "development" && call.environment !== "test") ||
    process.env.APP_ENV !== call.environment ||
    call.chapterId !== intent.chapterId ||
    chapter?.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    loss?.familyId !== call.familyId ||
    loss.profileId !== call.profileId ||
    loss.slotId !== undefined ||
    loss.grantId !== call.consentGrantId ||
    loss.grantVersion !== call.consentGrantVersion + 1 ||
    loss.createdAt !== intent.createdAt
  ) {
    return null;
  }
  const lobby = intent.lobbyRoom;
  if (!lobby) return { call, effects: { lobby: null } };

  // Handoff advances authority once while leaving the original lobby binding in place.
  const handoff = await ctx.db
    .query("recordingHandoffs")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .first();
  const roomRevision = call.authorityRevision - (handoff ? 2 : 1);
  if (
    roomRevision < 1 ||
    (handoff &&
      (handoff.status !== "COMMITTED" ||
        handoff.chapterId !== chapter._id ||
        handoff.familyId !== call.familyId ||
        handoff.profileId !== call.profileId ||
        handoff.consentGrantId !== call.consentGrantId ||
        handoff.consentGrantVersion !== call.consentGrantVersion ||
        handoff.authorityRevision !== roomRevision ||
        handoff.committedAt > loss.createdAt)) ||
    lobby.roomName !== adultLobbyRoomName({ ...call, authorityRevision: roomRevision }) ||
    ![intent._id, call._id, lobby.roomName, lobby.roomSid].every((id) => opaqueId.test(id))
  ) {
    return null;
  }

  return {
    call,
    effects: {
      lobby: {
        intentId: intent._id,
        callId: call._id,
        environment: call.environment,
        authorityRevision: call.authorityRevision,
        ...lobby,
      },
    },
  };
}

function terminate(
  ctx: MutationCtx,
  intent: Intent,
  now: number,
  status: "COMPLETED" | "DEAD_LETTER",
) {
  return ctx.db.patch(intent._id, {
    status,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    updatedAt: now,
  });
}

async function retry(ctx: MutationCtx, intent: Intent, now: number) {
  if (intent.attempt >= maxAttempts) return terminate(ctx, intent, now, "DEAD_LETTER");
  const notBefore = now + 1_000 * 2 ** (intent.attempt - 1);
  await ctx.db.patch(intent._id, {
    status: "PENDING",
    notBefore,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    updatedAt: now,
  });
  await scheduleCallShutdown(ctx, intent._id, notBefore);
}

export async function claimShutdown(ctx: MutationCtx, { intentId }: ShutdownArgs) {
  const now = Date.now();
  const intent = await ctx.db.get(intentId);
  if (!intent) return null;
  if (intent.status === "RUNNING" && (intent.leaseExpiresAt ?? 0) <= now) {
    await retry(ctx, intent, now);
    return null;
  }
  if (intent.status !== "PENDING" || intent.notBefore > now) return null;
  if (intent.attempt >= maxAttempts || !(await resolveBinding(ctx, intent))) {
    await terminate(ctx, intent, now, "DEAD_LETTER");
    return null;
  }
  const attempt = intent.attempt + 1;
  const leaseExpiresAt = now + leaseMs;
  await ctx.db.patch(intentId, {
    status: "RUNNING",
    attempt,
    leaseExpiresAt,
    heartbeatAt: now,
    updatedAt: now,
  });
  await scheduleCallShutdown(ctx, intentId, leaseExpiresAt);
  return { intentId, attempt };
}

async function heldLease(ctx: MutationCtx, { intentId, attempt }: ShutdownLease, now: number) {
  const intent = await ctx.db.get(intentId);
  return intent?.status === "RUNNING" &&
    intent.attempt === attempt &&
    (intent.leaseExpiresAt ?? 0) > now
    ? intent
    : null;
}

export async function heartbeatShutdown(
  ctx: MutationCtx,
  lease: ShutdownLease,
): Promise<ShutdownEffects | null> {
  const now = Date.now();
  const intent = await heldLease(ctx, lease, now);
  if (!intent) return null;
  const binding = await resolveBinding(ctx, intent);
  if (!binding) {
    await terminate(ctx, intent, now, "DEAD_LETTER");
    return null;
  }
  if (intent.heartbeatAt !== now) {
    const leaseExpiresAt = now + leaseMs;
    await ctx.db.patch(intent._id, { heartbeatAt: now, leaseExpiresAt, updatedAt: now });
    await scheduleCallShutdown(ctx, intent._id, leaseExpiresAt);
  }
  return binding.effects;
}

export async function settleShutdown(ctx: MutationCtx, result: ShutdownResult) {
  const now = Date.now();
  const intent = await heldLease(ctx, result, now);
  if (!intent) return;
  const binding = await resolveBinding(ctx, intent);
  if (!binding) return terminate(ctx, intent, now, "DEAD_LETTER");
  if (!result.roomAbsent) return retry(ctx, intent, now);
  // The initiating transaction fenced the call. Recorded calls close through finalization.
  if (intent.terminalExit || intent.memberLoss || intent.profileDeletionJobId) {
    return terminate(ctx, intent, now, "COMPLETED");
  }
  // This adapter supplies lobby evidence only. Recording still requires independent proof.
  if (intent.stopRecording) return terminate(ctx, intent, now, "DEAD_LETTER");

  const { call } = binding;
  await ctx.db.patch(call._id, {
    status: "ENDED",
    open: false,
    version: call.version + 1,
    updatedAt: now,
  });
  await terminate(ctx, intent, now, "COMPLETED");
}

export async function recoverShutdowns(ctx: MutationCtx) {
  const now = Date.now();
  const [pending, abandoned] = await Promise.all([
    ctx.db
      .query("callShutdownIntents")
      .withIndex("by_status_not_before", (q) => q.eq("status", "PENDING").lte("notBefore", now))
      .take(batchSize),
    ctx.db
      .query("callShutdownIntents")
      .withIndex("by_status_lease", (q) => q.eq("status", "RUNNING").lte("leaseExpiresAt", now))
      .take(batchSize),
  ]);
  for (const intent of abandoned) await retry(ctx, intent, now);
  for (const intent of pending) await scheduleCallShutdown(ctx, intent._id, now);
}

async function confirmsRoomAbsence(response: Response) {
  if (!response.body) return false;
  if (response.status !== 200 || response.redirected) {
    void response.body.cancel().catch(() => {});
    return false;
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(256);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) return false;
      bytes.set(value, size);
      size += value.length;
    }
    const body: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
    );
    return (
      typeof body === "object" &&
      body !== null &&
      Object.keys(body).length === 2 &&
      "ok" in body &&
      body.ok === true &&
      "roomAbsent" in body &&
      body.roomAbsent === true
    );
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export async function removeLobby(lobby: LobbyRemovalRequest) {
  if (process.env.APP_ENV !== lobby.environment) return false;
  const origin = process.env.STORYTIME_WEB_ORIGIN;
  const secret = process.env.STORYTIME_LOBBY_SHUTDOWN_SECRET;
  if (!origin || !secret || !/^[!-~]{32,256}$/.test(secret)) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin.replace(/\/$/, "")) return false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
        controller.abort();
      }, timeoutMs);
    });
    try {
      const confirmation = fetch(new URL("/api/internal/lobby-shutdown", url), {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify(lobby),
        redirect: "error",
        signal: controller.signal,
      }).then(confirmsRoomAbsence);
      return await Promise.race([confirmation, deadline]);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}
