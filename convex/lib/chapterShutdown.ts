import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  hasCanonicalLobby,
  matchesMemberLoss,
  memberWasParticipant,
  schedulePreactiveLobbyShutdown,
  type MemberLossBinding,
} from "./callShutdown";
import { hasChapterDeletion, hasLiveChapterCredit } from "./chapterCredits";
import { matchesProfileDeletion } from "./profileDeletionBinding";

/**
 * Durable teardown of exactly one completed, verified chapter room.
 *
 * Provisioning has an owner only for the room it is still creating. Once `chapterProvisionIntents`
 * records `COMPLETED`, no later transition used to remove that provider room: cancelling or failing
 * the call, losing consent, or revoking a bound device left the exact room behind and recorded only
 * lobby cleanup. This module owns that teardown.
 *
 * Every path is exact and durable:
 * - the binding is derived from the persisted provision/media/handoff/closure chain, never from a
 *   caller, provider body, room name lookup, or current authority;
 * - the blocking transition and the intent insert share one Convex transaction;
 * - work is leased, attempt-fenced, bounded, heartbeated and recovered by cron;
 * - only a provider response confirming the exact room SID absent sets `roomAbsentConfirmedAt`;
 * - a timeout, expired lease, terminal state, wrong SID, 409 or dead letter is never absence;
 * - room absence is separate evidence from recording state. Completion never claims recording
 *   stopped, and `recordingMayExist` is retained for independent reconciliation.
 */

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Closure = Doc<"handoffClosureIntents">;
type Handoff = Doc<"recordingHandoffs">;
type Intent = Doc<"chapterShutdownIntents">;
type Media = Doc<"chapterMedia">;
type Provision = Doc<"chapterProvisionIntents">;
type ReadContext = Pick<QueryCtx, "db">;

export type ChapterShutdownArgs = { intentId: Id<"chapterShutdownIntents"> };
export type ChapterShutdownLease = ChapterShutdownArgs & { attempt: number };
export type ChapterShutdownTrigger = Intent["authorityLoss"]["reason"];
export type ChapterShutdownActor = {
  adultId?: Id<"users">;
  deviceId?: Id<"trustedDevices">;
  consentAuthorityLossId?: Id<"consentAuthorityLosses">;
  revokedDeviceId?: Id<"trustedDevices">;
  memberLoss?: MemberLossBinding;
  profileDeletionJobId?: Id<"profileDeletionJobs">;
};
export type ChapterRoomShutdownBinding = {
  provisionIntentId: Id<"chapterProvisionIntents">;
  closureIntentId: Id<"handoffClosureIntents">;
  callId: Id<"callSessions">;
  chapterId: Id<"chapters">;
  handoffId: Id<"recordingHandoffs">;
  environment: "development" | "test";
  chapterRoomName: string;
  roomSid: string;
  remoteParticipantId: string;
  childParticipantId: string;
  supervisorParticipantId: string;
  handoffRevision: number;
  provisionedCallVersion: number;
  provisionedAuthorityRevision: number;
  recordingMayExist: boolean;
};
export type ResolvedChapterRoomShutdown = {
  binding: ChapterRoomShutdownBinding;
  call: Call;
  chapter: Chapter;
  media: Media;
  handoff: Handoff;
  closure: Closure;
  provision: Provision;
};
export type ShutdownFailureReason = "invalid" | "conflict" | "unavailable";
export type ShutdownOutcome =
  { roomAbsent: true } | { roomAbsent: false; reason: ShutdownFailureReason };

export const chapterShutdownMaxAttempts = 5;
export const chapterShutdownLeaseMs = 30_000;
export const chapterShutdownTimeoutMs = 5_000;
export const chapterShutdownBatchSize = 25;

const maxResponseBytes = 2_048;
const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const serviceSecret = /^[!-~]{32,256}$/;
const canonicalChapterRoomName = /^st-chapter-(development|test)-[0-9a-f]{40}$/;
const remoteParticipantIdPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantIdPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantIdPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;

const processShutdown = makeFunctionReference<"action", ChapterShutdownArgs>(
  "chapterShutdown:process",
);

function schedule(ctx: MutationCtx, intentId: Id<"chapterShutdownIntents">, at: number) {
  return ctx.scheduler.runAt(at, processShutdown, { intentId });
}

const reconcileFinalization = makeFunctionReference<
  "mutation",
  {
    recordingId: Id<"chapterRecordings">;
  }
>("chapterFinalization:reconcile");

export function scheduleChapterFinalization(
  ctx: MutationCtx,
  recordingId: Id<"chapterRecordings">,
  at: number,
) {
  return ctx.scheduler.runAt(at, reconcileFinalization, { recordingId });
}

export async function wakeChapterFinalization(
  ctx: MutationCtx,
  recordingId: Id<"chapterRecordings">,
  at: number,
) {
  const recording = await ctx.db.get(recordingId);
  if (!recording || recording.finalizationDueAt === null) return;
  if (recording.finalizationDueAt === undefined || recording.finalizationDueAt > at) {
    await ctx.db.patch(recordingId, { finalizationDueAt: at });
  }
  await scheduleChapterFinalization(ctx, recordingId, at);
}

function isCanonicalBinding(binding: ChapterRoomShutdownBinding) {
  return (
    (binding.environment === "development" || binding.environment === "test") &&
    Number.isSafeInteger(binding.handoffRevision) &&
    binding.handoffRevision >= 1 &&
    Number.isSafeInteger(binding.provisionedCallVersion) &&
    binding.provisionedCallVersion >= 1 &&
    Number.isSafeInteger(binding.provisionedAuthorityRevision) &&
    binding.provisionedAuthorityRevision >= 1 &&
    opaqueId.test(binding.roomSid) &&
    canonicalChapterRoomName.test(binding.chapterRoomName) &&
    binding.chapterRoomName.startsWith(`st-chapter-${binding.environment}-`) &&
    remoteParticipantIdPattern.test(binding.remoteParticipantId) &&
    childParticipantIdPattern.test(binding.childParticipantId) &&
    supervisorParticipantIdPattern.test(binding.supervisorParticipantId) &&
    binding.remoteParticipantId !== binding.childParticipantId &&
    binding.remoteParticipantId !== binding.supervisorParticipantId &&
    binding.childParticipantId !== binding.supervisorParticipantId
  );
}

function recordingMayExist(call: Call, chapter: Chapter): boolean {
  switch (chapter.status) {
    case "DRAFT":
    case "CANCELLED":
      return call.status === "ACTIVE" || call.status === "RECONNECTING";
    case "RECORDING_STARTING":
    case "SETUP_IN_PROGRESS":
    case "SEED_LOCKED":
    case "STORY_ACTIVE":
    case "CHECKPOINT":
    case "ENDING":
    case "PAUSING":
    case "FINALIZING":
    case "RECOVERING":
      return true;
    default:
      return call.status === "ACTIVE" || call.status === "RECONNECTING";
  }
}

/**
 * Derives the exact completed room binding from the persisted chain. Every dependency is required
 * and must agree with the provision record. The call may already be terminal, ENDING or ACTIVE:
 * this is retained teardown evidence, not a fresh authorization read.
 */
function deriveBinding(
  call: Call,
  chapter: Chapter,
  provision: Provision,
  closure: Closure,
  handoff: Handoff,
  media: Media,
): ResolvedChapterRoomShutdown | null {
  if (
    call.schemaVersion !== 1 ||
    chapter.schemaVersion !== 1 ||
    media.schemaVersion !== 1 ||
    provision.environment !== call.environment ||
    provision.callId !== call._id ||
    provision.chapterId !== call.chapterId ||
    provision.handoffId !== handoff._id ||
    provision.closureIntentId !== closure._id ||
    provision.status !== "COMPLETED" ||
    provision.operation !== "verify" ||
    provision.fenceReason !== undefined ||
    provision.reconciledAt !== undefined ||
    typeof provision.roomSid !== "string" ||
    typeof provision.chapterRoomName !== "string" ||
    typeof provision.remoteParticipantId !== "string" ||
    typeof provision.childParticipantId !== "string" ||
    typeof provision.supervisorParticipantId !== "string" ||
    typeof provision.completedAt !== "number" ||
    !Number.isSafeInteger(provision.completedAt) ||
    provision.handoffRevision + 1 !== provision.authorityRevision ||
    call.version < provision.callVersion ||
    call.authorityRevision < provision.authorityRevision ||
    call.chapterId !== chapter._id ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId ||
    call.callerAdultId === call.recipientAdultId ||
    call.recipientDeviceId === undefined ||
    call.callerDeviceId === call.recipientDeviceId ||
    closure.status !== "COMPLETED" ||
    typeof closure.roomAbsentConfirmedAt !== "number" ||
    closure.callId !== call._id ||
    closure.chapterId !== call.chapterId ||
    closure.handoffId !== handoff._id ||
    closure.callVersion !== provision.callVersion ||
    closure.authorityRevision !== provision.authorityRevision ||
    closure.originatingRevision !== provision.handoffRevision ||
    closure.supervisorIdentity !== provision.supervisorIdentity ||
    closure.createdAt !== handoff.committedAt ||
    closure.roomName !== media.lobbyRoomName ||
    closure.roomSid !== media.lobbyRoomSid ||
    handoff.schemaVersion !== 1 ||
    handoff.status !== "COMMITTED" ||
    handoff.version !== 1 ||
    handoff.callId !== call._id ||
    handoff.chapterId !== call.chapterId ||
    handoff.familyId !== call.familyId ||
    handoff.profileId !== call.profileId ||
    handoff.remoteAdultId !== call.callerAdultId ||
    handoff.nearbyAdultId !== call.recipientAdultId ||
    handoff.supervisorDeviceId !== call.recipientDeviceId ||
    handoff.consentGrantId !== call.consentGrantId ||
    handoff.consentGrantVersion !== call.consentGrantVersion ||
    handoff.consentGrantVersion !== provision.consentGrantVersion ||
    handoff.authorityRevision !== provision.handoffRevision ||
    handoff.committedAt > closure.roomAbsentConfirmedAt ||
    !handoff.callerConfirmed ||
    media.status !== "PREPARED" ||
    media.version !== 1 ||
    media.environment !== call.environment ||
    media.familyId !== call.familyId ||
    media.profileId !== call.profileId ||
    media.callId !== call._id ||
    media.chapterId !== call.chapterId ||
    media.handoffId !== handoff._id ||
    media.closureIntentId !== closure._id ||
    media.consentGrantId !== call.consentGrantId ||
    media.consentGrantVersion !== provision.consentGrantVersion ||
    media.callVersion !== provision.callVersion ||
    media.authorityRevision !== provision.handoffRevision ||
    media.supervisorIdentity !== provision.supervisorParticipantId ||
    media.supervisorDepartedAt !== closure.roomAbsentConfirmedAt ||
    media.preparedAt < media.supervisorDepartedAt ||
    provision.completedAt < closure.roomAbsentConfirmedAt ||
    provision.completedAt < media.preparedAt ||
    provision.completedAt > Date.now() ||
    media.chapterRoomName !== provision.chapterRoomName ||
    media.remoteParticipantId !== provision.remoteParticipantId ||
    media.childParticipantId !== provision.childParticipantId ||
    provision.supervisorIdentity !== provision.supervisorParticipantId
  ) {
    return null;
  }
  if (call.adultLobby !== undefined && !hasCanonicalLobby(call, call.adultLobby)) return null;
  const binding: ChapterRoomShutdownBinding = {
    provisionIntentId: provision._id,
    closureIntentId: closure._id,
    callId: call._id,
    chapterId: chapter._id,
    handoffId: handoff._id,
    environment: provision.environment,
    chapterRoomName: provision.chapterRoomName,
    roomSid: provision.roomSid,
    remoteParticipantId: provision.remoteParticipantId,
    childParticipantId: provision.childParticipantId,
    supervisorParticipantId: provision.supervisorParticipantId,
    handoffRevision: provision.handoffRevision,
    provisionedCallVersion: provision.callVersion,
    provisionedAuthorityRevision: provision.authorityRevision,
    recordingMayExist: recordingMayExist(call, chapter),
  };
  return isCanonicalBinding(binding)
    ? { binding, call, chapter, media, handoff, closure, provision }
    : null;
}

/** Resolves the exact binding for a call that may still be pre-entry or already blocked. */
export async function resolveChapterRoomShutdownBinding(
  ctx: MutationCtx,
  call: Call,
): Promise<ResolvedChapterRoomShutdown | null> {
  const [chapter, mediaRows, closures, handoffs, provisions] = await Promise.all([
    ctx.db.get(call.chapterId),
    ctx.db
      .query("chapterMedia")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .take(2),
    ctx.db
      .query("handoffClosureIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("recordingHandoffs")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .take(2),
  ]);
  if (
    !chapter ||
    mediaRows.length !== 1 ||
    closures.length !== 1 ||
    handoffs.length !== 1 ||
    provisions.length !== 1
  ) {
    return null;
  }
  return deriveBinding(call, chapter, provisions[0], closures[0], handoffs[0], mediaRows[0]);
}

function existingIntentForProvision(
  ctx: MutationCtx,
  provisionIntentId: Id<"chapterProvisionIntents">,
) {
  return ctx.db
    .query("chapterShutdownIntents")
    .withIndex("by_provision", (q) => q.eq("provisionIntentId", provisionIntentId))
    .take(2);
}

function hasMixedEvidence(loss: Intent["authorityLoss"]) {
  return (
    (loss.memberLoss !== undefined && loss.reason !== "membership") ||
    (loss.profileDeletionJobId !== undefined && loss.reason !== "profile_deletion") ||
    (loss.consentAuthorityLossId !== undefined && loss.reason !== "consent") ||
    (loss.revokedDeviceId !== undefined && loss.reason !== "device") ||
    ((loss.actorAdultId !== undefined || loss.actorDeviceId !== undefined) &&
      (loss.reason === "membership" ||
        loss.reason === "consent" ||
        loss.reason === "profile_deletion"))
  );
}

function matchesRoomBinding(
  binding: ChapterRoomShutdownBinding,
  expected: Omit<ChapterRoomShutdownBinding, "recordingMayExist">,
) {
  return (
    binding.provisionIntentId === expected.provisionIntentId &&
    binding.closureIntentId === expected.closureIntentId &&
    binding.callId === expected.callId &&
    binding.chapterId === expected.chapterId &&
    binding.handoffId === expected.handoffId &&
    binding.environment === expected.environment &&
    binding.chapterRoomName === expected.chapterRoomName &&
    binding.roomSid === expected.roomSid &&
    binding.remoteParticipantId === expected.remoteParticipantId &&
    binding.childParticipantId === expected.childParticipantId &&
    binding.supervisorParticipantId === expected.supervisorParticipantId &&
    binding.handoffRevision === expected.handoffRevision &&
    binding.provisionedCallVersion === expected.provisionedCallVersion &&
    binding.provisionedAuthorityRevision === expected.provisionedAuthorityRevision
  );
}

async function matchesProfileShutdown(
  ctx: ReadContext,
  { call, binding }: ResolvedChapterRoomShutdown,
  loss: Intent["authorityLoss"],
  timestamp: number,
  completed: boolean,
) {
  // Finalization may close an ENDING call after the room receipt, advancing only its call version.
  const ended = completed && !call.open && call.status === "ENDED";
  return (
    loss.profileDeletionJobId !== undefined &&
    (ended || (call.open ? call.status === "ENDING" : call.status === "CANCELLED")) &&
    Number.isSafeInteger(loss.callVersion) &&
    Number.isSafeInteger(loss.authorityRevision) &&
    loss.callVersion > binding.provisionedCallVersion &&
    loss.authorityRevision > binding.provisionedAuthorityRevision &&
    call.version === loss.callVersion + (ended ? 1 : 0) &&
    call.authorityRevision === loss.authorityRevision &&
    (await matchesProfileDeletion(ctx, call, loss.profileDeletionJobId, timestamp))
  );
}

/**
 * Inserts exactly one shutdown intent per completed provision. A repeated trigger is idempotent and
 * never replaces the original authority-loss evidence. A dead letter is deliberately not rearmed
 * here; recovery is an explicit, guarded operator action.
 */
export async function enqueueResolvedChapterShutdown(
  ctx: MutationCtx,
  resolved: ResolvedChapterRoomShutdown,
  trigger: ChapterShutdownTrigger,
  actor: ChapterShutdownActor,
  lossCallVersion: number,
  lossAuthorityRevision: number,
  timestamp: number,
): Promise<Id<"chapterShutdownIntents">> {
  const authorityLoss: Intent["authorityLoss"] = {
    reason: trigger,
    callVersion: lossCallVersion,
    authorityRevision: lossAuthorityRevision,
    ...(actor.adultId === undefined ? {} : { actorAdultId: actor.adultId }),
    ...(actor.deviceId === undefined ? {} : { actorDeviceId: actor.deviceId }),
    ...(actor.consentAuthorityLossId === undefined
      ? {}
      : { consentAuthorityLossId: actor.consentAuthorityLossId }),
    ...(actor.revokedDeviceId === undefined ? {} : { revokedDeviceId: actor.revokedDeviceId }),
    ...(actor.memberLoss === undefined ? {} : { memberLoss: actor.memberLoss }),
    ...(actor.profileDeletionJobId === undefined
      ? {}
      : { profileDeletionJobId: actor.profileDeletionJobId }),
  };
  if (hasMixedEvidence(authorityLoss)) throw new Error("mixed_chapter_shutdown_evidence");
  if (
    trigger === "membership" &&
    (!actor.memberLoss ||
      actor.memberLoss.revokedAt !== timestamp ||
      !memberWasParticipant(resolved.call, actor.memberLoss))
  )
    throw new Error("member_loss_chapter_binding_invalid");

  let recordingMayExist = resolved.binding.recordingMayExist;
  if (trigger === "profile_deletion") {
    const call = await ctx.db.get(resolved.call._id);
    const current = call && (await resolveChapterRoomShutdownBinding(ctx, call));
    if (!current || !matchesRoomBinding(current.binding, resolved.binding)) {
      throw new Error("profile_deletion_chapter_binding_invalid");
    }
    recordingMayExist = recordingMayExist || current.call.status === "ENDING";
    resolved = current;
  }
  const existing = await existingIntentForProvision(ctx, resolved.provision._id);
  if (existing.length > 1) {
    throw new Error("duplicate chapter shutdown intent");
  }
  if (
    trigger === "profile_deletion" &&
    !(await matchesProfileShutdown(
      ctx,
      resolved,
      authorityLoss,
      timestamp,
      existing[0]?.status === "COMPLETED",
    ))
  ) {
    throw new Error("profile_deletion_chapter_binding_invalid");
  }
  if (existing[0]) return existing[0]._id;

  const intentId = await ctx.db.insert("chapterShutdownIntents", {
    environment: resolved.binding.environment,
    provisionIntentId: resolved.provision._id,
    closureIntentId: resolved.closure._id,
    callId: resolved.call._id,
    chapterId: resolved.chapter._id,
    handoffId: resolved.handoff._id,
    chapterRoomName: resolved.binding.chapterRoomName,
    roomSid: resolved.binding.roomSid,
    remoteParticipantId: resolved.binding.remoteParticipantId,
    childParticipantId: resolved.binding.childParticipantId,
    supervisorParticipantId: resolved.binding.supervisorParticipantId,
    handoffRevision: resolved.binding.handoffRevision,
    provisionedCallVersion: resolved.binding.provisionedCallVersion,
    provisionedAuthorityRevision: resolved.binding.provisionedAuthorityRevision,
    authorityLoss,
    recordingMayExist,
    status: "PENDING",
    attempt: 0,
    recoveryCount: 0,
    notBefore: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await schedule(ctx, intentId, timestamp);
  await ctx.db.insert("auditLogs", {
    action: "chapter.room.shutdown_queued",
    targetType: "chapter_room_shutdown",
    targetId: intentId,
    metadata: {
      reason: trigger,
      callVersion: lossCallVersion,
      authorityRevision: lossAuthorityRevision,
      recordingMayExist,
    },
    createdAt: timestamp,
  });
  return intentId;
}

/**
 * Enqueues teardown for a call whose completed verified provision still exists. Returns null when
 * no completed provision exists, leaving incomplete provisioning to its own fenced discard path.
 */
export async function enqueueChapterShutdownForCall(
  ctx: MutationCtx,
  call: Call,
  trigger: ChapterShutdownTrigger,
  actor: ChapterShutdownActor,
  lossCallVersion: number,
  lossAuthorityRevision: number,
  timestamp: number,
): Promise<Id<"chapterShutdownIntents"> | null> {
  const resolved = await resolveChapterRoomShutdownBinding(ctx, call);
  if (!resolved) return null;
  return enqueueResolvedChapterShutdown(
    ctx,
    resolved,
    trigger,
    actor,
    lossCallVersion,
    lossAuthorityRevision,
    timestamp,
  );
}

/**
 * Blocks chapter access and pairs it with lobby cleanup in the same transaction. Only a call that
 * still grants pre-entry chapter access is transitioned; an ENDING or terminal call is already
 * blocked and is left to its existing teardown. The chapter remains DRAFT: room teardown is not a
 * legitimate chapter close.
 */
export async function blockCallForChapterAuthorityLoss(
  ctx: MutationCtx,
  call: Call,
  actor: ChapterShutdownActor,
  timestamp: number,
) {
  if (!call.open || call.status !== "HANDOFF_CONFIRMED") {
    return { version: call.version, authorityRevision: call.authorityRevision, blocked: false };
  }
  const version = call.version + 1;
  const authorityRevision = call.authorityRevision + 1;
  if (call.adultLobby) {
    if (!hasCanonicalLobby(call, call.adultLobby)) {
      throw new Error("invalid chapter shutdown lobby binding");
    }
    await schedulePreactiveLobbyShutdown(
      ctx,
      call,
      {
        status: "CANCELLED",
        version,
        authorityRevision,
        command: "leave",
        actorAdultId: actor.adultId ?? call.callerAdultId,
        actorDeviceId: actor.deviceId ?? call.callerDeviceId,
      },
      timestamp,
    );
  }
  await ctx.db.patch(call._id, {
    status: "CANCELLED",
    open: false,
    version,
    authorityRevision,
    adultLobby: undefined,
    updatedAt: timestamp,
  });
  return { version, authorityRevision, blocked: true };
}

async function resolveStoredShutdownBinding(
  ctx: ReadContext,
  intent: Intent,
): Promise<ResolvedChapterRoomShutdown | null> {
  const [provision, closure, handoff, call, chapter, media] = await Promise.all([
    ctx.db.get(intent.provisionIntentId),
    ctx.db.get(intent.closureIntentId),
    ctx.db.get(intent.handoffId),
    ctx.db.get(intent.callId),
    ctx.db.get(intent.chapterId),
    ctx.db
      .query("chapterMedia")
      .withIndex("by_chapter", (q) => q.eq("chapterId", intent.chapterId))
      .take(2),
  ]);
  if (!provision || !closure || !handoff || !call || !chapter || media.length !== 1) return null;
  const resolved = deriveBinding(call, chapter, provision, closure, handoff, media[0]);
  if (!resolved) return null;
  const loss = intent.authorityLoss;
  if (hasMixedEvidence(loss)) return null;
  if (loss.reason === "membership") {
    if (
      !loss.memberLoss ||
      (call.open
        ? call.status !== "ENDING"
        : call.status !== "CANCELLED" && call.status !== "ENDED") ||
      loss.memberLoss.revokedAt !== intent.createdAt ||
      !memberWasParticipant(call, loss.memberLoss) ||
      !(await matchesMemberLoss(ctx, call, loss.memberLoss))
    )
      return null;
  } else if (
    loss.reason === "profile_deletion" &&
    !(await matchesProfileShutdown(
      ctx,
      resolved,
      loss,
      intent.createdAt,
      intent.status === "COMPLETED",
    ))
  ) {
    return null;
  }
  return matchesRoomBinding(resolved.binding, intent) &&
    call.version >= loss.callVersion &&
    call.authorityRevision >= loss.authorityRevision
    ? resolved
    : null;
}

/** Read the exact persisted provider receipt. No current participant grant is required to close. */
export async function readCompletedChapterShutdown(ctx: ReadContext, callId: Id<"callSessions">) {
  const intents = await ctx.db
    .query("chapterShutdownIntents")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(2);
  const intent = intents[0];
  if (
    intents.length !== 1 ||
    intent.status !== "COMPLETED" ||
    intent.roomAbsentConfirmedAt === undefined ||
    !Number.isSafeInteger(intent.roomAbsentConfirmedAt) ||
    intent.roomAbsentConfirmedAt < intent.createdAt ||
    intent.completedAt !== intent.roomAbsentConfirmedAt ||
    intent.leaseExpiresAt !== undefined ||
    intent.heartbeatAt !== undefined ||
    !(await resolveStoredShutdownBinding(ctx, intent))
  ) {
    return null;
  }
  return { ...intent, roomAbsentConfirmedAt: intent.roomAbsentConfirmedAt };
}

/** Transport closure and storage verification are independent. */
export async function readStoppedChapterTeardown(
  ctx: ReadContext,
  call: Call,
  recording: Doc<"chapterRecordings">,
  now: number,
) {
  const { binding, startedAt, stopRequestedAt, stoppedAt, revocation } = recording;
  if (
    recording.schemaVersion !== 1 ||
    recording.phase !== "stopped" ||
    recording.callId !== call._id ||
    recording.chapterId !== call.chapterId ||
    binding.environment !== call.environment ||
    binding.callId !== call._id ||
    binding.chapterId !== call.chapterId ||
    !Number.isSafeInteger(startedAt) ||
    startedAt <= 0 ||
    stopRequestedAt === undefined ||
    !Number.isSafeInteger(stopRequestedAt) ||
    stopRequestedAt < startedAt ||
    stoppedAt === undefined ||
    !Number.isSafeInteger(stoppedAt) ||
    stoppedAt < stopRequestedAt ||
    stoppedAt > now ||
    recording.activation.status === "pending" ||
    recording.activation.status === "running" ||
    revocation?.status !== "confirmed" ||
    revocation.leaseUntil !== undefined ||
    revocation.confirmedAt === undefined ||
    !Number.isSafeInteger(revocation.confirmedAt) ||
    revocation.confirmedAt < stopRequestedAt ||
    revocation.confirmedAt > now
  ) {
    return null;
  }

  const [shutdown, openSegment] = await Promise.all([
    readCompletedChapterShutdown(ctx, call._id),
    ctx.db
      .query("chapterSegments")
      .withIndex("by_open", (q) => q.eq("recordingId", recording._id).eq("open", true))
      .first(),
  ]);
  if (
    !shutdown ||
    openSegment ||
    shutdown.roomAbsentConfirmedAt > now ||
    shutdown.authorityLoss.callVersion <= recording.startCallVersion ||
    shutdown.authorityLoss.authorityRevision <= recording.startAuthorityRevision ||
    binding.authorityRevision !== shutdown.handoffRevision ||
    binding.chapterRoomName !== shutdown.chapterRoomName ||
    binding.roomSid !== shutdown.roomSid ||
    binding.remoteParticipantId !== shutdown.remoteParticipantId ||
    binding.childParticipantId !== shutdown.childParticipantId ||
    binding.supervisorParticipantId !== shutdown.supervisorParticipantId
  ) {
    return null;
  }
  return { shutdownIntentId: shutdown._id, revocationRequestId: revocation.requestId, stoppedAt };
}

/**
 * Fresh authority for a room that has not yet been blocked. Used only to decide whether a missed
 * teardown is required and to reject shutting down a still-authorized room. It deliberately does
 * not repair, consume or advance anything.
 */
async function hasCurrentShutdownAuthority(ctx: MutationCtx, call: Call, timestamp: number) {
  if (process.env.APP_ENV !== call.environment) return false;
  const [caller, recipient, callerDevice, recipientDevice, chapter, grant, profile, family] =
    await Promise.all([
      ctx.db.get(call.callerAdultId),
      ctx.db.get(call.recipientAdultId),
      ctx.db.get(call.callerDeviceId),
      ctx.db.get(call.recipientDeviceId!),
      ctx.db.get(call.chapterId),
      ctx.db.get(call.consentGrantId),
      ctx.db.get(call.profileId),
      ctx.db.get(call.familyId),
    ]);
  if (
    !caller ||
    !recipient ||
    !callerDevice ||
    !recipientDevice ||
    !chapter ||
    !grant ||
    !profile ||
    !family
  ) {
    return false;
  }
  if (
    caller.authProvider !== "clerk" ||
    caller.status !== "active" ||
    caller.identityStatus === "disabled" ||
    caller.identityStatus === "deleted" ||
    recipient.authProvider !== "clerk" ||
    recipient.status !== "active" ||
    recipient.identityStatus === "disabled" ||
    recipient.identityStatus === "deleted" ||
    callerDevice.status !== "active" ||
    callerDevice.adultUserId !== call.callerAdultId ||
    callerDevice.environment !== call.environment ||
    recipientDevice.status !== "active" ||
    recipientDevice.adultUserId !== call.recipientAdultId ||
    recipientDevice.environment !== call.environment ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    chapter.status !== "DRAFT" ||
    grant.familyId !== call.familyId ||
    grant.profileId !== call.profileId ||
    grant.environment !== call.environment ||
    grant.version !== call.consentGrantVersion ||
    grant.status !== "VERIFIED" ||
    (grant.expiresAt !== null && grant.expiresAt <= timestamp) ||
    profile.familyId !== call.familyId ||
    profile.status !== "active" ||
    family.status !== "active" ||
    family.ownerUserId !== profile.ownerUserId
  ) {
    return false;
  }
  for (const status of ["requested", "processing"] as const) {
    const pending = await ctx.db
      .query("dataRemovalRequests")
      .withIndex("by_profile_status", (q) => q.eq("profileId", call.profileId).eq("status", status))
      .first();
    if (pending) return false;
  }
  if (await hasChapterDeletion(ctx, call, family.ownerUserId)) return false;

  return hasLiveChapterCredit(
    ctx,
    {
      familyId: call.familyId,
      profileId: call.profileId,
      ownerUserId: family.ownerUserId,
      environment: call.environment,
    },
    timestamp,
    call,
  );
}

function terminate(
  ctx: MutationCtx,
  intent: Intent,
  now: number,
  status: "COMPLETED" | "DEAD_LETTER",
  terminalReason?: Intent["terminalReason"],
  lastFailure?: Intent["lastFailure"],
) {
  return ctx.db.patch(intent._id, {
    status,
    terminalReason,
    lastFailure,
    roomAbsentConfirmedAt: status === "COMPLETED" ? now : undefined,
    completedAt: status === "COMPLETED" ? now : intent.completedAt,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    updatedAt: now,
  });
}

async function retry(ctx: MutationCtx, intent: Intent, now: number, reason: ShutdownFailureReason) {
  if (intent.attempt >= chapterShutdownMaxAttempts) {
    return terminate(ctx, intent, now, "DEAD_LETTER", "attempts_exhausted", reason);
  }
  const notBefore = now + 1_000 * 2 ** Math.max(0, intent.attempt - 1);
  await ctx.db.patch(intent._id, {
    status: "PENDING",
    notBefore,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    lastFailure: reason,
    updatedAt: now,
  });
  await schedule(ctx, intent._id, notBefore);
}

async function terminateInvalid(
  ctx: MutationCtx,
  intent: Intent,
  now: number,
  terminalReason: NonNullable<Intent["terminalReason"]>,
) {
  return terminate(ctx, intent, now, "DEAD_LETTER", terminalReason);
}

export async function claimShutdown(
  ctx: MutationCtx,
  { intentId }: ChapterShutdownArgs,
): Promise<ChapterShutdownLease | null> {
  const now = Date.now();
  const intent = await ctx.db.get(intentId);
  if (!intent) return null;
  if (intent.status === "RUNNING" && (intent.leaseExpiresAt ?? 0) <= now) {
    await retry(ctx, intent, now, "unavailable");
    return null;
  }
  if (intent.status !== "PENDING" || intent.notBefore > now) return null;
  if (intent.attempt >= chapterShutdownMaxAttempts) {
    await terminateInvalid(ctx, intent, now, "attempts_exhausted");
    return null;
  }
  const resolved = await resolveStoredShutdownBinding(ctx, intent);
  if (!resolved) {
    await terminateInvalid(ctx, intent, now, "binding_invalid");
    return null;
  }
  // Refuse to collapse a room whose chapter authority is still current. Every legitimate trigger
  // blocks first; this is the last guard against a corrupt or stale intent.
  if (
    resolved.call.open &&
    resolved.call.status === "HANDOFF_CONFIRMED" &&
    (await hasCurrentShutdownAuthority(ctx, resolved.call, now))
  ) {
    await terminateInvalid(ctx, intent, now, "authority_invalid");
    return null;
  }
  const attempt = intent.attempt + 1;
  const leaseExpiresAt = now + chapterShutdownLeaseMs;
  await ctx.db.patch(intentId, {
    status: "RUNNING",
    attempt,
    leaseExpiresAt,
    heartbeatAt: now,
    updatedAt: now,
  });
  await schedule(ctx, intentId, leaseExpiresAt);
  return { intentId, attempt };
}

async function heldLease(ctx: MutationCtx, lease: ChapterShutdownLease, now: number) {
  const intent = await ctx.db.get(lease.intentId);
  return intent?.status === "RUNNING" &&
    intent.attempt === lease.attempt &&
    (intent.leaseExpiresAt ?? 0) > now
    ? intent
    : null;
}

export async function heartbeatShutdown(
  ctx: MutationCtx,
  lease: ChapterShutdownLease,
): Promise<{ binding: ChapterRoomShutdownBinding } | null> {
  const now = Date.now();
  const intent = await heldLease(ctx, lease, now);
  if (!intent) return null;
  const resolved = await resolveStoredShutdownBinding(ctx, intent);
  if (!resolved) {
    await terminateInvalid(ctx, intent, now, "binding_invalid");
    return null;
  }
  if (intent.heartbeatAt !== now) {
    const leaseExpiresAt = now + chapterShutdownLeaseMs;
    await ctx.db.patch(intent._id, { heartbeatAt: now, leaseExpiresAt, updatedAt: now });
    await schedule(ctx, intent._id, leaseExpiresAt);
  }
  return { binding: resolved.binding };
}

/**
 * Settles one attempt. Provider confirmation of exact absence is the only completion evidence.
 * A wrong SID/conflict and an invalid request are terminal; transient/uncertain responses retry
 * within the bound. No branch writes a recording-stopped value.
 */
export async function settleShutdown(
  ctx: MutationCtx,
  result: ChapterShutdownLease & ShutdownOutcome,
) {
  const now = Date.now();
  const intent = await heldLease(ctx, result, now);
  if (!intent) return;
  if (!result.roomAbsent) {
    if (result.reason === "invalid") {
      await terminateInvalid(ctx, intent, now, "provider_invalid");
      return;
    }
    if (result.reason === "conflict") {
      await terminateInvalid(ctx, intent, now, "provider_conflict");
      return;
    }
    await retry(ctx, intent, now, "unavailable");
    return;
  }
  const resolved = await resolveStoredShutdownBinding(ctx, intent);
  if (!resolved) {
    await terminateInvalid(ctx, intent, now, "binding_invalid");
    return;
  }
  await ctx.db.patch(intent._id, {
    status: "COMPLETED",
    roomAbsentConfirmedAt: now,
    completedAt: now,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    lastFailure: undefined,
    updatedAt: now,
  });
  await ctx.db.insert("auditLogs", {
    action: "chapter.room.shutdown_confirmed",
    targetType: "chapter_room_shutdown",
    targetId: intent._id,
    metadata: {
      roomSid: intent.roomSid,
      recordingMayExist: intent.recordingMayExist,
      roomAbsentConfirmedAt: now,
    },
    createdAt: now,
  });
  const recordings = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", intent.callId))
    .take(2);
  if (recordings.length === 1 && recordings[0].chapterId === intent.chapterId) {
    await wakeChapterFinalization(ctx, recordings[0]._id, now);
  }
}

/**
 * Guarded operator recovery. It re-arms one dead-lettered intent with a fresh bounded attempt
 * window only while the original exact binding still resolves. The authority-loss reason and its
 * original call versions are retained; `roomAbsentConfirmedAt` is never synthesized here.
 */
export async function retryShutdown(
  ctx: MutationCtx,
  { intentId, expectedAttempt }: ChapterShutdownArgs & { expectedAttempt: number },
): Promise<boolean> {
  const now = Date.now();
  const intent = await ctx.db.get(intentId);
  if (
    !intent ||
    intent.status !== "DEAD_LETTER" ||
    intent.roomAbsentConfirmedAt !== undefined ||
    intent.attempt !== expectedAttempt ||
    typeof expectedAttempt !== "number" ||
    !Number.isSafeInteger(expectedAttempt) ||
    !(await resolveStoredShutdownBinding(ctx, intent))
  ) {
    return false;
  }
  await ctx.db.patch(intent._id, {
    status: "PENDING",
    attempt: 0,
    recoveryCount: intent.recoveryCount + 1,
    notBefore: now,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    terminalReason: undefined,
    lastFailure: undefined,
    updatedAt: now,
  });
  await schedule(ctx, intent._id, now);
  await ctx.db.insert("auditLogs", {
    action: "chapter.room.shutdown_retry_requested",
    targetType: "chapter_room_shutdown",
    targetId: intent._id,
    metadata: {
      expectedAttempt,
      recoveryCount: intent.recoveryCount + 1,
      reason: intent.authorityLoss.reason,
    },
    createdAt: now,
  });
  return true;
}

/**
 * Recovery cron. It re-arms durable work whose scheduler invocation was lost and also detects a
 * missed blocking transition on an open pre-entry call or a consent-blocked ENDING call. A missed
 * enqueue is repaired only when the exact completed binding still exists; incomplete provisioning
 * remains owned by its provisioning discard path.
 */
export async function recoverChapterShutdowns(ctx: MutationCtx) {
  const now = Date.now();
  const [pending, abandoned, preEntry, ending] = await Promise.all([
    ctx.db
      .query("chapterShutdownIntents")
      .withIndex("by_status_not_before", (q) => q.eq("status", "PENDING").lte("notBefore", now))
      .take(chapterShutdownBatchSize),
    ctx.db
      .query("chapterShutdownIntents")
      .withIndex("by_status_lease", (q) => q.eq("status", "RUNNING").lte("leaseExpiresAt", now))
      .take(chapterShutdownBatchSize),
    ctx.db
      .query("callSessions")
      .withIndex("by_status_expiry", (q) => q.eq("status", "HANDOFF_CONFIRMED"))
      .take(chapterShutdownBatchSize),
    ctx.db
      .query("callSessions")
      .withIndex("by_status_expiry", (q) => q.eq("status", "ENDING"))
      .take(chapterShutdownBatchSize),
  ]);
  for (const intent of abandoned) await retry(ctx, intent, now, "unavailable");
  for (const intent of pending) await schedule(ctx, intent._id, now);

  for (const call of preEntry) {
    if (!call.open) continue;
    const existing = await ctx.db
      .query("chapterShutdownIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .first();
    if (existing) continue;
    const resolved = await resolveChapterRoomShutdownBinding(ctx, call);
    if (!resolved) continue;
    if (await hasCurrentShutdownAuthority(ctx, call, now)) continue;
    const actor: ChapterShutdownActor = {
      adultId: call.callerAdultId,
      deviceId: call.callerDeviceId,
    };
    const loss = await blockCallForChapterAuthorityLoss(ctx, call, actor, now);
    await enqueueResolvedChapterShutdown(
      ctx,
      resolved,
      "recovery",
      actor,
      loss.version,
      loss.authorityRevision,
      now,
    );
  }

  for (const call of ending) {
    const existing = await ctx.db
      .query("chapterShutdownIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .first();
    if (existing) continue;
    const resolved = await resolveChapterRoomShutdownBinding(ctx, call);
    if (!resolved) continue;
    await enqueueResolvedChapterShutdown(
      ctx,
      resolved,
      "recovery",
      {},
      call.version,
      call.authorityRevision,
      now,
    );
  }
}

function readChapterRoomConfig(environment: ChapterRoomShutdownBinding["environment"]) {
  if (process.env.APP_ENV !== environment) return null;
  const originValue = process.env.STORYTIME_WEB_ORIGIN;
  const secret = process.env.STORYTIME_CHAPTER_ROOM_SECRET;
  if (
    !originValue ||
    !secret ||
    !serviceSecret.test(secret) ||
    secret === process.env.STORYTIME_LOBBY_SHUTDOWN_SECRET
  ) {
    return null;
  }
  try {
    const url = new URL(originValue);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "") ||
      url.origin !== originValue.replace(/\/$/, "")
    ) {
      return null;
    }
    return { origin: new URL(url.origin), secret };
  } catch {
    return null;
  }
}

async function readBoundedText(response: Response): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

type ShutdownResponse = {
  operation: "shutdown";
  chapterRoomName: string;
  roomSid: string;
  roomAbsent: true;
};

function readSuccessResponse(
  body: unknown,
  binding: ChapterRoomShutdownBinding,
): ShutdownResponse | "conflict" | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const candidate = body as Record<string, unknown>;
  const keys = Object.keys(candidate);
  if (
    keys.length !== 4 ||
    !keys.every(
      (key) =>
        key === "operation" ||
        key === "chapterRoomName" ||
        key === "roomSid" ||
        key === "roomAbsent",
    ) ||
    candidate.operation !== "shutdown" ||
    candidate.roomAbsent !== true ||
    typeof candidate.chapterRoomName !== "string" ||
    typeof candidate.roomSid !== "string"
  ) {
    return null;
  }
  if (
    candidate.chapterRoomName !== binding.chapterRoomName ||
    candidate.roomSid !== binding.roomSid
  ) {
    return "conflict";
  }
  return {
    operation: "shutdown",
    chapterRoomName: candidate.chapterRoomName,
    roomSid: candidate.roomSid,
    roomAbsent: true,
  };
}

/**
 * Calls the service-only shutdown route. The only accepted success is the exact persisted room name
 * and SID with `roomAbsent: true`; no other 200 shape, redirect, timeout or provider body can
 * establish absence. The response is bounded and never logged.
 */
export async function requestChapterShutdown(
  binding: ChapterRoomShutdownBinding,
): Promise<{ ok: true } | { ok: false; reason: ShutdownFailureReason }> {
  if (!isCanonicalBinding(binding)) return { ok: false, reason: "invalid" };
  const config = readChapterRoomConfig(binding.environment);
  if (!config) return { ok: false, reason: "unavailable" };

  const wireBinding = {
    environment: binding.environment,
    callId: binding.callId,
    chapterId: binding.chapterId,
    authorityRevision: binding.handoffRevision,
    chapterRoomName: binding.chapterRoomName,
    remoteParticipantId: binding.remoteParticipantId,
    childParticipantId: binding.childParticipantId,
    supervisorParticipantId: binding.supervisorParticipantId,
    roomSid: binding.roomSid,
  };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = (async (): Promise<
    | {
        ok: true;
      }
    | { ok: false; reason: ShutdownFailureReason }
  > => {
    const response = await fetch(new URL("/api/internal/chapter-shutdown", config.origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ operation: "shutdown", binding: wireBinding }),
      redirect: "error",
      signal: controller.signal,
    });
    if (response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      // A redirect means the trusted service boundary did not answer. It is uncertain, not an
      // absence confirmation and not a malformed binding, so it retries within the bound.
      return { ok: false, reason: "unavailable" };
    }
    if (response.status === 409) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "conflict" };
    }
    if (response.status === 400 || response.status === 413 || response.status === 415) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "invalid" };
    }
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "unavailable" };
    }
    const text = await readBoundedText(response);
    if (text === null) return { ok: false, reason: "unavailable" };
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    const parsed = readSuccessResponse(body, binding);
    if (parsed === "conflict") return { ok: false, reason: "conflict" };
    return parsed === null ? { ok: false, reason: "unavailable" } : { ok: true };
  })().catch((): { ok: false; reason: ShutdownFailureReason } => {
    return { ok: false, reason: "unavailable" };
  });

  const deadline = new Promise<{ ok: false; reason: ShutdownFailureReason }>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, reason: "unavailable" });
    }, chapterShutdownTimeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });

  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
