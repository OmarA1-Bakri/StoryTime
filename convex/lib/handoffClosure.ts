import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { adultLobbyVerification } from "./adultLobby";
import { hasCanonicalLobby } from "./callShutdown";

type Intent = Doc<"handoffClosureIntents">;
type Call = Doc<"callSessions">;
export type ClosureArgs = { intentId: Id<"handoffClosureIntents"> };
export type ClosureLease = ClosureArgs & { attempt: number };
export type ClosureResult = ClosureLease & { roomAbsent: boolean };
export type LobbyRequest = ClosureArgs &
  Pick<Call, "environment" | "authorityRevision"> &
  Pick<Intent, "callId" | "roomName" | "roomSid">;

const maxAttempts = 5;
const leaseMs = 30_000;
const batchSize = 25;
const processClosure = makeFunctionReference<"action", ClosureArgs>("handoffClosure:process");
const processChapterProvision = makeFunctionReference<
  "action",
  { intentId: Id<"chapterProvisionIntents"> }
>("chapterProvision:process");

function schedule(ctx: MutationCtx, intentId: Intent["_id"], at: number) {
  return ctx.scheduler.runAt(at, processClosure, { intentId });
}

export async function scheduleCommittedHandoffClosure(
  ctx: MutationCtx,
  call: Call,
  handoffId: Id<"recordingHandoffs">,
  timestamp: number,
) {
  const lobby = call.adultLobby;
  if (!lobby || !hasCanonicalLobby(call, lobby)) {
    throw new ConvexError({ code: "recording_unavailable" });
  }
  const intentId = await ctx.db.insert("handoffClosureIntents", {
    callId: call._id,
    chapterId: call.chapterId,
    handoffId,
    callVersion: call.version + 1,
    authorityRevision: call.authorityRevision + 1,
    originatingRevision: lobby.authorityRevision,
    roomName: lobby.roomName,
    roomSid: lobby.roomSid,
    supervisorIdentity: lobby.nearby.identity,
    status: "PENDING",
    attempt: 0,
    notBefore: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await schedule(ctx, intentId, timestamp);
}

async function resolveLobby(ctx: MutationCtx, intent: Intent): Promise<LobbyRequest | null> {
  const [call, chapter, handoff] = await Promise.all([
    ctx.db.get(intent.callId),
    ctx.db.get(intent.chapterId),
    ctx.db.get(intent.handoffId),
  ]);
  const lobby = call?.adultLobby;
  // The retained lobby binding also supports receipt replay and a later loss or terminal exit.
  // A later authority transition owns teardown and fences this job's confirmation.
  if (
    !call?.open ||
    call.status !== "HANDOFF_CONFIRMED" ||
    call.version !== intent.callVersion ||
    call.authorityRevision !== intent.authorityRevision ||
    call.authorityRevision !== intent.originatingRevision + 1 ||
    !Number.isSafeInteger(call.authorityRevision) ||
    call.environment !== process.env.APP_ENV ||
    call.chapterId !== intent.chapterId ||
    chapter?.status !== "DRAFT" ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    !lobby ||
    !hasCanonicalLobby(call, lobby) ||
    lobby.authorityRevision !== intent.originatingRevision ||
    lobby.roomName !== intent.roomName ||
    lobby.roomSid !== intent.roomSid ||
    lobby.nearby.identity !== intent.supervisorIdentity
  ) {
    return null;
  }
  const verification = adultLobbyVerification(call, intent.originatingRevision);
  if (
    !verification ||
    verification.version !== call.version - 1 ||
    verification.verifiedAt > intent.createdAt ||
    handoff?.status !== "COMMITTED" ||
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
    handoff.authorityRevision !== intent.originatingRevision ||
    handoff.lobbyVerificationVersion !== verification.version ||
    !handoff.callerConfirmed ||
    handoff.committedAt !== intent.createdAt
  ) {
    return null;
  }
  return {
    intentId: intent._id,
    callId: call._id,
    environment: call.environment,
    authorityRevision: call.authorityRevision,
    roomName: intent.roomName,
    roomSid: intent.roomSid,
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
    roomAbsentConfirmedAt: status === "COMPLETED" ? now : undefined,
    heartbeatAt: undefined,
    leaseExpiresAt: undefined,
    updatedAt: now,
  });
}

async function retry(ctx: MutationCtx, intent: Intent, now: number) {
  if (intent.attempt >= maxAttempts) return terminate(ctx, intent, now, "DEAD_LETTER");
  const notBefore = now + 1_000 * 2 ** (intent.attempt - 1);
  await ctx.db.patch(intent._id, {
    status: "PENDING",
    notBefore,
    heartbeatAt: undefined,
    leaseExpiresAt: undefined,
    updatedAt: now,
  });
  await schedule(ctx, intent._id, notBefore);
}

async function hold(ctx: MutationCtx, intent: Intent, attempt: number, now: number) {
  const leaseExpiresAt = now + leaseMs;
  await ctx.db.patch(intent._id, {
    status: "RUNNING",
    attempt,
    heartbeatAt: now,
    leaseExpiresAt,
    updatedAt: now,
  });
  await schedule(ctx, intent._id, leaseExpiresAt);
}

export async function claimClosure(ctx: MutationCtx, { intentId }: ClosureArgs) {
  const now = Date.now();
  const intent = await ctx.db.get(intentId);
  if (!intent) return null;
  if (intent.status === "RUNNING" && (intent.leaseExpiresAt ?? 0) <= now) {
    await retry(ctx, intent, now);
    return null;
  }
  if (intent.status !== "PENDING" || intent.notBefore > now) return null;
  if (intent.attempt >= maxAttempts || !(await resolveLobby(ctx, intent))) {
    await terminate(ctx, intent, now, "DEAD_LETTER");
    return null;
  }
  const attempt = intent.attempt + 1;
  await hold(ctx, intent, attempt, now);
  return { intentId, attempt };
}

async function heldLease(ctx: MutationCtx, { intentId, attempt }: ClosureLease, now: number) {
  const intent = await ctx.db.get(intentId);
  return intent?.status === "RUNNING" &&
    intent.attempt === attempt &&
    (intent.leaseExpiresAt ?? 0) > now
    ? intent
    : null;
}

export async function heartbeatClosure(ctx: MutationCtx, lease: ClosureLease) {
  const now = Date.now();
  const intent = await heldLease(ctx, lease, now);
  if (!intent) return null;
  const lobby = await resolveLobby(ctx, intent);
  if (!lobby) {
    await terminate(ctx, intent, now, "DEAD_LETTER");
    return null;
  }
  if (intent.heartbeatAt !== now) await hold(ctx, intent, lease.attempt, now);
  return lobby;
}

/**
 * Atomically extends a completed closure with its durable provisioning intent.
 *
 * The provider-confirmed absence and the intent commit in one mutation, so a completed closure can
 * never stop at lobby teardown without a recoverable chapter-room job.
 */
async function enqueueChapterProvision(
  ctx: MutationCtx,
  closureIntentId: Id<"handoffClosureIntents">,
  timestamp: number,
): Promise<Id<"chapterProvisionIntents"> | null> {
  const closure = await ctx.db.get(closureIntentId);
  if (!closure || closure.status !== "COMPLETED" || closure.roomAbsentConfirmedAt === undefined) {
    return null;
  }
  const existing = await ctx.db
    .query("chapterProvisionIntents")
    .withIndex("by_closure", (q) => q.eq("closureIntentId", closure._id))
    .first();
  if (existing) return existing._id;

  const [call, handoff] = await Promise.all([
    ctx.db.get(closure.callId),
    ctx.db.get(closure.handoffId),
  ]);
  if (
    !call ||
    !handoff ||
    (call.environment !== "development" && call.environment !== "test") ||
    call.status !== "HANDOFF_CONFIRMED" ||
    !call.open ||
    call.version !== closure.callVersion ||
    call.authorityRevision !== closure.authorityRevision ||
    call.chapterId !== closure.chapterId ||
    handoff.status !== "COMMITTED" ||
    handoff.version !== 1 ||
    handoff.callId !== call._id ||
    handoff.chapterId !== closure.chapterId ||
    handoff.authorityRevision !== closure.originatingRevision ||
    handoff.committedAt !== closure.createdAt
  ) {
    // The settle path just revalidated this exact binding. Failing rolls the settle back instead
    // of silently dropping a confirmed handoff.
    throw new Error("invalid completed handoff closure provisioning binding");
  }

  const intentId = await ctx.db.insert("chapterProvisionIntents", {
    environment: call.environment,
    closureIntentId: closure._id,
    callId: closure.callId,
    chapterId: closure.chapterId,
    handoffId: closure.handoffId,
    callVersion: closure.callVersion,
    authorityRevision: closure.authorityRevision,
    handoffRevision: closure.originatingRevision,
    consentGrantVersion: handoff.consentGrantVersion,
    supervisorIdentity: closure.supervisorIdentity,
    operation: "prepare",
    status: "PENDING",
    attempt: 0,
    notBefore: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await ctx.scheduler.runAt(timestamp, processChapterProvision, { intentId });
  return intentId;
}

export async function settleClosure(ctx: MutationCtx, result: ClosureResult) {
  const now = Date.now();
  const intent = await heldLease(ctx, result, now);
  if (!intent) return;
  if (!(await resolveLobby(ctx, intent))) return terminate(ctx, intent, now, "DEAD_LETTER");
  if (!result.roomAbsent) return retry(ctx, intent, now);
  await terminate(ctx, intent, now, "COMPLETED");
  // The provider-confirmed absence and the durable provisioning intent commit atomically, so a
  // completed closure can never stop at teardown without a recoverable chapter-room job.
  await enqueueChapterProvision(ctx, intent._id, now);
}

export async function recoverClosures(ctx: MutationCtx) {
  const now = Date.now();
  const [pending, abandoned] = await Promise.all([
    ctx.db
      .query("handoffClosureIntents")
      .withIndex("by_status_not_before", (q) => q.eq("status", "PENDING").lte("notBefore", now))
      .take(batchSize),
    ctx.db
      .query("handoffClosureIntents")
      .withIndex("by_status_lease", (q) => q.eq("status", "RUNNING").lte("leaseExpiresAt", now))
      .take(batchSize),
  ]);
  for (const intent of abandoned) await retry(ctx, intent, now);
  for (const intent of pending) await schedule(ctx, intent._id, now);
}
