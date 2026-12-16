import { profileDeletionRequestPayloadSchema } from "@storytime/validators";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireFamilyCapability } from "../guards";
import { DomainError } from "./errors";
import { shutdownProfileCalls } from "./profileCallShutdown";
import { resolveProfileDeletionAuthority } from "./profileDeletionAuthority";
import { requireRecentAuthentication } from "./recentAuth";

type Authority = NonNullable<Awaited<ReturnType<typeof resolveProfileDeletionAuthority>>>;
type Job = Doc<"profileDeletionJobs">;
type ErrorCode =
  "recent_authentication_required" | "profile_deletion_denied" | "profile_deletion_unavailable";

function fail(code: ErrorCode): never {
  throw new ConvexError({ code });
}

function statusOf(job: Job) {
  const needsReview =
    job.status === "partial" ||
    job.legacyCleanup?.stage === "review" ||
    job.campaignCleanup?.stage === "review";
  const status = needsReview ? ("partial" as const) : ("quarantined" as const);
  return { status, updatedAt: job.updatedAt };
}

function jobsForProfile(ctx: QueryCtx | MutationCtx, profileId: Id<"profiles">) {
  return ctx.db
    .query("profileDeletionJobs")
    .withIndex("by_profile", (q) => q.eq("profileId", profileId))
    .take(2);
}

function removalsForProfile(ctx: QueryCtx | MutationCtx, profileId: Id<"profiles">) {
  return ctx.db
    .query("dataRemovalRequests")
    .withIndex("by_profile_scope_status", (q) =>
      q.eq("profileId", profileId).eq("scope", "profile"),
    )
    .take(2);
}

async function findReceipt(ctx: QueryCtx | MutationCtx, authority: Authority) {
  const { environment, family, profile } = authority;
  const jobs = await jobsForProfile(ctx, profile._id);
  const [job] = jobs;
  if (
    jobs.length !== 1 ||
    job.schemaVersion !== 1 ||
    job.environment !== environment ||
    job.familyId !== family._id ||
    job.profileId !== profile._id ||
    !profileDeletionRequestPayloadSchema.safeParse({
      profileId: profile._id,
      requestId: job.requestId,
    }).success
  ) {
    return null;
  }
  const removals = await removalsForProfile(ctx, profile._id);
  const [removal] = removals;
  if (
    removals.length !== 1 ||
    removal._id !== job.removalRequestId ||
    removal.scope !== "profile" ||
    removal.profileId !== profile._id ||
    removal.sessionId !== undefined ||
    removal.recordingId !== undefined ||
    removal.requestedByUserId !== job.requestedByUserId ||
    removal.requestedAt !== job.createdAt
  ) {
    return null;
  }
  return job;
}

export async function readProfileDeletionStatus(ctx: QueryCtx, profileId: Id<"profiles">) {
  const authority = await resolveProfileDeletionAuthority(ctx, profileId, "receipt");
  if (!authority) return null;
  const job = await findReceipt(ctx, authority);
  return job ? statusOf(job) : null;
}

async function consumeDeletionProof(
  ctx: MutationCtx,
  authority: Authority,
  payload: { profileId: Id<"profiles">; requestId: string },
  proof: string,
  now: number,
) {
  try {
    await requireRecentAuthentication(ctx, now, {
      action: "profileDeletion:request",
      payload,
      proof,
    });
  } catch (error) {
    if (error instanceof DomainError && error.code === "recent_authentication_required") {
      fail("recent_authentication_required");
    }
    fail("profile_deletion_unavailable");
  }

  try {
    await requireFamilyCapability(ctx, authority.family._id, "profiles:delete_request", {
      authenticatedUser: authority.adult,
      profileId: payload.profileId,
      profileOwnerUserId: authority.profile.ownerUserId,
      recentAuthenticationVerified: true,
    });
  } catch (error) {
    if (error instanceof DomainError) fail("profile_deletion_denied");
    fail("profile_deletion_unavailable");
  }
}

export async function requestProfileDeletion(
  ctx: MutationCtx,
  {
    profileId,
    requestId,
    recentAuthProof,
  }: {
    profileId: Id<"profiles">;
    requestId: string;
    recentAuthProof: string;
  },
  now: number,
) {
  const payload = { profileId, requestId };
  if (!profileDeletionRequestPayloadSchema.safeParse(payload).success)
    fail("profile_deletion_denied");
  const environment = process.env.APP_ENV;
  if (environment !== "development" && environment !== "test") fail("profile_deletion_unavailable");

  const active = await resolveProfileDeletionAuthority(ctx, profileId, "request");
  const authority = active ?? (await resolveProfileDeletionAuthority(ctx, profileId, "receipt"));
  if (!authority || authority.environment !== environment) fail("profile_deletion_denied");

  const { adult, device, family } = authority;
  const previous = await ctx.db
    .query("profileDeletionJobs")
    .withIndex("by_requester_request", (q) =>
      q.eq("requestedByUserId", adult._id).eq("requestId", requestId),
    )
    .take(2);

  // Recheck current authority and both durable records before recovering an already committed reply.
  // A committed command can outlive its single-use proof.
  if (!active) {
    const job = await findReceipt(ctx, authority);
    if (!job || previous.length !== 1 || previous[0]._id !== job._id)
      fail("profile_deletion_denied");
    return statusOf(job);
  }
  if (previous.length !== 0) fail("profile_deletion_denied");
  const [jobs, removals] = await Promise.all([
    jobsForProfile(ctx, profileId),
    removalsForProfile(ctx, profileId),
  ]);
  if (jobs.length !== 0 || removals.length !== 0) fail("profile_deletion_unavailable");

  await consumeDeletionProof(ctx, authority, payload, recentAuthProof, now);

  try {
    const removalRequestId = await ctx.db.insert("dataRemovalRequests", {
      scope: "profile",
      profileId,
      requestedByUserId: adult._id,
      status: "requested",
      requestedAt: now,
    });
    await ctx.db.patch(profileId, { status: "archived", updatedAt: now });
    const jobId = await ctx.db.insert("profileDeletionJobs", {
      schemaVersion: 1,
      environment,
      familyId: family._id,
      profileId,
      requestedByUserId: adult._id,
      deviceId: device._id,
      requestId,
      removalRequestId,
      createdAt: now,
      updatedAt: now,
      version: 1,
      status: "queued",
      attempt: 0,
      notBefore: now,
    });
    const job = await ctx.db.get(jobId);
    if (!job) fail("profile_deletion_unavailable");
    await shutdownProfileCalls(ctx, job, now);
    await ctx.db.insert("auditLogs", {
      actorUserId: adult._id,
      action: "profile.deletion.quarantined",
      targetType: "profile",
      targetId: profileId,
      createdAt: now,
    });
    return statusOf(job);
  } catch {
    fail("profile_deletion_unavailable");
  }
}
