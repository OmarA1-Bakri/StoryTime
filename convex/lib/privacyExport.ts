import { ConvexError } from "convex/values";
import type { z } from "zod";
import {
  privacyExportCommandSchema,
  privacyExportLatestSchema,
  type privacyExportStatusSchema,
} from "../../packages/validators/src/privacyExport";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { optionalAdultSession } from "./chapterVault";
import { DomainError } from "./errors";
import {
  auditPrivacyExport,
  exportOwnerMembership,
  findPrivacyExportArchive,
  privacyExportEnvironment,
  schedulePrivacyExport,
  syntheticPrivacyExportPolicy,
} from "./privacyExportJobs";
import {
  matchesPrivacyExportOwnerMembership,
  recoverUnscheduledPrivacyExport,
} from "./privacyExportRecovery";
import { requireRecentAuthentication } from "./recentAuth";

type Context = MutationCtx | QueryCtx;
type Target = { familyId: Id<"families">; requestId: string };
type Status = z.infer<typeof privacyExportStatusSchema>;
type ExportRequest = Doc<"privacyExportRequests">;
type ErrorCode =
  | "privacy_export_denied"
  | "privacy_export_request_invalid"
  | "privacy_export_request_conflict"
  | "privacy_export_rate_limited"
  | "privacy_export_unavailable"
  | "recent_authentication_required";

function fail(code: ErrorCode): never {
  throw new ConvexError({ code });
}

async function currentFamilyOwner(ctx: Context, familyId: Id<"families">) {
  const environment = privacyExportEnvironment();
  if (!environment) return null;
  const session = await optionalAdultSession(ctx);
  if (!session || session.environment !== environment) return null;

  const membership = await exportOwnerMembership(ctx, familyId, session.adult._id);
  return membership ? { ...session, membership } : null;
}

function requesterRequests(ctx: Context, requesterId: Id<"users">, requestKey: string) {
  return ctx.db
    .query("privacyExportRequests")
    .withIndex("by_requester_request", (q) =>
      q.eq("requestedByUserId", requesterId).eq("requestKey", requestKey),
    )
    .take(2);
}

function statusOf(row: ExportRequest, now: number): Status {
  const { requestId, status, updatedAt } = row;
  const deadline = row.expiresAt ?? row.createdAt + syntheticPrivacyExportPolicy.lifetimeMs;
  if (status !== "failed" && status !== "expired" && now >= deadline) {
    return { requestId, status: "expired", updatedAt: deadline };
  }
  return { requestId, status, updatedAt };
}

async function authorizedRequest(ctx: Context, target: Target): Promise<ExportRequest | null> {
  if (!privacyExportCommandSchema.safeParse(target).success) return null;
  const session = await currentFamilyOwner(ctx, target.familyId);
  if (!session) return null;

  const rows = await requesterRequests(ctx, session.adult._id, target.requestId.toLowerCase());
  const row = rows[0];
  return rows.length === 1 &&
    row.familyId === target.familyId &&
    row.environment === session.environment &&
    matchesPrivacyExportOwnerMembership(row, session.membership)
    ? row
    : null;
}

export async function readPrivacyExportStatus(ctx: QueryCtx, target: Target, now: number) {
  const row = await authorizedRequest(ctx, target);
  return row ? statusOf(row, now) : null;
}

export async function readLatestPrivacyExport(
  ctx: QueryCtx,
  familyId: Id<"families">,
  now: number,
) {
  if (!privacyExportLatestSchema.safeParse({ familyId }).success) return null;
  const session = await currentFamilyOwner(ctx, familyId);
  if (!session) return null;
  const row = await ctx.db
    .query("privacyExportRequests")
    .withIndex("by_requester_family_environment_created", (q) =>
      q
        .eq("requestedByUserId", session.adult._id)
        .eq("familyId", familyId)
        .eq("environment", session.environment)
        .lte("createdAt", now),
    )
    .order("desc")
    .first();
  if (!row || !matchesPrivacyExportOwnerMembership(row, session.membership)) {
    return null;
  }
  return statusOf(row, now);
}

// Call from an authenticated server transaction immediately before a separately audited delivery.
export async function readPrivacyExportSnapshot(ctx: Context, target: Target, now: number) {
  const row = await authorizedRequest(ctx, target);
  if (
    !row ||
    row.status !== "ready" ||
    row.ownerMembershipId === undefined ||
    row.expiresAt === undefined ||
    now >= row.expiresAt
  ) {
    return null;
  }
  const archive = await findPrivacyExportArchive(ctx, row._id);
  return archive && archive.expiresAt === row.expiresAt ? archive.snapshot : null;
}

export async function queuePrivacyExport(
  ctx: MutationCtx,
  { familyId, requestId, recentAuthProof }: Target & { recentAuthProof: string },
  now: number,
): Promise<Status> {
  const payload = { familyId, requestId };
  if (!privacyExportCommandSchema.safeParse(payload).success)
    fail("privacy_export_request_invalid");
  if (!privacyExportEnvironment()) fail("privacy_export_unavailable");
  const session = await currentFamilyOwner(ctx, familyId);
  if (!session) fail("privacy_export_denied");

  const requesterId = session.adult._id;
  const requestKey = requestId.toLowerCase();
  const previous = await requesterRequests(ctx, requesterId, requestKey);
  const row = previous[0];
  if (
    previous.length > 1 ||
    (row &&
      (row.familyId !== familyId ||
        row.environment !== session.environment ||
        !matchesPrivacyExportOwnerMembership(row, session.membership)))
  ) {
    fail("privacy_export_request_conflict");
  }
  // A committed receipt can be recovered after its proof expires, with current authority.
  if (row) {
    return statusOf(await recoverUnscheduledPrivacyExport(ctx, row, now), now);
  }

  // The shared helper accepts a legacy claim when its proof argument is undefined.
  if (typeof recentAuthProof !== "string" || recentAuthProof.length === 0) {
    fail("recent_authentication_required");
  }
  try {
    await requireRecentAuthentication(ctx, now, {
      action: "privacyExport:request",
      payload,
      proof: recentAuthProof,
    });
  } catch (error) {
    if (error instanceof DomainError && error.code === "recent_authentication_required") {
      fail("recent_authentication_required");
    }
    throw error;
  }

  const { requestLimit, rateWindowMs, lifetimeMs } = syntheticPrivacyExportPolicy;
  const recent = await ctx.db
    .query("privacyExportRequests")
    .withIndex("by_requester_environment_created", (q) =>
      q
        .eq("requestedByUserId", requesterId)
        .eq("environment", session.environment)
        .gt("createdAt", now - rateWindowMs),
    )
    .take(requestLimit);
  if (recent.length >= requestLimit) fail("privacy_export_rate_limited");

  const queued = { requestId, status: "queued", updatedAt: now } as const;
  const expiresAt = now + lifetimeMs;
  const exportRequestId = await ctx.db.insert("privacyExportRequests", {
    familyId,
    requestKey,
    environment: session.environment,
    requestedByUserId: requesterId,
    ownerMembershipId: session.membership._id,
    expiresAt,
    schemaVersion: 1,
    version: 1,
    createdAt: now,
    ...queued,
  });
  const jobId = await ctx.db.insert("jobs", {
    kind: "PRIVACY_EXPORT",
    schemaVersion: 1,
    payloadVersion: 1,
    payload: { requestId: exportRequestId },
    environment: session.environment,
    idempotencyKey: `privacy-export:${exportRequestId}`,
    status: "QUEUED",
    priority: 0,
    attempt: 0,
    maxAttempts: 3,
    notBefore: now,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  await auditPrivacyExport(
    ctx,
    { _id: exportRequestId, requestedByUserId: requesterId },
    "queued",
    now,
  );
  await schedulePrivacyExport(ctx, exportRequestId, { jobId, version: 1 }, expiresAt, now);
  return queued;
}
