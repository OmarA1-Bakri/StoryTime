import {
  processorDeletionResultSchema,
  processorDeletionTaskSchema,
  type ProcessorDeletionTask,
} from "../../packages/validators/src/processorDeletion";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

type Request = Doc<"chapterDeletionRequests">;
type Target = Doc<"chapterProcessorDeletionTargets">;
type ReadContext = Pick<QueryCtx, "db">;
type WriteContext = Pick<MutationCtx, "db">;
type Fence = { deletionId: Request["_id"]; targetId: Target["_id"]; attempt: number };
type Registration = {
  deletionId: Request["_id"];
  chapterId: Id<"chapters">;
  targetDigest: string;
  mode: ProcessorDeletionTask["mode"];
};

const leaseMs = 60_000;
const maxLeaseMs = 300_000;
const retryMs = 5_000;
const syntheticRetentionMs = 120_000;
const maxAttempts = 8;

export function chapterDeletionSandboxEnvironment() {
  const env = process.env.APP_ENV;
  return env === "development" || env === "test" ? env : null;
}

export async function activeChapterDeletionRequest(ctx: ReadContext, id: Request["_id"]) {
  const env = chapterDeletionSandboxEnvironment();
  if (!env) return null;
  const request = await ctx.db.get(id);
  if (!request || request.environment !== env || request.status === "completed") return null;
  const [chapter, call] = await Promise.all([
    ctx.db.get(request.chapterId),
    ctx.db.get(request.callId),
  ]);
  if (
    chapter?.status !== "DELETING" ||
    chapter.familyId !== request.familyId ||
    chapter.profileId !== request.profileId ||
    call?.chapterId !== request.chapterId ||
    call.environment !== request.environment ||
    call.familyId !== request.familyId ||
    call.profileId !== request.profileId
  )
    return null;
  return { request, chapter, call };
}

async function sha256(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function matchesRequest(target: Target, request: Request) {
  return (
    target.deletionId === request._id &&
    target.chapterId === request.chapterId &&
    target.environment === request.environment
  );
}

export async function registerProcessorDeletionTarget(
  ctx: WriteContext,
  { deletionId, chapterId, targetDigest, mode }: Registration,
  now = Date.now(),
) {
  const active = await activeChapterDeletionRequest(ctx, deletionId);
  if (!active || active.request.chapterId !== chapterId) return null;
  const { request } = active;
  const operationDigest = await sha256(
    JSON.stringify([
      "storytime:synthetic-processor-deletion-operation:v1",
      request.environment,
      deletionId,
      chapterId,
      targetDigest,
      mode,
    ]),
  );
  if (
    !processorDeletionTaskSchema.safeParse({ targetDigest, operationDigest, attempt: 1, mode })
      .success
  )
    return null;
  const existing = await ctx.db
    .query("chapterProcessorDeletionTargets")
    .withIndex("by_deletion_target", (q) =>
      q.eq("deletionId", deletionId).eq("targetDigest", targetDigest),
    )
    .unique();
  if (existing)
    return matchesRequest(existing, request) && existing.operationDigest === operationDigest
      ? existing._id
      : null;

  // The index read below and reconciliation's target index read fence admission against content.
  const progress = await ctx.db
    .query("chapterPurgeProgress")
    .withIndex("by_deletion", (q) => q.eq("deletionId", deletionId))
    .unique();
  if (progress?.step === "content") return null;
  return ctx.db.insert("chapterProcessorDeletionTargets", {
    schemaVersion: 1,
    deletionId,
    chapterId,
    environment: request.environment,
    targetDigest,
    operationDigest,
    mode,
    ...(mode === "expiry" ? { expiryDeadline: now + syntheticRetentionMs } : {}),
    phase: "request",
    state: "open",
    attempt: 0,
    dueAt: now,
  });
}

export async function processorDeletionHold(ctx: ReadContext, id: Request["_id"]) {
  const find = (state: "dead_letter" | "open") =>
    ctx.db
      .query("chapterProcessorDeletionTargets")
      .withIndex("by_deletion_state_due", (q) => q.eq("deletionId", id).eq("state", state))
      .first();
  const [failed, pending] = await Promise.all([find("dead_letter"), find("open")]);
  return failed?.state ?? pending?.state ?? null;
}

export async function claimProcessorDeletion(
  ctx: WriteContext,
  id: Request["_id"],
  now = Date.now(),
) {
  const active = await activeChapterDeletionRequest(ctx, id);
  if (!active) return null;
  const target = await ctx.db
    .query("chapterProcessorDeletionTargets")
    .withIndex("by_deletion_state_due", (q) =>
      q.eq("deletionId", id).eq("state", "open").lte("dueAt", now),
    )
    .first();
  if (!target || !matchesRequest(target, active.request)) return null;
  if (target.attempt >= maxAttempts) {
    await ctx.db.patch(target._id, { state: "dead_letter", lease: undefined, dueAt: now });
    return null;
  }

  const { targetDigest, operationDigest, mode, phase } = target;
  const attempt = target.attempt + 1;
  await ctx.db.patch(target._id, {
    attempt,
    dueAt: now + leaseMs,
    lease: { heartbeatAt: now, absoluteExpiry: now + maxLeaseMs, authorized: false },
  });
  return {
    lease: { deletionId: id, targetId: target._id, attempt },
    phase,
    task: { targetDigest, operationDigest, attempt, mode } satisfies ProcessorDeletionTask,
  };
}

async function fencedTarget(ctx: ReadContext, fence: Fence) {
  const environment = chapterDeletionSandboxEnvironment();
  if (!environment || !Number.isSafeInteger(fence.attempt) || fence.attempt < 1) return null;
  const request = await ctx.db.get(fence.deletionId);
  if (!request || request.environment !== environment) return null;
  const target = await ctx.db.get(fence.targetId);
  return target?.attempt === fence.attempt && matchesRequest(target, request) ? target : null;
}

function liveLease(target: Target, now: number) {
  const lease = target.lease;
  return target.state === "open" && target.dueAt > now && lease && lease.absoluteExpiry > now
    ? lease
    : null;
}

export async function authorizeProcessorDeletion(
  ctx: WriteContext,
  fence: Fence,
  now = Date.now(),
) {
  const target = await fencedTarget(ctx, fence);
  if (!target) return false;
  const lease = liveLease(target, now);
  if (!lease || !(await activeChapterDeletionRequest(ctx, fence.deletionId))) return false;
  if (!lease.authorized) await ctx.db.patch(target._id, { lease: { ...lease, authorized: true } });
  return true;
}

export async function heartbeatProcessorDeletion(
  ctx: WriteContext,
  fence: Fence,
  now = Date.now(),
) {
  const target = await fencedTarget(ctx, fence);
  if (!target) return false;
  const lease = liveLease(target, now);
  if (!lease || !(await activeChapterDeletionRequest(ctx, fence.deletionId))) return false;
  await ctx.db.patch(target._id, {
    dueAt: Math.min(now + leaseMs, lease.absoluteExpiry),
    lease: { ...lease, heartbeatAt: now },
  });
  return true;
}

export async function settleProcessorDeletion(
  ctx: WriteContext,
  fence: Fence,
  input: unknown,
  now = Date.now(),
) {
  const parsed = processorDeletionResultSchema.safeParse(input);
  if (!parsed.success) return "stale";
  const target = await fencedTarget(ctx, fence);
  const result = parsed.data;
  if (
    !target ||
    target.targetDigest !== result.targetDigest ||
    target.operationDigest !== result.operationDigest ||
    target.mode !== result.mode ||
    target.attempt !== result.attempt
  )
    return "stale";

  const { state } = result;
  const evidenceDigest = "evidenceDigest" in result ? result.evidenceDigest : undefined;
  const previous = target.settlement;
  if (previous?.attempt === target.attempt)
    return previous.state === state && previous.evidenceDigest === evidenceDigest
      ? "duplicate"
      : "stale";
  if (
    !liveLease(target, now)?.authorized ||
    !(await activeChapterDeletionRequest(ctx, fence.deletionId))
  )
    return "stale";

  const confirmed = state === "confirmed" || state === "expiry_confirmed";
  const expiry = target.mode === "expiry";
  if (
    state !== "unsupported" &&
    expiry !== (state === "expiry_pending" || state === "expiry_confirmed")
  )
    return "stale";
  if (confirmed) {
    if (
      target.phase !== "verify" ||
      (expiry && (target.expiryDeadline === undefined || now < target.expiryDeadline)) ||
      evidenceDigest !==
        (await sha256(
          `storytime:synthetic-processor-deletion:v1:${result.operationDigest}:${result.targetDigest}:${state}`,
        ))
    )
      return "stale";
  }

  const deadLetter = state === "unsupported" || target.attempt >= maxAttempts;
  await ctx.db.patch(target._id, {
    state: confirmed ? "confirmed" : deadLetter ? "dead_letter" : "open",
    phase: state === "unsupported" ? target.phase : "verify",
    dueAt: confirmed || deadLetter ? now : Math.max(now + retryMs, target.expiryDeadline ?? 0),
    lease: undefined,
    settlement: {
      attempt: result.attempt,
      state,
      ...(evidenceDigest ? { evidenceDigest } : {}),
      settledAt: now,
    },
  });
  return "committed";
}
