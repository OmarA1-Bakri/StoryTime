import {
  FAMILY_SCHEMA_VERSION,
  FAMILY_TENANT_MIGRATION_VERSION,
  isSessionState,
  nextSessionStates,
} from "@storytime/validators";
import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type Job = Doc<"profileDeletionJobs">;
type Campaign = Doc<"campaigns">;
type Session = Doc<"sessions">;

const pageSize = 4;
const sessionLimit = 8;

export class ProfileCampaignCursorError extends Error {
  constructor() {
    super("Invalid profile campaign cleanup cursor");
    this.name = "ProfileCampaignCursorError";
  }
}

function isTimeBetween(value: number | undefined, from: number, through: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= from && value <= through;
}

function matchesCampaignProgress(saved: Job, job: Job, cursor: string | null) {
  const progress = saved.campaignCleanup;
  const supplied = job.campaignCleanup;
  const dueAt = saved.campaignCleanupDueAt;
  if (
    saved.legacyCleanup?.stage !== "verified" ||
    !Number.isSafeInteger(saved.legacyCleanup.version) ||
    saved.legacyCleanup.version < 2 ||
    job.legacyCleanup?.stage !== "verified" ||
    saved.legacyCleanup.version !== job.legacyCleanup.version ||
    saved.legacyCleanupDueAt !== null ||
    job.legacyCleanupDueAt !== null ||
    dueAt !== job.campaignCleanupDueAt ||
    (dueAt !== undefined &&
      !isTimeBetween(dueAt ?? undefined, saved.updatedAt + 1, Number.MAX_SAFE_INTEGER))
  ) {
    return false;
  }
  if (!progress) return supplied === undefined && cursor === null;
  return (
    dueAt !== undefined &&
    progress.stage === "campaigns" &&
    supplied?.stage === "campaigns" &&
    Number.isSafeInteger(progress.version) &&
    progress.version >= 1 &&
    progress.version === supplied.version &&
    progress.cursor === supplied.cursor &&
    progress.cursor === cursor &&
    progress.conflict === supplied.conflict
  );
}

async function campaignOwner(ctx: MutationCtx, job: Job, cursor: string | null) {
  const saved = await ctx.db.get(job._id);
  if (
    !saved ||
    saved._id !== job._id ||
    saved.schemaVersion !== 1 ||
    saved.schemaVersion !== job.schemaVersion ||
    (saved.environment !== "test" && saved.environment !== "development") ||
    saved.environment !== process.env.APP_ENV ||
    saved.environment !== job.environment ||
    saved.status !== "further_inventory_pending" ||
    saved.status !== job.status ||
    saved.version !== job.version ||
    saved.profileId !== job.profileId ||
    saved.familyId !== job.familyId ||
    saved.removalRequestId !== job.removalRequestId ||
    saved.updatedAt !== job.updatedAt ||
    saved.createdAt !== job.createdAt ||
    saved.profileMinimizedAt !== job.profileMinimizedAt ||
    !isTimeBetween(saved.createdAt, 1, saved.updatedAt) ||
    !isTimeBetween(saved.chaptersVerifiedAt, saved.createdAt, saved.updatedAt) ||
    !isTimeBetween(saved.invitationsVerifiedAt, saved.chaptersVerifiedAt, saved.updatedAt) ||
    !isTimeBetween(saved.profileMinimizedAt, saved.invitationsVerifiedAt, saved.updatedAt) ||
    saved.profileMinimizedAt !== saved.updatedAt ||
    !matchesCampaignProgress(saved, job, cursor)
  ) {
    return null;
  }

  const [profile, family] = await Promise.all([
    ctx.db.get(saved.profileId),
    ctx.db.get(saved.familyId),
  ]);
  if (
    profile?._id !== saved.profileId ||
    profile.familyId !== saved.familyId ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION ||
    profile.status !== "archived" ||
    profile.ageBand !== null ||
    profile.displayName !== "" ||
    profile.replayAllowedForProfile !== false ||
    Object.hasOwn(profile, "avatarKey") ||
    profile.updatedAt !== saved.createdAt ||
    !isTimeBetween(profile.createdAt, 1, saved.createdAt) ||
    family?._id !== saved.familyId ||
    family.schemaVersion !== FAMILY_SCHEMA_VERSION ||
    family.ownerUserId !== profile.ownerUserId
  ) {
    return null;
  }
  return family.ownerUserId;
}

function isClosedSession(session: Session, campaign: Campaign, quarantinedAt: number) {
  return (
    session.campaignId === campaign._id &&
    session.profileId === campaign.profileId &&
    session.currentPhase === "done" &&
    isSessionState(session.status) &&
    nextSessionStates(session.status).length === 0 &&
    isTimeBetween(session.createdAt, campaign.createdAt, quarantinedAt) &&
    isTimeBetween(session.updatedAt, session.createdAt, quarantinedAt) &&
    isTimeBetween(session.endedAt, session.createdAt, session.updatedAt) &&
    (session.startedAt === undefined ||
      isTimeBetween(session.startedAt, session.createdAt, session.endedAt)) &&
    (session.storyStartedAt === undefined ||
      isTimeBetween(
        session.storyStartedAt,
        session.startedAt ?? session.createdAt,
        session.endedAt,
      ))
  );
}

async function hasSessionDependencies(ctx: MutationCtx, sessionId: Session["_id"]) {
  // A row can name this session while carrying a missing or different campaign reference.
  const dependencies = await Promise.all([
    ctx.db
      .query("recordings")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .first(),
    ctx.db
      .query("turns")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .first(),
    ctx.db
      .query("storyChoices")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .first(),
    ctx.db
      .query("presence")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .first(),
  ]);
  return dependencies.some((row) => row !== null);
}

async function hasUnresolvedDependencies(
  ctx: MutationCtx,
  campaign: Campaign,
  quarantinedAt: number,
) {
  const campaignId = campaign._id;
  // Read the campaign index even when there are no sessions, to catch dangling attribution.
  const [recording, turn, choice, sessions] = await Promise.all([
    ctx.db
      .query("recordings")
      .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
      .first(),
    ctx.db
      .query("turns")
      .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
      .first(),
    ctx.db
      .query("storyChoices")
      .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
      .first(),
    ctx.db
      .query("sessions")
      .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
      .take(sessionLimit + 1),
  ]);
  if (
    recording ||
    turn ||
    choice ||
    sessions.length > sessionLimit ||
    sessions.some((session) => !isClosedSession(session, campaign, quarantinedAt))
  ) {
    return true;
  }
  for (const session of sessions) {
    if (await hasSessionDependencies(ctx, session._id)) return true;
  }
  return false;
}

async function readCampaignPage(
  ctx: MutationCtx,
  profileId: Job["profileId"],
  cursor: string | null,
) {
  if (cursor !== null && cursor.trim().length === 0) throw new ProfileCampaignCursorError();

  const page = await ctx.db
    .query("campaigns")
    .withIndex("by_profile", (q) => q.eq("profileId", profileId))
    .paginate({ cursor, numItems: pageSize, maximumRowsRead: pageSize })
    .catch((error: unknown) => {
      const data: unknown = error instanceof ConvexError ? error.data : null;
      if (
        (error instanceof Error && /\bInvalidCursor\b/.test(error.message)) ||
        (typeof data === "object" &&
          data !== null &&
          "paginationError" in data &&
          data.paginationError === "InvalidCursor")
      ) {
        throw new ProfileCampaignCursorError();
      }
      throw error;
    });

  if (
    page.page.length > pageSize ||
    (!page.isDone &&
      (typeof page.continueCursor !== "string" ||
        page.continueCursor.trim().length === 0 ||
        page.continueCursor === cursor))
  ) {
    throw new ProfileCampaignCursorError();
  }
  return page;
}

// The caller validates the durable audit/removal binding and commits the next review or
// continuation state in the same transaction as these writes.
export async function minimizeProfileCampaignPage(
  ctx: MutationCtx,
  job: Job,
  cursor: string | null,
): Promise<{ nextCursor: string | null; conflict: boolean }> {
  const ownerUserId = await campaignOwner(ctx, job, cursor);
  if (ownerUserId === null) return { nextCursor: null, conflict: true };

  const page = await readCampaignPage(ctx, job.profileId, cursor);
  let conflict = false;
  for (const campaign of page.page) {
    if (
      campaign.profileId !== job.profileId ||
      campaign.ownerUserId !== ownerUserId ||
      (campaign.status !== "completed" &&
        campaign.status !== "archived" &&
        campaign.status !== "deleted") ||
      !isTimeBetween(campaign.createdAt, 1, job.createdAt) ||
      !isTimeBetween(campaign.updatedAt, campaign.createdAt, job.createdAt) ||
      (campaign.lastPlayedAt !== undefined &&
        !isTimeBetween(campaign.lastPlayedAt, campaign.createdAt, campaign.updatedAt)) ||
      (await hasUnresolvedDependencies(ctx, campaign, job.createdAt))
    ) {
      conflict = true;
      continue;
    }

    if (
      campaign.title !== "" ||
      campaign.storySeed !== undefined ||
      campaign.campaignSummary !== undefined ||
      campaign.visualContinuityNotes !== undefined
    ) {
      await ctx.db.patch(campaign._id, {
        title: "",
        storySeed: undefined,
        campaignSummary: undefined,
        visualContinuityNotes: undefined,
      });
    }
  }

  return { nextCursor: page.isDone ? null : page.continueCursor, conflict };
}
