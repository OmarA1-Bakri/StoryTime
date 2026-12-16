import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { adultLobbyRoomName } from "./adultLobby";
import {
  fenceChapterRoomPrepare,
  hasNeverAdmittedChapterRoomPrepare,
  hasUnresolvedChapterRoomPrepare,
} from "./chapterProvisionAdmission";
import { stopRecordingForLockedChild } from "./chapterRecording";
import {
  blockCallForChapterAuthorityLoss,
  enqueueChapterShutdownForCall,
  readCompletedChapterShutdown,
  readStoppedChapterTeardown,
} from "./chapterShutdown";

type Lock = Doc<"childModeLocks">;
type ReadContext = Pick<QueryCtx, "db">;
type Call = Doc<"callSessions">;
type Closure = Doc<"handoffClosureIntents">;

function validTime(value: number | undefined, from: number, now: number) {
  return value !== undefined && Number.isSafeInteger(value) && value >= from && value <= now;
}

async function readLockedCall(ctx: ReadContext, lock: Lock, now: number) {
  if (!validTime(lock.handedOffAt, 1, now)) return null;
  const call = await ctx.db.get(lock.callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== process.env.APP_ENV ||
    call.recipientAdultId !== lock.userId ||
    call.recipientDeviceId !== lock.deviceId
  ) {
    return null;
  }
  const [chapter, handoffs, recordings, provisions] = await Promise.all([
    ctx.db.get(call.chapterId),
    ctx.db
      .query("recordingHandoffs")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterRecordings")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
  ]);
  const handoff = handoffs[0];
  if (
    chapter?.schemaVersion !== 1 ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    handoffs.length !== 1 ||
    handoff.status !== "COMMITTED" ||
    handoff.chapterId !== call.chapterId ||
    handoff.familyId !== call.familyId ||
    handoff.profileId !== call.profileId ||
    handoff.remoteAdultId !== call.callerAdultId ||
    handoff.nearbyAdultId !== lock.userId ||
    handoff.supervisorDeviceId !== lock.deviceId ||
    handoff.consentGrantId !== call.consentGrantId ||
    handoff.consentGrantVersion !== call.consentGrantVersion ||
    handoff.committedAt !== lock.handedOffAt ||
    handoff.authorityRevision >= call.authorityRevision ||
    !handoff.callerConfirmed ||
    recordings.length > 1
  ) {
    return null;
  }
  return { call, chapter, handoff, recording: recordings[0], provisions };
}

async function lobbyExitConfirmed(ctx: ReadContext, call: Call, closure: Closure, now: number) {
  const intents = await ctx.db
    .query("callShutdownIntents")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  const intent = intents[0];
  return (
    intents.length === 1 &&
    intent.status === "COMPLETED" &&
    !intent.stopRecording &&
    intent.chapterId === call.chapterId &&
    intent.authorityRevision === call.authorityRevision &&
    intent.lobbyRoom?.roomName === closure.roomName &&
    intent.lobbyRoom.roomSid === closure.roomSid &&
    intent.attempt > 0 &&
    intent.leaseExpiresAt === undefined &&
    intent.heartbeatAt === undefined &&
    validTime(intent.createdAt, closure.createdAt, now) &&
    validTime(intent.updatedAt, intent.createdAt, now) &&
    (intent.terminalExit
      ? intent.terminalExit.status === call.status && intent.terminalExit.version === call.version
      : intent.consentAuthorityLossId !== undefined && call.status === "ENDED")
  );
}

async function readPreCaptureTeardown(
  ctx: ReadContext,
  scope: NonNullable<Awaited<ReturnType<typeof readLockedCall>>>,
  now: number,
) {
  const { call, chapter, handoff, provisions } = scope;
  if (
    chapter.status !== "DRAFT" &&
    chapter.status !== "CANCELLED" &&
    chapter.status !== "DELETING"
  ) {
    return false;
  }
  const [closures, media, shutdownIntents] = await Promise.all([
    ctx.db
      .query("handoffClosureIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterMedia")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterShutdownIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
  ]);
  const closure = closures[0];
  if (
    closures.length !== 1 ||
    closure.handoffId !== handoff._id ||
    closure.chapterId !== call.chapterId ||
    closure.originatingRevision !== handoff.authorityRevision ||
    closure.authorityRevision !== handoff.authorityRevision + 1 ||
    closure.callVersion >= call.version ||
    closure.createdAt !== handoff.committedAt ||
    closure.roomName !==
      adultLobbyRoomName({ ...call, authorityRevision: handoff.authorityRevision }) ||
    closure.supervisorIdentity !== `nearby-${handoff.nearbyAdultId}-${handoff.supervisorDeviceId}`
  ) {
    return false;
  }

  if (closure.status !== "COMPLETED") {
    // The room provisioning intent is created atomically with the completed handoff closure.
    // A separate exact lobby exit can settle a fenced handoff that never reached this transition.
    return (
      closure.roomAbsentConfirmedAt === undefined &&
      provisions.length === 0 &&
      media.length === 0 &&
      shutdownIntents.length === 0 &&
      (await lobbyExitConfirmed(ctx, call, closure, now))
    );
  }

  const provision = provisions[0];
  if (
    !validTime(closure.roomAbsentConfirmedAt, closure.createdAt, now) ||
    !provision ||
    provision.closureIntentId !== closure._id ||
    provision.handoffId !== handoff._id ||
    provision.chapterId !== call.chapterId ||
    provision.callVersion !== closure.callVersion ||
    provision.authorityRevision !== closure.authorityRevision ||
    provision.handoffRevision !== closure.originatingRevision ||
    provision.supervisorIdentity !== closure.supervisorIdentity ||
    provision.environment !== call.environment ||
    provision.consentGrantVersion !== handoff.consentGrantVersion
  ) {
    return false;
  }
  if (provision.status === "COMPLETED") {
    const shutdown = await readCompletedChapterShutdown(ctx, call._id);
    return (
      shutdown !== null &&
      !shutdown.recordingMayExist &&
      provision.completedAt !== undefined &&
      validTime(shutdown.roomAbsentConfirmedAt, provision.completedAt, now)
    );
  }

  if (media.length > 1 || shutdownIntents.length !== 0) return false;
  const prepared = media[0];
  if (provision.operation === "prepare") {
    return (
      hasNeverAdmittedChapterRoomPrepare(provision) &&
      (provision.status === "DEAD_LETTER" ||
        (provision.status === "PENDING" && provision.attempt === 0)) &&
      provision.leaseExpiresAt === undefined &&
      provision.heartbeatAt === undefined &&
      (!prepared ||
        (provision.roomGeneration !== undefined &&
          prepared.chapterId === provision.chapterId &&
          prepared.environment === provision.environment &&
          prepared.closureIntentId === provision.closureIntentId &&
          prepared.handoffId === provision.handoffId))
    );
  }
  return (
    provision.operation === "discard" &&
    provision.status === "DEAD_LETTER" &&
    provision.roomSid !== undefined &&
    provision.fenceReason !== undefined &&
    provision.leaseExpiresAt === undefined &&
    provision.heartbeatAt === undefined &&
    (!prepared ||
      (prepared.chapterId === call.chapterId &&
        prepared.environment === provision.environment &&
        prepared.closureIntentId === provision.closureIntentId &&
        prepared.handoffId === provision.handoffId &&
        prepared.chapterRoomName === provision.chapterRoomName &&
        prepared.remoteParticipantId === provision.remoteParticipantId &&
        prepared.childParticipantId === provision.childParticipantId &&
        prepared.supervisorIdentity === provision.supervisorParticipantId)) &&
    validTime(provision.reconciledAt, provision.createdAt, now)
  );
}

export async function readChildModeTerminalEvidence(
  ctx: ReadContext,
  lock: Lock,
  now = Date.now(),
) {
  if (lock.terminalAt !== undefined) return validTime(lock.terminalAt, lock.handedOffAt, now);

  const scope = await readLockedCall(ctx, lock, now);
  if (!scope || scope.call.open) return false;
  const { call, recording, provisions } = scope;
  if (call.status !== "ENDED" && call.status !== "CANCELLED" && call.status !== "FAILED")
    return false;
  if (provisions.length > 1 || provisions.some(hasUnresolvedChapterRoomPrepare)) return false;
  if (!recording) return readPreCaptureTeardown(ctx, scope, now);

  return (
    call.status === "ENDED" &&
    recording.startedAt >= lock.handedOffAt &&
    (await readStoppedChapterTeardown(ctx, call, recording, now)) !== null
  );
}

// The purge transaction preserves just the qualifying time on the existing session lock.
// It neither releases the lock nor makes the deletion contingent on adult-return eligibility.
export async function preserveChildModeTerminalEvidence(
  ctx: Pick<MutationCtx, "db">,
  callId: Call["_id"],
  now: number,
) {
  const locks = await ctx.db
    .query("childModeLocks")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(2);
  const lock = locks[0];
  if (locks.length !== 1 || lock.releasedAt !== undefined || lock.terminalAt !== undefined) return;
  if (await readChildModeTerminalEvidence(ctx, lock, now)) {
    await ctx.db.patch(lock._id, { terminalAt: now });
  }
}

/** Idempotently fence the exact pre-capture handoff selected by the authenticated lock resolver. */
export async function requestChildModeStop(ctx: MutationCtx, lock: Lock, now = Date.now()) {
  if (lock.terminalAt !== undefined) return validTime(lock.terminalAt, lock.handedOffAt, now);
  const scope = await readLockedCall(ctx, lock, now);
  if (!scope || scope.recording) return false;
  return stopBeforeCapture(ctx, scope, lock, now);
}

/** The authenticated child-mode lock grants only a stop on its exact committed handoff. */
export async function requestLockedChildSafetyStop(ctx: MutationCtx, lock: Lock, now = Date.now()) {
  if (lock.terminalAt !== undefined) return validTime(lock.terminalAt, lock.handedOffAt, now);
  const scope = await readLockedCall(ctx, lock, now);
  if (!scope) return false;
  const { call, recording } = scope;
  if (!recording) return stopBeforeCapture(ctx, scope, lock, now);
  if (!call.open) return readChildModeTerminalEvidence(ctx, lock, now);
  if (!validTime(recording.startedAt, lock.handedOffAt, now)) return false;
  return stopRecordingForLockedChild(ctx, recording, now, {
    adultId: lock.userId,
    deviceId: lock.deviceId,
  });
}

async function stopBeforeCapture(
  ctx: MutationCtx,
  scope: NonNullable<Awaited<ReturnType<typeof readLockedCall>>>,
  lock: Lock,
  now: number,
) {
  const { call, chapter, handoff, provisions } = scope;
  if (!call.open)
    return call.status === "CANCELLED" || call.status === "FAILED" || call.status === "ENDED";
  if (
    call.status !== "HANDOFF_CONFIRMED" ||
    chapter.status !== "DRAFT" ||
    call.authorityRevision !== handoff.authorityRevision + 1
  ) {
    return false;
  }

  const actor = { adultId: lock.userId, deviceId: lock.deviceId };
  await enqueueChapterShutdownForCall(
    ctx,
    call,
    "cancel",
    actor,
    call.version + 1,
    call.authorityRevision + 1,
    now,
  );
  const provision = provisions[0];
  if (
    provisions.length === 1 &&
    provision.chapterId === chapter._id &&
    provision.handoffId === handoff._id &&
    provision.environment === call.environment
  ) {
    await fenceChapterRoomPrepare(ctx, provision, now);
  }
  await blockCallForChapterAuthorityLoss(ctx, call, actor, now);
  return true;
}
