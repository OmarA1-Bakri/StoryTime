import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "../../packages/validators/src/chapterRoomAdmission";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { adultLobbyVerification } from "./adultLobby";
import { hasCanonicalLobby } from "./callShutdown";
import { prepareChapterMedia, type ChapterMediaView } from "./chapterMedia";
import {
  fenceChapterRoomPrepare,
  fencedPrepareAdmission,
  hasUnresolvedChapterRoomPrepare,
  matchesChapterRoomAdmission,
  roomBindingDigest,
} from "./chapterProvisionAdmission";

type Intent = Doc<"chapterProvisionIntents">;
type ClosureIntent = Doc<"handoffClosureIntents">;
type Call = Doc<"callSessions">;
type Handoff = Doc<"recordingHandoffs">;

export type ProvisionEnvironment = Intent["environment"];
export type ProvisionOperation = Intent["operation"];

export const chapterProvisionMaxAttempts = 5;
export const chapterProvisionLeaseMs = 30_000;
export const chapterProvisionTimeoutMs = 5_000;
const cleanupMaxAttempts = 3;
const cleanupDelayMs = 60_000;
const batchSize = 25;
const maxResponseBytes = 2_048;
const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const serviceSecret = /^[!-~]{32,256}$/;
const canonicalChapterRoomName = /^st-chapter-(development|test)-[0-9a-f]{40}$/;
const remoteParticipantIdPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantIdPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantIdPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;

const processProvision = makeFunctionReference<"action", ProvisionArgs>("chapterProvision:process");
const processCleanup = makeFunctionReference<"action", ProvisionArgs>("chapterProvision:cleanup");

export type ProvisionArgs = { intentId: Id<"chapterProvisionIntents"> };
export type ProvisionLease = ProvisionArgs & { attempt: number };
type Cleanup = NonNullable<Intent["cleanup"]>;
type CleanupFailure = NonNullable<Cleanup["failure"]>;
export type CleanupOutcome = { removed: true } | { removed: false; reason: TransportFailureReason };

/** The exact arguments accepted by the existing internal `chapterMedia:prepare` mutation. */
export type ChapterMediaPrepareRequest = {
  callId: Id<"callSessions">;
  handoffId: Id<"recordingHandoffs">;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};

/** Mirrors the server-only `ChapterRoomBinding` contract in the web provider adapter. */
export type ChapterRoomBinding = {
  environment: ProvisionEnvironment;
  callId: string;
  chapterId: string;
  /** Committed handoff authority revision, never the call revision. */
  authorityRevision: number;
  chapterRoomName: string;
  remoteParticipantId: string;
  childParticipantId: string;
  supervisorParticipantId: string;
  roomSid?: string;
};

export type VerifiedChapterRoomBinding = ChapterRoomBinding & { roomSid: string };
export type PreparedChapterRoomBinding = Omit<VerifiedChapterRoomBinding, "roomSid">;

export type ProvisionWork =
  | ({ kind: "prepare" } & ProvisionLease & ChapterMediaPrepareRequest)
  | ({ kind: "verify" } & ProvisionLease & { binding: VerifiedChapterRoomBinding })
  | ({ kind: "discard" } & ProvisionLease & { binding: VerifiedChapterRoomBinding });

export type CompleteOutcome =
  | { kind: "completed"; binding: VerifiedChapterRoomBinding }
  | { kind: "discard"; binding: VerifiedChapterRoomBinding }
  | { kind: "terminal" };

export type DiscardOutcome =
  { kind: "reconciled" } | { kind: "reprepared" } | { kind: "retry" } | { kind: "terminal" };

export type FailureOutcome =
  | { kind: "retry" }
  | { kind: "discard"; binding: VerifiedChapterRoomBinding }
  | { kind: "terminal" };

export type FailureReason = "invalid" | "conflict" | "unavailable" | "denied";
export type TransportFailureReason = Exclude<FailureReason, "denied">;
export type FailArgs = ProvisionLease & { reason: FailureReason; code?: string };

export type ChapterRoomOperation = "prepare" | "verify" | "discard";

export type ChapterRoomResponse = {
  operation: ChapterRoomOperation;
  chapterRoomName: string;
  roomSid: string;
};

export type ChapterRoomTransport =
  { ok: true; response: ChapterRoomResponse } | { ok: false; reason: TransportFailureReason };

function schedule(ctx: MutationCtx, intentId: Intent["_id"], at: number) {
  return ctx.scheduler.runAt(at, processProvision, { intentId });
}

function prepareRequest(intent: Intent): ChapterMediaPrepareRequest {
  return {
    callId: intent.callId,
    handoffId: intent.handoffId,
    expectedCallVersion: intent.callVersion,
    expectedAuthorityRevision: intent.authorityRevision,
  };
}

function isCanonicalBinding(binding: ChapterRoomBinding, roomSidRequired: boolean) {
  return (
    Number.isSafeInteger(binding.authorityRevision) &&
    binding.authorityRevision >= 1 &&
    opaqueId.test(binding.callId) &&
    opaqueId.test(binding.chapterId) &&
    canonicalChapterRoomName.test(binding.chapterRoomName) &&
    binding.chapterRoomName.startsWith(`st-chapter-${binding.environment}-`) &&
    remoteParticipantIdPattern.test(binding.remoteParticipantId) &&
    childParticipantIdPattern.test(binding.childParticipantId) &&
    supervisorParticipantIdPattern.test(binding.supervisorParticipantId) &&
    binding.remoteParticipantId !== binding.childParticipantId &&
    binding.remoteParticipantId !== binding.supervisorParticipantId &&
    binding.childParticipantId !== binding.supervisorParticipantId &&
    (!roomSidRequired || (typeof binding.roomSid === "string" && opaqueId.test(binding.roomSid)))
  );
}

/** The provider SID and derived identities persisted on the intent, if the attempt bound them. */
export function persistedBinding(intent: Intent): VerifiedChapterRoomBinding | null {
  const {
    environment,
    chapterRoomName,
    remoteParticipantId,
    childParticipantId,
    supervisorParticipantId,
    roomSid,
    supervisorIdentity,
  } = intent;
  if (
    chapterRoomName === undefined ||
    remoteParticipantId === undefined ||
    childParticipantId === undefined ||
    supervisorParticipantId === undefined ||
    roomSid === undefined ||
    supervisorParticipantId !== supervisorIdentity
  ) {
    return null;
  }
  const binding: VerifiedChapterRoomBinding = {
    environment,
    callId: intent.callId,
    chapterId: intent.chapterId,
    authorityRevision: intent.handoffRevision,
    chapterRoomName,
    remoteParticipantId,
    childParticipantId,
    supervisorParticipantId,
    roomSid,
  };
  return isCanonicalBinding(binding, true) ? binding : null;
}

export function chapterMediaDenialCode(error: unknown): string | null {
  if (!(error instanceof ConvexError)) return null;
  const data: unknown = error.data;
  if (typeof data !== "object" || data === null || !("code" in data)) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === "string" && /^chapter_media_[a-z_]{1,64}$/.test(code) ? code : null;
}

function matchesPreparedView(
  binding: PreparedChapterRoomBinding,
  view: ChapterMediaView,
  intent: Intent,
): boolean {
  return (
    view.status === "PREPARED" &&
    view.environment === binding.environment &&
    String(view.callId) === binding.callId &&
    String(view.chapterId) === binding.chapterId &&
    view.chapterRoomName === binding.chapterRoomName &&
    view.remoteParticipantId === binding.remoteParticipantId &&
    view.childParticipantId === binding.childParticipantId &&
    view.supervisorParticipantId === binding.supervisorParticipantId &&
    view.authorityRevision === binding.authorityRevision &&
    view.callVersion === intent.callVersion &&
    view.consentGrantVersion === intent.consentGrantVersion
  );
}

async function resolveProvisionContext(ctx: MutationCtx, intent: Intent) {
  const [call, chapter, closure, handoff] = await Promise.all([
    ctx.db.get(intent.callId),
    ctx.db.get(intent.chapterId),
    ctx.db.get(intent.closureIntentId),
    ctx.db.get(intent.handoffId),
  ]);
  const lobby = call?.adultLobby;
  const verdict = call ? adultLobbyVerification(call, intent.handoffRevision) : null;
  if (
    !call ||
    !chapter ||
    !closure ||
    !handoff ||
    !lobby ||
    call.environment !== intent.environment ||
    process.env.APP_ENV !== intent.environment ||
    !call.open ||
    call.status !== "HANDOFF_CONFIRMED" ||
    call.version !== intent.callVersion ||
    call.authorityRevision !== intent.authorityRevision ||
    intent.handoffRevision + 1 !== intent.authorityRevision ||
    call.chapterId !== intent.chapterId ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId ||
    chapter.status !== "DRAFT" ||
    !hasCanonicalLobby(call, lobby) ||
    !verdict ||
    verdict.version !== call.version - 1 ||
    closure.status !== "COMPLETED" ||
    closure.roomAbsentConfirmedAt === undefined ||
    closure.callId !== intent.callId ||
    closure.chapterId !== intent.chapterId ||
    closure.handoffId !== intent.handoffId ||
    closure.callVersion !== intent.callVersion ||
    closure.authorityRevision !== intent.authorityRevision ||
    closure.originatingRevision !== intent.handoffRevision ||
    closure.supervisorIdentity !== intent.supervisorIdentity ||
    closure.roomSid !== lobby.roomSid ||
    closure.roomName !== lobby.roomName ||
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
    handoff.consentGrantVersion !== intent.consentGrantVersion ||
    handoff.authorityRevision !== intent.handoffRevision ||
    handoff.committedAt !== closure.createdAt ||
    handoff.committedAt > closure.roomAbsentConfirmedAt ||
    !handoff.callerConfirmed
  ) {
    return null;
  }
  return { call, chapter, closure, handoff };
}

/**
 * Confirms the retained, already-fenced evidence still names exactly one provider room. The call
 * and chapter may legitimately be cancelled, ended, revoked or purged after the closure; the
 * durable completed closure plus the canonical exact binding are the reconciliation evidence.
 * Provider deletion is additionally guarded by the exact name/SID and emptiness checks, so a
 * different attempt's live room can never be removed from this path.
 */
async function resolveRetainedBinding(ctx: MutationCtx, intent: Intent) {
  const binding = persistedBinding(intent);
  const [closure, siblings, call, chapter, calls, media] = await Promise.all([
    ctx.db.get(intent.closureIntentId),
    ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_chapter", (q) => q.eq("chapterId", intent.chapterId))
      .take(2),
    ctx.db.get(intent.callId),
    ctx.db.get(intent.chapterId),
    ctx.db
      .query("callSessions")
      .withIndex("by_chapter", (q) => q.eq("chapterId", intent.chapterId))
      .take(2),
    ctx.db
      .query("chapterMedia")
      .withIndex("by_chapter", (q) => q.eq("chapterId", intent.chapterId))
      .take(2),
  ]);
  const prepared = media[0];
  if (
    !binding ||
    process.env.APP_ENV !== binding.environment ||
    siblings.length !== 1 ||
    siblings[0]._id !== intent._id ||
    calls.some((candidate) => candidate._id !== intent.callId) ||
    (call !== null &&
      (call.chapterId !== intent.chapterId ||
        call.environment !== binding.environment ||
        call.status === "ACTIVE" ||
        call.status === "RECONNECTING")) ||
    (chapter !== null &&
      chapter.status !== "DRAFT" &&
      chapter.status !== "CANCELLED" &&
      chapter.status !== "DELETING" &&
      chapter.status !== "DELETED") ||
    media.length > 1 ||
    (prepared !== undefined &&
      (prepared.environment !== binding.environment ||
        prepared.callId !== intent.callId ||
        prepared.handoffId !== intent.handoffId ||
        prepared.closureIntentId !== intent.closureIntentId ||
        prepared.callVersion !== intent.callVersion ||
        prepared.authorityRevision !== intent.handoffRevision ||
        prepared.chapterRoomName !== binding.chapterRoomName ||
        prepared.remoteParticipantId !== binding.remoteParticipantId ||
        prepared.childParticipantId !== binding.childParticipantId ||
        prepared.supervisorIdentity !== binding.supervisorParticipantId)) ||
    !closure ||
    closure.status !== "COMPLETED" ||
    closure.roomAbsentConfirmedAt === undefined ||
    closure.callId !== intent.callId ||
    closure.chapterId !== intent.chapterId ||
    closure.handoffId !== intent.handoffId ||
    closure.callVersion !== intent.callVersion ||
    closure.authorityRevision !== intent.authorityRevision ||
    closure.originatingRevision !== intent.handoffRevision ||
    closure.supervisorIdentity !== intent.supervisorIdentity
  ) {
    return null;
  }
  if (call?.status === "ENDING") {
    const shutdown = await ctx.db
      .query("callShutdownIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .order("desc")
      .first();
    // Consent revocation also moves pre-recording calls to ENDING to reconcile lobby shutdown.
    if (
      !shutdown ||
      shutdown.chapterId !== intent.chapterId ||
      shutdown.authorityRevision !== call.authorityRevision ||
      shutdown.stopRecording
    ) {
      return null;
    }
  }
  return binding;
}

async function writeCleanup(
  ctx: MutationCtx,
  intent: Intent,
  cleanup: Cleanup,
  now: number,
  dueAt?: number,
) {
  await ctx.db.patch(intent._id, { cleanup, cleanupDueAt: dueAt, updatedAt: now });
  if (dueAt !== undefined) {
    await ctx.scheduler.runAt(dueAt, processCleanup, { intentId: intent._id });
  }
}

function isDiscardDeadLetter(intent: Intent | null): intent is Intent {
  return (
    intent?.status === "DEAD_LETTER" &&
    intent.operation === "discard" &&
    intent.reconciledAt === undefined
  );
}

async function failCleanup(
  ctx: MutationCtx,
  intent: Intent,
  cleanup: Cleanup,
  failure: CleanupFailure,
  now: number,
) {
  if (
    (failure === "unavailable" || failure === "lease_expired") &&
    cleanup.attempt < cleanup.attemptLimit
  ) {
    const delay = cleanupDelayMs * 2 ** cleanup.attempt;
    await writeCleanup(ctx, intent, { ...cleanup, status: "PENDING", failure }, now, now + delay);
  } else {
    await writeCleanup(ctx, intent, { ...cleanup, status: "FAILED", failure }, now);
  }
}

export async function claimCleanup(
  ctx: MutationCtx,
  { intentId }: ProvisionArgs,
): Promise<(ProvisionLease & { binding: VerifiedChapterRoomBinding }) | null> {
  const now = Date.now();
  const intent = await ctx.db.get(intentId);
  if (!isDiscardDeadLetter(intent) || (intent.cleanupDueAt ?? Infinity) > now) return null;
  const cleanup = intent.cleanup;
  if (cleanup?.status === "RUNNING") {
    await failCleanup(ctx, intent, cleanup, "lease_expired", now);
    return null;
  }
  if (cleanup?.status !== "PENDING" || cleanup.attempt >= cleanup.attemptLimit) return null;
  const binding = await resolveRetainedBinding(ctx, intent);
  if (!binding) {
    await failCleanup(ctx, intent, cleanup, "binding_unsafe", now);
    return null;
  }
  const attempt = cleanup.attempt + 1;
  await writeCleanup(
    ctx,
    intent,
    { ...cleanup, status: "RUNNING", attempt },
    now,
    now + chapterProvisionLeaseMs,
  );
  return { intentId, attempt, binding };
}

export async function settleCleanup(ctx: MutationCtx, args: ProvisionLease & CleanupOutcome) {
  const now = Date.now();
  const intent = await ctx.db.get(args.intentId);
  if (!isDiscardDeadLetter(intent)) return false;
  const cleanup = intent.cleanup;
  if (
    cleanup?.status !== "RUNNING" ||
    cleanup.attempt !== args.attempt ||
    (intent.cleanupDueAt ?? 0) <= now
  ) {
    return false;
  }
  if (args.removed) {
    if (!(await resolveRetainedBinding(ctx, intent))) {
      await failCleanup(ctx, intent, cleanup, "binding_unsafe", now);
      return false;
    }
    await writeCleanup(
      ctx,
      intent,
      { status: "RECONCILED", attempt: cleanup.attempt, attemptLimit: cleanup.attemptLimit },
      now,
    );
    await ctx.db.patch(intent._id, {
      reconciledAt: now,
      fenceReason: intent.fenceReason ?? "cleanup_confirmed",
    });
  } else {
    await failCleanup(ctx, intent, cleanup, args.reason, now);
  }
  return true;
}

/** Re-arms one leased discard after an operator investigates a terminal failure. */
export async function retryCleanup(
  ctx: MutationCtx,
  { intentId, expectedAttempt }: ProvisionArgs & { expectedAttempt: number },
) {
  const intent = await ctx.db.get(intentId);
  if (!intent || intent.status !== "DEAD_LETTER") return false;
  const cleanup = intent.cleanup;
  const verifyFailure = intent.operation === "verify" && !cleanup;
  if (!isDiscardDeadLetter(intent) && !verifyFailure) return false;
  const unqueuedFailure =
    !cleanup &&
    (verifyFailure ||
      intent.fenceReason === "attempts_exhausted" ||
      intent.terminalReason === "provider_invalid");
  if (!unqueuedFailure && cleanup?.status !== "FAILED") return false;
  const attempt = cleanup?.attempt ?? 0;
  if (attempt !== expectedAttempt || !(await resolveRetainedBinding(ctx, intent))) return false;
  const now = Date.now();
  if (verifyFailure) {
    await ctx.db.patch(intent._id, {
      operation: "discard",
      fenceReason: intent.fenceReason ?? "verify_failed",
    });
  }
  await writeCleanup(
    ctx,
    intent,
    { ...cleanup, status: "PENDING", attempt, attemptLimit: attempt + 1 },
    now,
    now + cleanupDelayMs,
  );
  return true;
}

function terminate(
  ctx: MutationCtx,
  intent: Intent,
  now: number,
  status: "COMPLETED" | "DEAD_LETTER",
  fenceReason?: string,
) {
  return ctx.db.patch(intent._id, {
    status,
    fenceReason: intent.fenceReason ?? fenceReason,
    completedAt: status === "COMPLETED" ? now : intent.completedAt,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    updatedAt: now,
  });
}

async function queueTerminalCleanup(
  ctx: MutationCtx,
  intent: Intent,
  now: number,
  reason: NonNullable<Intent["terminalReason"]>,
) {
  await terminate(ctx, intent, now, "DEAD_LETTER");
  await ctx.db.patch(intent._id, { terminalReason: reason });
  if (
    intent.operation !== "prepare" &&
    intent.reconciledAt === undefined &&
    (await resolveRetainedBinding(ctx, intent))
  ) {
    await ctx.db.patch(intent._id, {
      operation: "discard",
      ...(intent.operation === "verify"
        ? { fenceReason: intent.fenceReason ?? "verify_failed" }
        : {}),
    });
    await writeCleanup(
      ctx,
      intent,
      { status: "PENDING", attempt: 0, attemptLimit: cleanupMaxAttempts },
      now,
      now + cleanupDelayMs,
    );
  }
}

async function exhaustProvision(ctx: MutationCtx, intent: Intent, now: number) {
  if (intent.operation === "prepare") {
    await fenceChapterRoomPrepare(ctx, intent, now);
    await ctx.db.patch(intent._id, { terminalReason: "attempts_exhausted" });
    return;
  }
  if (intent.operation === "discard" && intent.reconciledAt !== undefined) {
    await finishRetainedDiscard(ctx, intent, now, "attempts_exhausted");
    return;
  }
  await queueTerminalCleanup(ctx, intent, now, "attempts_exhausted");
}

async function retry(ctx: MutationCtx, intent: Intent, now: number) {
  if (intent.operation === "prepare" && hasUnresolvedChapterRoomPrepare(intent)) {
    await fenceChapterRoomPrepare(ctx, intent, now);
    return;
  }
  if (intent.attempt >= chapterProvisionMaxAttempts) {
    return exhaustProvision(ctx, intent, now);
  }
  const notBefore = now + 1_000 * 2 ** Math.max(0, intent.attempt - 1);
  await ctx.db.patch(intent._id, {
    status: "PENDING",
    notBefore,
    prepareAdmission: fencedPrepareAdmission(intent),
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    updatedAt: now,
  });
  await schedule(ctx, intent._id, notBefore);
}

async function retainDiscardForReprepare(ctx: MutationCtx, intent: Intent, now: number) {
  await ctx.db.patch(intent._id, {
    status: "PENDING",
    reconciledAt: now,
    notBefore: now,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    updatedAt: now,
  });
  await schedule(ctx, intent._id, now);
}

async function finishRetainedDiscard(
  ctx: MutationCtx,
  intent: Intent,
  now: number,
  reason: string,
) {
  if (!(await resolveRetainedBinding(ctx, intent))) {
    await ctx.db.patch(intent._id, { reconciledAt: undefined });
  }
  await terminate(ctx, intent, now, "DEAD_LETTER", reason);
}

async function hold(
  ctx: MutationCtx,
  intent: Intent,
  operation: ProvisionOperation,
  attempt: number,
  now: number,
  fenceReason?: string,
) {
  const leaseExpiresAt = now + chapterProvisionLeaseMs;
  await ctx.db.patch(intent._id, {
    operation,
    status: "RUNNING",
    attempt,
    heartbeatAt: now,
    leaseExpiresAt,
    ...(fenceReason === undefined ? {} : { fenceReason }),
    updatedAt: now,
  });
  await schedule(ctx, intent._id, leaseExpiresAt);
}

async function heldLease(ctx: MutationCtx, lease: ProvisionLease, now: number) {
  const intent = await ctx.db.get(lease.intentId);
  return intent?.status === "RUNNING" &&
    intent.attempt === lease.attempt &&
    (intent.leaseExpiresAt ?? 0) > now
    ? intent
    : null;
}

async function resolveWork(
  ctx: MutationCtx,
  intent: Intent,
): Promise<
  | { kind: "prepare" }
  | { kind: "verify"; binding: VerifiedChapterRoomBinding }
  | { kind: "discard"; binding: VerifiedChapterRoomBinding }
  | null
> {
  if (intent.operation === "prepare") {
    if (intent.roomSid !== undefined) return null;
    return (await resolveProvisionContext(ctx, intent)) ? { kind: "prepare" } : null;
  }
  if (intent.operation === "discard" && intent.reconciledAt !== undefined) {
    return intent.fenceReason === undefined &&
      (await resolveRetainedBinding(ctx, intent)) &&
      (await resolveProvisionContext(ctx, intent))
      ? { kind: "prepare" }
      : null;
  }
  const binding = persistedBinding(intent);
  if (!binding) return null;
  if (intent.operation === "verify") {
    return (await resolveProvisionContext(ctx, intent))
      ? { kind: "verify", binding }
      : { kind: "discard", binding };
  }
  const retained = await resolveRetainedBinding(ctx, intent);
  return retained ? { kind: "discard", binding: retained } : null;
}

export async function claimProvision(
  ctx: MutationCtx,
  { intentId }: ProvisionArgs,
): Promise<ProvisionWork | null> {
  const now = Date.now();
  const intent = await ctx.db.get(intentId);
  if (!intent || intent.status === "COMPLETED" || intent.status === "DEAD_LETTER") return null;
  if (intent.status === "RUNNING") {
    if ((intent.leaseExpiresAt ?? 0) > now) return null;
    await retry(ctx, intent, now);
    return null;
  }
  if (intent.status !== "PENDING" || intent.notBefore > now) return null;
  if (
    hasUnresolvedChapterRoomPrepare(intent) &&
    (intent.operation === "prepare" ||
      (intent.operation === "discard" && intent.reconciledAt !== undefined))
  ) {
    if (intent.operation === "prepare") await fenceChapterRoomPrepare(ctx, intent, now);
    else await finishRetainedDiscard(ctx, intent, now, "legacy_prepare_outcome_uncertain");
    return null;
  }
  if (intent.attempt >= chapterProvisionMaxAttempts) {
    await exhaustProvision(ctx, intent, now);
    return null;
  }
  if (intent.operation === "prepare" && intent.roomSid !== undefined) {
    // Exactly one provider SID may be bound to a preparation; a preparation phase that already
    // holds a SID is corrupt or ambiguous and must never be replaced silently.
    await terminate(ctx, intent, now, "DEAD_LETTER", "binding_invalid");
    return null;
  }

  const work = await resolveWork(ctx, intent);
  if (!work) {
    if (intent.operation === "discard" && intent.reconciledAt !== undefined) {
      await finishRetainedDiscard(ctx, intent, now, "authority_lost");
    } else {
      await terminate(ctx, intent, now, "DEAD_LETTER", "authority_invalid");
    }
    return null;
  }
  const attempt = intent.attempt + 1;
  // A verify phase whose authority is gone becomes a safe exact-SID reconciliation; it never
  // re-prepares and can never fall back to an unauthenticated room.
  const operation = work.kind;
  const fenceReason =
    intent.operation === "verify" && operation === "discard"
      ? (intent.fenceReason ?? "authority_lost")
      : undefined;
  if (operation === "prepare") {
    const retiredRoomGenerations = intent.retiredRoomGenerations ?? [];
    if (retiredRoomGenerations.length >= chapterProvisionMaxAttempts) {
      await exhaustProvision(ctx, intent, now);
      return null;
    }
    const discarded = intent.operation === "discard";
    await ctx.db.patch(intent._id, {
      roomGeneration: `${intentId}-${attempt}`,
      prepareAdmission: undefined,
      retiredRoomGenerations: [
        ...retiredRoomGenerations,
        {
          roomGeneration: intent.roomGeneration ?? "legacy",
          reason: discarded ? "DISCARDED" : "FENCED",
        },
      ],
      // Retain the receipt in history while invalidating the old binding as current evidence.
      ...(discarded
        ? {
            roomSid: undefined,
            chapterRoomName: undefined,
            remoteParticipantId: undefined,
            childParticipantId: undefined,
            supervisorParticipantId: undefined,
            reconciledAt: undefined,
          }
        : {}),
    });
  }
  await hold(ctx, intent, operation, attempt, now, fenceReason);
  if (work.kind === "prepare") {
    return { kind: "prepare", intentId, attempt, ...prepareRequest(intent) };
  }
  return work.kind === "verify"
    ? { kind: "verify", intentId, attempt, binding: work.binding }
    : { kind: "discard", intentId, attempt, binding: work.binding };
}

export async function heartbeatProvision(
  ctx: MutationCtx,
  lease: ProvisionLease,
): Promise<ProvisionWork | null> {
  const now = Date.now();
  const intent = await heldLease(ctx, lease, now);
  if (!intent) return null;

  const work = await resolveWork(ctx, intent);
  if (!work) {
    if (intent.operation === "prepare") await fenceChapterRoomPrepare(ctx, intent, now);
    else await terminate(ctx, intent, now, "DEAD_LETTER", "authority_invalid");
    return null;
  }
  const operation = work.kind;
  const fenceReason =
    intent.operation === "verify" && operation === "discard"
      ? (intent.fenceReason ?? "authority_lost")
      : undefined;
  if (intent.heartbeatAt !== now || intent.operation !== operation) {
    const leaseExpiresAt = now + chapterProvisionLeaseMs;
    await ctx.db.patch(intent._id, {
      operation,
      heartbeatAt: now,
      leaseExpiresAt,
      ...(fenceReason === undefined ? {} : { fenceReason }),
      updatedAt: now,
    });
    await schedule(ctx, intent._id, leaseExpiresAt);
  }
  if (work.kind === "prepare") {
    return {
      kind: "prepare",
      intentId: intent._id,
      attempt: lease.attempt,
      ...prepareRequest(intent),
    };
  }
  return work.kind === "verify"
    ? { kind: "verify", intentId: intent._id, attempt: lease.attempt, binding: work.binding }
    : { kind: "discard", intentId: intent._id, attempt: lease.attempt, binding: work.binding };
}

async function readLivePreparation(
  ctx: MutationCtx,
  intent: Intent,
): Promise<ChapterMediaView | null> {
  const siblings = await ctx.db
    .query("chapterProvisionIntents")
    .withIndex("by_chapter", (q) => q.eq("chapterId", intent.chapterId))
    .take(2);
  if (
    siblings.length !== 1 ||
    siblings[0]._id !== intent._id ||
    !(await resolveProvisionContext(ctx, intent))
  ) {
    return null;
  }
  try {
    return await prepareChapterMedia(ctx, prepareRequest(intent));
  } catch (error) {
    if (!chapterMediaDenialCode(error)) throw error;
    return null;
  }
}

/** Persist the full trusted binding before the action can send it to the Web boundary. */
export async function dispatchChapterRoomPrepare(
  ctx: MutationCtx,
  args: ProvisionLease,
): Promise<ChapterRoomAdmissionRequest | null> {
  const now = Date.now();
  const intent = await heldLease(ctx, args, now);
  if (
    !intent ||
    intent.operation !== "prepare" ||
    !intent.roomGeneration ||
    intent.prepareAdmission !== undefined ||
    intent.roomSid !== undefined
  ) {
    return null;
  }
  const view = await readLivePreparation(ctx, intent);
  if (!view) {
    await fenceChapterRoomPrepare(ctx, intent, now);
    return null;
  }
  const { environment, callId, chapterId, authorityRevision, chapterRoomName } = view;
  const { remoteParticipantId, childParticipantId, supervisorParticipantId } = view;
  const binding = {
    environment,
    callId,
    chapterId,
    authorityRevision,
    chapterRoomName,
    remoteParticipantId,
    childParticipantId,
    supervisorParticipantId,
  };
  if (!isCanonicalBinding(binding, false) || !matchesPreparedView(binding, view, intent)) {
    await fenceChapterRoomPrepare(ctx, intent, now);
    return null;
  }
  await ctx.db.patch(intent._id, {
    prepareAdmission: { attempt: args.attempt, state: "READY", binding },
    updatedAt: now,
  });
  return { ...args, roomGeneration: intent.roomGeneration, binding };
}

type PrepareAdmissionCommand = Omit<ChapterRoomAdmissionRequest, "intentId"> & ProvisionLease;
type PrepareSettlementCommand = Omit<ChapterRoomSettlementRequest, "intentId"> & ProvisionLease;

/** Serialize provider entry with lease expiry, cancellation, consent and handoff authority. */
export async function admitChapterRoomPrepare(ctx: MutationCtx, args: PrepareAdmissionCommand) {
  const now = Date.now();
  const intent = await heldLease(ctx, args, now);
  const admission = intent?.prepareAdmission;
  if (
    !intent ||
    intent.operation !== "prepare" ||
    admission?.state !== "READY" ||
    !matchesChapterRoomAdmission(intent, args)
  ) {
    return { admitted: false };
  }
  const view = await readLivePreparation(ctx, intent);
  if (!view || !matchesPreparedView(args.binding, view, intent)) {
    await fenceChapterRoomPrepare(ctx, intent, now);
    return { admitted: false };
  }
  await ctx.db.patch(intent._id, {
    prepareAdmission: { ...admission, state: "ADMITTED" },
    updatedAt: now,
  });
  return { admitted: true };
}

/** Save an exact success even after lease expiry, without ever reopening fenced authority. */
export async function settleChapterRoomPrepare(ctx: MutationCtx, args: PrepareSettlementCommand) {
  const now = Date.now();
  const intent = await ctx.db.get(args.intentId);
  if (!intent || process.env.APP_ENV !== intent.environment) return false;
  const bindingDigest = await roomBindingDigest(args.binding);
  const receipts = intent.settledPrepareReceipts ?? [];
  const receipt = receipts.find(
    (entry) => entry.attempt === args.attempt && entry.roomGeneration === args.roomGeneration,
  );
  if (receipt) return receipt.bindingDigest === bindingDigest && receipt.roomSid === args.roomSid;
  const binding = { ...args.binding, roomSid: args.roomSid };
  if (
    intent.operation !== "prepare" ||
    intent.prepareAdmission?.state !== "ADMITTED" ||
    !matchesChapterRoomAdmission(intent, args) ||
    !isCanonicalBinding(binding, true)
  ) {
    return false;
  }
  const live = intent.status === "RUNNING" && (intent.leaseExpiresAt ?? 0) > now;
  const view = live ? await readLivePreparation(ctx, intent) : null;
  const canVerify = view !== null && matchesPreparedView(binding, view, intent);
  const operation = canVerify ? "verify" : "discard";
  const leaseExpiresAt = now + chapterProvisionLeaseMs;
  await ctx.db.patch(intent._id, {
    operation,
    status: live ? "RUNNING" : "PENDING",
    notBefore: now,
    chapterRoomName: binding.chapterRoomName,
    remoteParticipantId: binding.remoteParticipantId,
    childParticipantId: binding.childParticipantId,
    supervisorParticipantId: binding.supervisorParticipantId,
    roomSid: binding.roomSid,
    // The receipt resolves the single admitted attempt. A stale result only permits cleanup.
    prepareAdmission: undefined,
    settledPrepareReceipts: [
      ...receipts,
      {
        attempt: args.attempt,
        roomGeneration: args.roomGeneration,
        roomSid: args.roomSid,
        bindingDigest,
      },
    ],
    fenceReason: canVerify ? intent.fenceReason : "authority_lost",
    heartbeatAt: live ? now : undefined,
    leaseExpiresAt: live ? leaseExpiresAt : undefined,
    updatedAt: now,
  });
  await schedule(ctx, intent._id, live ? leaseExpiresAt : now);
  return true;
}

/** Marks the exact verified room complete, or fences it for discard if authority changed. */
export async function completeProvision(
  ctx: MutationCtx,
  lease: ProvisionLease,
): Promise<CompleteOutcome> {
  const now = Date.now();
  const intent = await heldLease(ctx, lease, now);
  if (!intent || intent.operation !== "verify") return { kind: "terminal" };
  const binding = persistedBinding(intent);
  if (!binding) {
    await terminate(ctx, intent, now, "DEAD_LETTER", "binding_invalid");
    return { kind: "terminal" };
  }

  let view: ChapterMediaView;
  try {
    view = await prepareChapterMedia(ctx, prepareRequest(intent));
  } catch (error) {
    const code = chapterMediaDenialCode(error);
    if (!code) throw error;
    await ctx.db.patch(intent._id, {
      operation: "discard",
      fenceReason: intent.fenceReason ?? code,
      heartbeatAt: now,
      leaseExpiresAt: now + chapterProvisionLeaseMs,
      updatedAt: now,
    });
    await schedule(ctx, intent._id, now + chapterProvisionLeaseMs);
    return { kind: "discard", binding };
  }
  if (!matchesPreparedView(binding, view, intent)) {
    await queueTerminalCleanup(ctx, intent, now, "provider_invalid");
    return { kind: "terminal" };
  }

  await ctx.db.patch(intent._id, {
    status: "COMPLETED",
    completedAt: now,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    updatedAt: now,
  });
  await ctx.db.insert("auditLogs", {
    action: "chapter.room.prepared",
    targetType: "chapter_room_provision",
    targetId: intent._id,
    metadata: {
      callVersion: intent.callVersion,
      authorityRevision: intent.handoffRevision,
      consentGrantVersion: intent.consentGrantVersion,
    },
    createdAt: now,
  });
  return { kind: "completed", binding };
}

/**
 * Settles a guarded discard. A fenced binding ends in a dead letter; a room that merely vanished
 * between preparation and verification keeps its absence receipt until a new prepare is leased.
 * The provider route only confirms absence for the exact SID, so another
 * attempt's live room is never deleted.
 */
export async function settleProvisionDiscard(
  ctx: MutationCtx,
  args: ProvisionLease & { removed: boolean; reason?: TransportFailureReason },
): Promise<DiscardOutcome> {
  const now = Date.now();
  const intent = await heldLease(ctx, args, now);
  if (!intent || intent.operation !== "discard") return { kind: "retry" };
  if (!(await resolveRetainedBinding(ctx, intent))) {
    await terminate(ctx, intent, now, "DEAD_LETTER", "binding_invalid");
    return { kind: "terminal" };
  }
  if (!args.removed) {
    if (args.reason === "invalid") {
      await terminate(ctx, intent, now, "DEAD_LETTER");
      await ctx.db.patch(intent._id, { terminalReason: "provider_invalid" });
      return { kind: "terminal" };
    }
    await retry(ctx, intent, now);
    return { kind: "retry" };
  }
  if (intent.fenceReason !== undefined) {
    await ctx.db.patch(intent._id, { reconciledAt: now, updatedAt: now });
    await terminate(ctx, intent, now, "DEAD_LETTER");
    return { kind: "reconciled" };
  }
  await retainDiscardForReprepare(ctx, intent, now);
  return { kind: "reprepared" };
}

export async function failProvision(ctx: MutationCtx, args: FailArgs): Promise<FailureOutcome> {
  const now = Date.now();
  const intent = await heldLease(ctx, args, now);
  if (!intent) return { kind: "retry" };
  if (intent.operation === "prepare" && hasUnresolvedChapterRoomPrepare(intent)) {
    await fenceChapterRoomPrepare(ctx, intent, now);
    return { kind: "terminal" };
  }
  if (args.reason === "unavailable") {
    await retry(ctx, intent, now);
    return { kind: "retry" };
  }
  if (args.reason === "invalid" && intent.operation === "verify") {
    await queueTerminalCleanup(ctx, intent, now, "provider_invalid");
    return { kind: "terminal" };
  }
  if (args.reason === "conflict" && intent.operation === "verify") {
    // The exact room either vanished or no longer matches the persisted SID. Reconciliation is
    // limited to that exact SID and only clears the binding after confirmed absence.
    const binding = persistedBinding(intent);
    if (!binding) {
      await terminate(ctx, intent, now, "DEAD_LETTER", "binding_invalid");
      return { kind: "terminal" };
    }
    await ctx.db.patch(intent._id, {
      operation: "discard",
      heartbeatAt: now,
      leaseExpiresAt: now + chapterProvisionLeaseMs,
      updatedAt: now,
    });
    await schedule(ctx, intent._id, now + chapterProvisionLeaseMs);
    return { kind: "discard", binding };
  }
  const fenceReason =
    args.reason === "denied"
      ? typeof args.code === "string" && /^chapter_media_[a-z_]{1,64}$/.test(args.code)
        ? args.code
        : "authority_invalid"
      : args.reason === "conflict"
        ? "provider_conflict"
        : "provider_invalid";
  if (intent.operation === "prepare") {
    await ctx.db.patch(intent._id, { prepareAdmission: fencedPrepareAdmission(intent) });
  }
  await terminate(ctx, intent, now, "DEAD_LETTER", fenceReason);
  return { kind: "terminal" };
}

export async function recoverProvisions(ctx: MutationCtx) {
  const now = Date.now();
  const [pending, abandoned, cleanup] = await Promise.all([
    ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_status_not_before", (q) => q.eq("status", "PENDING").lte("notBefore", now))
      .take(batchSize),
    ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_status_lease", (q) => q.eq("status", "RUNNING").lte("leaseExpiresAt", now))
      .take(batchSize),
    ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_cleanup_due", (q) => q.gte("cleanupDueAt", 0).lte("cleanupDueAt", now))
      .take(batchSize),
  ]);
  for (const intent of abandoned) await retry(ctx, intent, now);
  for (const intent of pending) await schedule(ctx, intent._id, now);
  for (const intent of cleanup) {
    await ctx.scheduler.runAt(now, processCleanup, { intentId: intent._id });
  }
}

function readChapterRoomConfig(environment: ProvisionEnvironment) {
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

function isSuccessResponse(
  body: unknown,
  operation: ChapterRoomOperation,
  binding: ChapterRoomBinding,
): body is ChapterRoomResponse {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const candidate = body as Record<string, unknown>;
  const keys = Object.keys(candidate);
  if (
    keys.length !== 3 ||
    !keys.every((key) => key === "operation" || key === "chapterRoomName" || key === "roomSid") ||
    candidate.operation !== operation ||
    candidate.chapterRoomName !== binding.chapterRoomName ||
    typeof candidate.roomSid !== "string" ||
    !opaqueId.test(candidate.roomSid)
  ) {
    return false;
  }
  return operation === "prepare" || candidate.roomSid === binding.roomSid;
}

export async function requestChapterRoom(
  ...command:
    | [operation: "prepare", admission: ChapterRoomAdmissionRequest]
    | [operation: "verify" | "discard", binding: VerifiedChapterRoomBinding]
): Promise<ChapterRoomTransport> {
  const [operation, input] = command;
  const binding = operation === "prepare" ? input.binding : input;
  if (!isCanonicalBinding(binding, operation !== "prepare")) {
    return { ok: false, reason: "invalid" };
  }
  const config = readChapterRoomConfig(binding.environment);
  if (!config) return { ok: false, reason: "unavailable" };

  const wire = operation === "prepare" ? { operation, ...input } : { operation, binding };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = (async (): Promise<ChapterRoomTransport> => {
    const response = await fetch(new URL("/api/internal/chapter-room", config.origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(wire),
      redirect: "error",
      signal: controller.signal,
    });
    if (response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "invalid" };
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
    if (!isSuccessResponse(body, operation, binding)) {
      return { ok: false, reason: "unavailable" };
    }
    return { ok: true, response: body };
  })().catch((): ChapterRoomTransport => ({ ok: false, reason: "unavailable" }));

  const deadline = new Promise<ChapterRoomTransport>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, reason: "unavailable" });
    }, chapterProvisionTimeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });

  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
