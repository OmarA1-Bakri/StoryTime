import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

/** Resolve the original deletion authority at scheduling time and throughout shutdown retries. */
export async function matchesProfileDeletion(
  ctx: Pick<QueryCtx, "db">,
  call: Doc<"callSessions">,
  profileDeletionJobId: Id<"profileDeletionJobs">,
  createdAt: number,
): Promise<boolean> {
  if (
    (call.environment !== "development" && call.environment !== "test") ||
    call.environment !== process.env.APP_ENV ||
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0 ||
    call.createdAt > createdAt
  ) {
    return false;
  }

  const jobs = await ctx.db
    .query("profileDeletionJobs")
    .withIndex("by_profile", (q) => q.eq("profileId", call.profileId))
    .take(2);
  const [job] = jobs;
  if (
    jobs.length !== 1 ||
    job?._id !== profileDeletionJobId ||
    job.schemaVersion !== 1 ||
    job.environment !== call.environment ||
    job.familyId !== call.familyId ||
    job.profileId !== call.profileId ||
    job.createdAt !== createdAt
  ) {
    return false;
  }

  const [profile, family, removal] = await Promise.all([
    ctx.db.get(call.profileId),
    ctx.db.get(call.familyId),
    ctx.db.get(job.removalRequestId),
  ]);
  return (
    profile?._id === call.profileId &&
    profile.familyId === call.familyId &&
    profile.status === "archived" &&
    family?._id === call.familyId &&
    profile.ownerUserId === family.ownerUserId &&
    removal?._id === job.removalRequestId &&
    removal.scope === "profile" &&
    removal.profileId === call.profileId &&
    removal.sessionId === undefined &&
    removal.recordingId === undefined &&
    removal.requestedByUserId === job.requestedByUserId &&
    removal.requestedAt === createdAt &&
    (removal.status === "requested" || removal.status === "processing")
  );
}
