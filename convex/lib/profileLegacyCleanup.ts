import {
  FAMILY_SCHEMA_VERSION,
  FAMILY_TENANT_MIGRATION_VERSION,
  isSessionState,
  nextSessionStates,
} from "@storytime/validators";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type Job = Doc<"profileDeletionJobs">;
type Stage = "storyChoices" | "presence";
type LegacyRow = Doc<Stage>;
type LegacySession = Doc<"sessions">;
const pageSize = 16;

function validTime(value: number | undefined, from: number, through: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= from && value <= through;
}

async function archivedOwner(ctx: MutationCtx, job: Job) {
  const { environment, createdAt, chaptersVerifiedAt, invitationsVerifiedAt, profileMinimizedAt } =
    job;
  if (
    job.schemaVersion !== 1 ||
    (environment !== "test" && environment !== "development") ||
    process.env.APP_ENV !== environment ||
    !validTime(job.updatedAt, 0, Number.MAX_SAFE_INTEGER) ||
    !validTime(createdAt, 0, job.updatedAt) ||
    !validTime(chaptersVerifiedAt, createdAt, job.updatedAt) ||
    !validTime(invitationsVerifiedAt, chaptersVerifiedAt, job.updatedAt) ||
    !validTime(profileMinimizedAt, invitationsVerifiedAt, job.updatedAt)
  ) {
    return null;
  }
  const [profile, family] = await Promise.all([
    ctx.db.get(job.profileId),
    ctx.db.get(job.familyId),
  ]);
  if (
    profile?._id !== job.profileId ||
    profile.familyId !== job.familyId ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION ||
    profile.status !== "archived" ||
    profile.ageBand !== null ||
    profile.displayName !== "" ||
    profile.replayAllowedForProfile !== false ||
    "avatarKey" in profile ||
    profile.updatedAt !== createdAt ||
    !validTime(profile.createdAt, 0, createdAt) ||
    family?._id !== job.familyId ||
    family.schemaVersion !== FAMILY_SCHEMA_VERSION ||
    family.ownerUserId !== profile.ownerUserId
  ) {
    return null;
  }
  return family.ownerUserId;
}

function sessionIsTerminal(
  session: LegacySession,
  quarantinedAt: number,
): session is LegacySession & { endedAt: number } {
  return (
    session.currentPhase === "done" &&
    isSessionState(session.status) &&
    nextSessionStates(session.status).length === 0 &&
    validTime(session.createdAt, 0, quarantinedAt) &&
    validTime(session.updatedAt, session.createdAt, quarantinedAt) &&
    validTime(session.endedAt, session.createdAt, session.updatedAt)
  );
}

function presenceIsBound(row: Doc<"presence">, session: LegacySession & { endedAt: number }) {
  if (row.status !== "left" || !validTime(row.lastSeenAt, session.createdAt, session.endedAt)) {
    return false;
  }
  switch (row.participantType) {
    case "young_participant":
      return row.userId === undefined;
    case "remote_adult":
      return row.userId !== undefined && row.userId === session.startedByUserId;
    case "nearby_adult":
      return row.userId !== undefined && row.userId === session.nearbyAdultUserId;
    case "egress":
    case "system":
      return false;
  }
}

async function canRemove(
  ctx: MutationCtx,
  job: Job,
  ownerUserId: Doc<"families">["ownerUserId"],
  row: LegacyRow,
) {
  if (row.profileId !== job.profileId) return false;
  const session = await ctx.db.get(row.sessionId);
  if (
    session?._id !== row.sessionId ||
    session.profileId !== job.profileId ||
    !sessionIsTerminal(session, job.createdAt)
  ) {
    return false;
  }

  if ("campaignId" in row) {
    if (
      row.campaignId !== session.campaignId ||
      !validTime(row.createdAt, session.createdAt, session.endedAt) ||
      (row.lockedAt !== undefined && !validTime(row.lockedAt, row.createdAt, session.endedAt))
    ) {
      return false;
    }
  } else if (!presenceIsBound(row, session)) {
    return false;
  }

  const campaign = await ctx.db.get(session.campaignId);
  if (
    campaign?._id !== session.campaignId ||
    campaign.profileId !== job.profileId ||
    campaign.ownerUserId !== ownerUserId
  ) {
    return false;
  }
  // Retained legacy recordings may still need their session's setup and participant evidence.
  const recording = await ctx.db
    .query("recordings")
    .withIndex("by_session", (q) => q.eq("sessionId", session._id))
    .first();
  return recording === null;
}

// The caller verifies job eligibility and durable minimization evidence, then saves the
// continuation and accumulated conflict in the same mutation as this page's writes.
export async function removeProfileLegacyPage(
  ctx: MutationCtx,
  job: Job,
  stage: Stage,
  cursor: string | null,
): Promise<{ nextCursor: string | null; conflict: boolean }> {
  const ownerUserId = await archivedOwner(ctx, job);
  if (ownerUserId === null) return { nextCursor: null, conflict: true };

  const options = { cursor, numItems: pageSize, maximumRowsRead: pageSize };
  const page =
    stage === "storyChoices"
      ? await ctx.db
          .query("storyChoices")
          .withIndex("by_profile", (q) => q.eq("profileId", job.profileId))
          .paginate(options)
      : await ctx.db
          .query("presence")
          .withIndex("by_profile", (q) => q.eq("profileId", job.profileId))
          .paginate(options);
  let conflict = false;
  for (const row of page.page) {
    if (await canRemove(ctx, job, ownerUserId, row)) {
      await ctx.db.delete(row._id);
    } else {
      conflict = true;
    }
  }
  return { nextCursor: page.isDone ? null : page.continueCursor, conflict };
}
