import { familyTenantMetadataSchema } from "@storytime/validators";
import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireCanonicalOwnerMembership } from "./familyMembership";

type Context = MutationCtx | QueryCtx;
type ExportRequest = Doc<"privacyExportRequests">;
export type PrivacyExportJob = Extract<Doc<"jobs">, { kind: "PRIVACY_EXPORT" }>;
export type ExportJobFence = { jobId: Id<"jobs">; version: number };

export const syntheticPrivacyExportPolicy = {
  version: "synthetic_v1",
  lifetimeMs: 15 * 60_000,
  requestLimit: 3,
  rateWindowMs: 60 * 60_000,
} as const;
const leaseWindowMs = 30_000;
const retryDelayMs = 5_000;
const expiryArchiveBatchSize = 8;

const claimRef = makeFunctionReference<"mutation", ExportJobFence>("privacyExportJobs:claim");
const heartbeatRef = makeFunctionReference<"mutation", ExportJobFence>(
  "privacyExportJobs:heartbeat",
);
const publishRef = makeFunctionReference<"mutation", ExportJobFence>("privacyExportJobs:publish");
const recoverRef = makeFunctionReference<"mutation", ExportJobFence>("privacyExportJobs:recover");
const expireRef = makeFunctionReference<
  "mutation",
  { exportRequestId: Id<"privacyExportRequests"> }
>("privacyExportJobs:expire");

export function privacyExportEnvironment() {
  const environment = process.env.APP_ENV;
  if (
    (environment !== "development" && environment !== "test") ||
    process.env.STORYTIME_PRIVACY_EXPORT_POLICY !== syntheticPrivacyExportPolicy.version
  ) {
    return null;
  }
  return environment;
}

export async function exportOwnerMembership(
  ctx: Context,
  familyId: Id<"families">,
  requesterId: Id<"users">,
) {
  const family = await ctx.db.get(familyId);
  if (
    family?.status !== "active" ||
    family.ownerUserId !== requesterId ||
    !familyTenantMetadataSchema.safeParse(family).success
  ) {
    return null;
  }
  const removal = await ctx.db
    .query("dataRemovalRequests")
    .withIndex("by_requester_scope", (q) =>
      q.eq("requestedByUserId", requesterId).eq("scope", "account"),
    )
    .first();
  if (removal) return null;
  try {
    return await requireCanonicalOwnerMembership(ctx, family);
  } catch (error) {
    if (error instanceof Error && error.message === "family_owner_invariant_broken") return null;
    throw error;
  }
}

export function queryExportJobs(ctx: Context, exportRequestId: ExportRequest["_id"]) {
  return ctx.db
    .query("jobs")
    .withIndex("by_idempotency_key_kind", (q) =>
      q.eq("idempotencyKey", `privacy-export:${exportRequestId}`).eq("kind", "PRIVACY_EXPORT"),
    );
}

export function findPrivacyExportArchive(ctx: Context, exportRequestId: ExportRequest["_id"]) {
  return ctx.db
    .query("privacyExportArchives")
    .withIndex("by_request", (q) => q.eq("exportRequestId", exportRequestId))
    .unique();
}

export async function schedulePrivacyExport(
  ctx: MutationCtx,
  exportRequestId: ExportRequest["_id"],
  fence: ExportJobFence,
  expiresAt: number,
  now: number,
) {
  await ctx.scheduler.runAt(Math.max(now, expiresAt), expireRef, { exportRequestId });
  if (now < expiresAt) await ctx.scheduler.runAt(now, claimRef, fence);
}

export async function auditPrivacyExport(
  ctx: MutationCtx,
  request: Pick<ExportRequest, "_id" | "requestedByUserId">,
  event: "queued" | "ready" | "failed" | "expired",
  now: number,
) {
  await ctx.db.insert("auditLogs", {
    actorUserId: request.requestedByUserId,
    action: `privacy.export.${event}`,
    targetType: "privacyExportRequest",
    targetId: request._id,
    createdAt: now,
  });
}

async function finishJob(
  ctx: MutationCtx,
  job: PrivacyExportJob,
  status: "COMPLETE" | "CANCELLED" | "DEAD_LETTER",
  now: number,
) {
  await ctx.db.patch(job._id, {
    status,
    lease: undefined,
    version: job.version + 1,
    completedAt: now,
    updatedAt: now,
  });
}

async function updateRequest(
  ctx: MutationCtx,
  request: ExportRequest,
  status: ExportRequest["status"],
  now: number,
) {
  await ctx.db.patch(request._id, { status, version: request.version + 1, updatedAt: now });
}

async function failJob(
  ctx: MutationCtx,
  job: PrivacyExportJob,
  request: ExportRequest,
  outcome: "CANCELLED" | "DEAD_LETTER",
  now: number,
) {
  await finishJob(ctx, job, outcome, now);
  await updateRequest(ctx, request, "failed", now);
  await auditPrivacyExport(ctx, request, "failed", now);
}

function isPending(request: ExportRequest) {
  return request.status === "queued" || request.status === "processing";
}

async function loadPending(ctx: MutationCtx, fence: ExportJobFence, now: number) {
  const job = await ctx.db.get(fence.jobId);
  if (job?.kind !== "PRIVACY_EXPORT" || job.version !== fence.version) return null;
  const request = await ctx.db.get(job.payload.requestId);
  if (
    !request ||
    !isPending(request) ||
    request.environment !== job.environment ||
    request.expiresAt === undefined ||
    now >= request.expiresAt
  ) {
    return null;
  }
  return { job, request, expiresAt: request.expiresAt };
}

async function checkJobAuthority(
  ctx: MutationCtx,
  job: PrivacyExportJob,
  request: ExportRequest,
  now: number,
) {
  const membership =
    request.environment === privacyExportEnvironment()
      ? await exportOwnerMembership(ctx, request.familyId, request.requestedByUserId)
      : null;
  if (!membership || membership._id !== request.ownerMembershipId) {
    await failJob(ctx, job, request, "CANCELLED", now);
    return null;
  }
  return membership;
}

export async function claimPrivacyExport(ctx: MutationCtx, fence: ExportJobFence, now: number) {
  const work = await loadPending(ctx, fence, now);
  if (!work) return;
  const { job, request } = work;
  if ((job.status !== "QUEUED" && job.status !== "RETRY_WAIT") || now < job.notBefore) return;
  if (!(await checkJobAuthority(ctx, job, request, now))) return;
  if (job.attempt >= job.maxAttempts) {
    await failJob(ctx, job, request, "DEAD_LETTER", now);
    return;
  }

  const version = job.version + 1;
  const leaseExpiresAt = Math.min(now + leaseWindowMs, work.expiresAt);
  const next = { jobId: job._id, version };
  await ctx.db.patch(job._id, {
    status: "CLAIMED",
    attempt: job.attempt + 1,
    lease: {
      workerId: "convex-privacy-export",
      expiresAt: leaseExpiresAt,
      heartbeatAt: now,
      phase: "starting",
    },
    startedAt: now,
    updatedAt: now,
    version,
  });
  if (request.status === "queued") await updateRequest(ctx, request, "processing", now);
  await ctx.scheduler.runAt(leaseExpiresAt, recoverRef, next);
  await ctx.scheduler.runAt(now, heartbeatRef, next);
}

export async function heartbeatPrivacyExport(ctx: MutationCtx, fence: ExportJobFence, now: number) {
  const work = await loadPending(ctx, fence, now);
  if (!work) return;
  const { job, request } = work;
  if (job.status !== "CLAIMED" || job.lease?.phase !== "starting" || now >= job.lease.expiresAt)
    return;
  if (!(await checkJobAuthority(ctx, job, request, now))) return;

  const version = job.version + 1;
  const leaseExpiresAt = Math.min(now + leaseWindowMs, work.expiresAt);
  const next = { jobId: job._id, version };
  await ctx.db.patch(job._id, {
    lease: { ...job.lease, expiresAt: leaseExpiresAt, heartbeatAt: now, phase: "publishing" },
    updatedAt: now,
    version,
  });
  await ctx.scheduler.runAt(leaseExpiresAt, recoverRef, next);
  await ctx.scheduler.runAt(now, publishRef, next);
}

export async function publishPrivacyExport(ctx: MutationCtx, fence: ExportJobFence, now: number) {
  const work = await loadPending(ctx, fence, now);
  if (!work) return;
  const { job, request } = work;
  if (job.status !== "CLAIMED" || job.lease?.phase !== "publishing" || now >= job.lease.expiresAt)
    return;
  const membership = await checkJobAuthority(ctx, job, request, now);
  if (!membership) return;

  await ctx.db.insert("privacyExportArchives", {
    exportRequestId: request._id,
    expiresAt: work.expiresAt,
    snapshot: {
      schemaVersion: 1,
      policy: syntheticPrivacyExportPolicy.version,
      requestedAt: request.createdAt,
      ownerMembership: { role: "owner", createdAt: membership.createdAt },
    },
  });
  await finishJob(ctx, job, "COMPLETE", now);
  await updateRequest(ctx, request, "ready", now);
  await auditPrivacyExport(ctx, request, "ready", now);
}

export async function recoverPrivacyExport(ctx: MutationCtx, fence: ExportJobFence, now: number) {
  const work = await loadPending(ctx, fence, now);
  if (!work) return;
  const { job, request } = work;
  if (job.status !== "CLAIMED" || !job.lease || now < job.lease.expiresAt) return;
  if (!(await checkJobAuthority(ctx, job, request, now))) return;
  const notBefore = now + retryDelayMs * job.attempt;
  if (job.attempt >= job.maxAttempts || notBefore >= work.expiresAt) {
    await failJob(ctx, job, request, "DEAD_LETTER", now);
    return;
  }

  const version = job.version + 1;
  await ctx.db.patch(job._id, {
    status: "RETRY_WAIT",
    lease: undefined,
    notBefore,
    updatedAt: now,
    version,
  });
  await ctx.scheduler.runAt(notBefore, claimRef, { jobId: job._id, version });
}

export async function expirePrivacyExport(
  ctx: MutationCtx,
  exportRequestId: ExportRequest["_id"],
  now: number,
) {
  const request = await ctx.db.get(exportRequestId);
  if (!request || request.expiresAt === undefined || now < request.expiresAt) return;
  const archives = await ctx.db
    .query("privacyExportArchives")
    .withIndex("by_request", (q) => q.eq("exportRequestId", request._id))
    .take(expiryArchiveBatchSize + 1);
  for (const archive of archives.slice(0, expiryArchiveBatchSize)) {
    await ctx.db.delete(archive._id);
  }
  if (isPending(request)) {
    const jobs = await queryExportJobs(ctx, request._id).take(2);
    const job = jobs[0];
    if (
      jobs.length === 1 &&
      job.kind === "PRIVACY_EXPORT" &&
      job.payload.requestId === request._id &&
      job.environment === request.environment &&
      (job.status === "QUEUED" || job.status === "CLAIMED" || job.status === "RETRY_WAIT")
    ) {
      await finishJob(ctx, job, "CANCELLED", now);
    }
  }
  if (request.status !== "expired" && request.status !== "failed") {
    await updateRequest(ctx, request, "expired", now);
    await auditPrivacyExport(ctx, request, "expired", now);
  }
  if (archives.length > expiryArchiveBatchSize) {
    // Re-read the indexed head because account cleanup can remove rows between deliveries.
    await ctx.scheduler.runAt(now, expireRef, { exportRequestId: request._id });
  }
}
