import { privacyExportCommandSchema } from "../../packages/validators/src/privacyExport";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  auditPrivacyExport,
  exportOwnerMembership,
  privacyExportEnvironment,
  queryExportJobs,
  schedulePrivacyExport,
  syntheticPrivacyExportPolicy,
  type PrivacyExportJob,
} from "./privacyExportJobs";

type ExportRequest = Doc<"privacyExportRequests">;

export const privacyExportRecoveryBatchSize = 25;

export function matchesPrivacyExportOwnerMembership(
  row: Pick<ExportRequest, "ownerMembershipId" | "createdAt">,
  membership: Pick<Doc<"familyMembers">, "_id" | "createdAt">,
) {
  if (row.ownerMembershipId !== undefined) return row.ownerMembershipId === membership._id;
  // A legacy receipt can only bind to a canonical membership established before the request.
  return Number.isSafeInteger(membership.createdAt) && membership.createdAt < row.createdAt;
}

async function finishUnscheduledExport(
  ctx: MutationCtx,
  row: ExportRequest,
  job: PrivacyExportJob | null,
  status: "expired" | "failed",
  updatedAt: number,
  now: number,
) {
  if (job?.status === "QUEUED" && Number.isSafeInteger(job.version + 1)) {
    await ctx.db.patch(job._id, {
      status: "CANCELLED",
      lease: undefined,
      version: job.version + 1,
      completedAt: now,
      updatedAt: now,
    });
  }
  const patch = { status, updatedAt, version: row.version + 1 };
  await ctx.db.patch(row._id, patch);
  await auditPrivacyExport(ctx, row, status, now);
  return { ...row, ...patch };
}

export async function recoverUnscheduledPrivacyExport(
  ctx: MutationCtx,
  row: ExportRequest,
  now: number,
): Promise<ExportRequest> {
  if (
    row.environment !== privacyExportEnvironment() ||
    row.status !== "queued" ||
    row.expiresAt !== undefined
  ) {
    return row;
  }

  // A malformed or ambiguous job must not block subsequent rows or be mutated by recovery.
  const jobs = await queryExportJobs(ctx, row._id).take(2);
  const candidate = jobs[0];
  const job =
    jobs.length === 1 &&
    candidate.kind === "PRIVACY_EXPORT" &&
    candidate.environment === row.environment &&
    candidate.payload.requestId === row._id
      ? candidate
      : null;
  const expiresAt = row.createdAt + syntheticPrivacyExportPolicy.lifetimeMs;
  if (
    !Number.isSafeInteger(expiresAt) ||
    !Number.isSafeInteger(row.createdAt) ||
    row.createdAt < 0 ||
    row.createdAt > now
  ) {
    return finishUnscheduledExport(ctx, row, job, "failed", now, now);
  }
  if (now >= expiresAt) return finishUnscheduledExport(ctx, row, job, "expired", expiresAt, now);

  if (
    job?.status !== "QUEUED" ||
    job.lease !== undefined ||
    !Number.isSafeInteger(job.version + 1) ||
    job.version < 1 ||
    !Number.isSafeInteger(job.notBefore) ||
    job.notBefore < row.createdAt ||
    job.notBefore >= expiresAt ||
    !privacyExportCommandSchema.safeParse({ familyId: row.familyId, requestId: row.requestId })
      .success ||
    row.requestKey !== row.requestId.toLowerCase()
  ) {
    return finishUnscheduledExport(ctx, row, job, "failed", now, now);
  }

  const requests = await ctx.db
    .query("privacyExportRequests")
    .withIndex("by_requester_request", (q) =>
      q.eq("requestedByUserId", row.requestedByUserId).eq("requestKey", row.requestKey),
    )
    .take(2);
  const membership =
    requests.length === 1
      ? await exportOwnerMembership(ctx, row.familyId, row.requestedByUserId)
      : null;
  if (!membership || !matchesPrivacyExportOwnerMembership(row, membership)) {
    return finishUnscheduledExport(ctx, row, job, "failed", now, now);
  }

  // The expiry marker and both scheduled deliveries commit in the same transaction.
  const patch = { ownerMembershipId: membership._id, expiresAt, version: row.version + 1 };
  await ctx.db.patch(row._id, patch);
  await schedulePrivacyExport(
    ctx,
    row._id,
    { jobId: job._id, version: job.version },
    expiresAt,
    Math.max(now, job.notBefore),
  );
  await ctx.db.insert("auditLogs", {
    actorUserId: row.requestedByUserId,
    action: "privacy.export.recovered",
    targetType: "privacyExportRequest",
    targetId: row._id,
    createdAt: now,
  });
  return { ...row, ...patch };
}

export async function recoverUnscheduledPrivacyExports(ctx: MutationCtx, now: number) {
  const environment = privacyExportEnvironment();
  if (!environment) return;
  const rows = await ctx.db
    .query("privacyExportRequests")
    .withIndex("by_environment_status_expiry", (q) =>
      q.eq("environment", environment).eq("status", "queued").eq("expiresAt", undefined),
    )
    .take(privacyExportRecoveryBatchSize);
  for (const row of rows) await recoverUnscheduledPrivacyExport(ctx, row, now);
}
