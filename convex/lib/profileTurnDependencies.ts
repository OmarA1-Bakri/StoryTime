import {
  FAMILY_SCHEMA_VERSION,
  FAMILY_TENANT_MIGRATION_VERSION,
  isSessionState,
  nextSessionStates,
  profileDeletionRequestPayloadSchema,
} from "@storytime/validators";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

type ReadCtx = Pick<QueryCtx, "db">;
type Job = Doc<"profileDeletionJobs">;
type Turn = Doc<"turns">;
type Session = Doc<"sessions">;
type Campaign = Doc<"campaigns">;

export type ProfileTurnReviewClaim = {
  jobId: Id<"profileDeletionJobs">;
  version: number;
  legacyCleanupVersion: number;
  familyId: Id<"families">;
  profileId: Id<"profiles">;
  ownerUserId: Id<"users">;
  now: number;
};

export type ProfileTurnHoldReason =
  | "turn_scope_unverified"
  | "turn_window_unverified"
  | "asset_dependency"
  | "recording_dependency"
  | "safety_dependency"
  | "ambiguous_dependency"
  | "turn_provenance_unknown";

type TurnInspection =
  { state: "hold"; reason: ProfileTurnHoldReason } | { state: "provenance_review" };

const auditLimit = 16;

function isTimeBetween(value: number | undefined, from: number, through: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= from && value <= through;
}

function matchesVerifiedJob(job: Job, input: ProfileTurnReviewClaim) {
  const { environment, createdAt, chaptersVerifiedAt, invitationsVerifiedAt, profileMinimizedAt } =
    job;
  return (
    job._id === input.jobId &&
    job.schemaVersion === 1 &&
    (environment === "test" || environment === "development") &&
    environment === process.env.APP_ENV &&
    job.profileId === input.profileId &&
    job.familyId === input.familyId &&
    job.status === "further_inventory_pending" &&
    Number.isSafeInteger(job.version) &&
    job.version >= 3 &&
    job.version === input.version &&
    job.legacyCleanup?.stage === "verified" &&
    Number.isSafeInteger(job.legacyCleanup.version) &&
    job.legacyCleanup.version >= 2 &&
    job.legacyCleanup.version === input.legacyCleanupVersion &&
    job.legacyCleanupDueAt === null &&
    job.attempt === 0 &&
    job.leaseExpiresAt === undefined &&
    job.heartbeatAt === undefined &&
    job.failureCode === undefined &&
    job.cursor === undefined &&
    job.passHasUnreconciledChapters === undefined &&
    job.unresolvedPasses === undefined &&
    isTimeBetween(createdAt, 1, job.updatedAt) &&
    isTimeBetween(chaptersVerifiedAt, createdAt, job.updatedAt) &&
    isTimeBetween(invitationsVerifiedAt, chaptersVerifiedAt, job.updatedAt) &&
    isTimeBetween(profileMinimizedAt, invitationsVerifiedAt, input.now - 1) &&
    job.updatedAt === profileMinimizedAt &&
    job.notBefore === profileMinimizedAt &&
    profileDeletionRequestPayloadSchema.safeParse({
      profileId: job.profileId,
      requestId: job.requestId,
    }).success
  );
}

export async function verifiedProfileTurnQuarantine(ctx: ReadCtx, input: ProfileTurnReviewClaim) {
  const environment = process.env.APP_ENV;
  if (
    (environment !== "test" && environment !== "development") ||
    !Number.isSafeInteger(input.now)
  ) {
    return null;
  }

  const job = await ctx.db.get(input.jobId);
  if (!job || !matchesVerifiedJob(job, input)) return null;

  const { profileId, familyId, requestedByUserId, requestId, createdAt } = job;
  const [profile, family] = await Promise.all([ctx.db.get(profileId), ctx.db.get(familyId)]);
  if (
    profile?._id !== profileId ||
    profile.familyId !== familyId ||
    profile.ownerUserId !== input.ownerUserId ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION ||
    profile.status !== "archived" ||
    profile.ageBand !== null ||
    profile.displayName !== "" ||
    profile.replayAllowedForProfile !== false ||
    Object.hasOwn(profile, "avatarKey") ||
    profile.updatedAt !== createdAt ||
    !isTimeBetween(profile.createdAt, 1, createdAt) ||
    family?._id !== familyId ||
    family.schemaVersion !== FAMILY_SCHEMA_VERSION ||
    family.ownerUserId !== input.ownerUserId
  ) {
    return null;
  }

  const [jobs, commands, removals, audits] = await Promise.all([
    ctx.db
      .query("profileDeletionJobs")
      .withIndex("by_profile", (q) => q.eq("profileId", profileId))
      .take(2),
    ctx.db
      .query("profileDeletionJobs")
      .withIndex("by_requester_request", (q) =>
        q.eq("requestedByUserId", requestedByUserId).eq("requestId", requestId),
      )
      .take(2),
    ctx.db
      .query("dataRemovalRequests")
      .withIndex("by_profile_scope_status", (q) =>
        q.eq("profileId", profileId).eq("scope", "profile"),
      )
      .take(2),
    ctx.db
      .query("auditLogs")
      .withIndex("by_target", (q) => q.eq("targetType", "profile").eq("targetId", profileId))
      .take(auditLimit + 1),
  ]);
  const [removal] = removals;
  if (
    jobs.length !== 1 ||
    jobs[0]._id !== job._id ||
    commands.length !== 1 ||
    commands[0]._id !== job._id ||
    removals.length !== 1 ||
    removal._id !== job.removalRequestId ||
    removal.status !== "requested" ||
    removal.requestedByUserId !== requestedByUserId ||
    removal.requestedAt !== createdAt ||
    removal.sessionId !== undefined ||
    removal.recordingId !== undefined ||
    removal.completedAt !== undefined ||
    removal.lastError !== undefined ||
    audits.length > auditLimit
  ) {
    return null;
  }

  const quarantine = audits.filter(({ action }) => action === "profile.deletion.quarantined");
  const minimized = audits.filter(({ action }) => action === "profile.deletion.minimized");
  const matchesAudit = (rows: Doc<"auditLogs">[], timestamp?: number) =>
    rows.length === 1 &&
    rows[0].actorUserId === requestedByUserId &&
    rows[0].createdAt === timestamp &&
    rows[0].metadata === undefined;
  if (!matchesAudit(quarantine, createdAt) || !matchesAudit(minimized, job.profileMinimizedAt)) {
    return null;
  }
  return createdAt;
}

export function isOwnedHistoricalTurnCampaign(
  campaign: Campaign | null,
  campaignId: Id<"campaigns">,
  input: ProfileTurnReviewClaim,
  quarantinedAt: number,
): campaign is Campaign {
  return (
    matchesCampaign(campaign, campaignId, input) && isHistoricalCampaign(campaign, quarantinedAt)
  );
}

function matchesCampaign(
  campaign: Campaign | null,
  campaignId: Id<"campaigns">,
  input: ProfileTurnReviewClaim,
): campaign is Campaign {
  return (
    campaign?._id === campaignId &&
    campaign.profileId === input.profileId &&
    campaign.ownerUserId === input.ownerUserId
  );
}

function isHistoricalCampaign(campaign: Campaign, quarantinedAt: number) {
  const beforeQuarantine = quarantinedAt - 1;
  return (
    (campaign.status === "completed" ||
      campaign.status === "archived" ||
      campaign.status === "deleted") &&
    isTimeBetween(campaign.createdAt, 1, beforeQuarantine) &&
    isTimeBetween(campaign.updatedAt, campaign.createdAt, beforeQuarantine) &&
    (campaign.lastPlayedAt === undefined ||
      isTimeBetween(campaign.lastPlayedAt, campaign.createdAt, campaign.updatedAt))
  );
}

export function isHistoricalTurnSession(
  session: Session,
  campaign: Campaign,
  quarantinedAt: number,
): session is Session & { endedAt: number } {
  const beforeQuarantine = quarantinedAt - 1;
  return (
    session.currentPhase === "done" &&
    isSessionState(session.status) &&
    nextSessionStates(session.status).length === 0 &&
    isTimeBetween(session.createdAt, campaign.createdAt, beforeQuarantine) &&
    isTimeBetween(session.updatedAt, session.createdAt, beforeQuarantine) &&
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

function hasHistoricalTurnShape(turn: Turn) {
  // The retired finishTurn writer added these four text fields and the completed/approved pair.
  return (
    turn.status === "completed" &&
    turn.safetyStatus === "approved" &&
    Number.isSafeInteger(turn.turnIndex) &&
    turn.turnIndex >= 0 &&
    turn.speakerParticipantId.trim().length > 0 &&
    typeof turn.transcript === "string" &&
    typeof turn.storyBeat === "string" &&
    typeof turn.caption === "string" &&
    typeof turn.nextTurnPrompt === "string" &&
    turn.transcriptConfidence === undefined &&
    turn.imagePrompt === undefined &&
    turn.videoTimestampMs === undefined &&
    turn.errorCode === undefined
  );
}

async function findDependency(
  ctx: ReadCtx,
  turn: Turn,
  profileId: Id<"profiles">,
): Promise<ProfileTurnHoldReason | null> {
  if (turn.rawAudioAssetId !== undefined || turn.imageAssetId !== undefined)
    return "asset_dependency";

  const { sessionId, campaignId } = turn;
  // Probe each join independently. Contradictory or missing secondary IDs still warrant a hold.
  const [
    safetyByTurn,
    safetyBySession,
    safetyByProfile,
    recordingBySession,
    recordingByCampaign,
    recordingByProfile,
    composition,
    assetBySession,
    assetByProfile,
    choiceBySession,
    choiceByCampaign,
    presence,
  ] = await Promise.all([
    ctx.db
      .query("safetyEvents")
      .withIndex("by_turn", (q) => q.eq("turnId", turn._id))
      .take(1),
    ctx.db
      .query("safetyEvents")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .take(1),
    ctx.db
      .query("safetyEvents")
      .withIndex("by_profile", (q) => q.eq("profileId", profileId))
      .take(1),
    ctx.db
      .query("recordings")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .take(1),
    ctx.db
      .query("recordings")
      .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
      .take(1),
    ctx.db
      .query("recordings")
      .withIndex("by_profile", (q) => q.eq("profileId", profileId))
      .take(1),
    ctx.db
      .query("compositionEvents")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .take(1),
    ctx.db
      .query("assets")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .take(1),
    ctx.db
      .query("assets")
      .withIndex("by_profile", (q) => q.eq("profileId", profileId))
      .take(1),
    ctx.db
      .query("storyChoices")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .take(1),
    ctx.db
      .query("storyChoices")
      .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
      .take(1),
    ctx.db
      .query("presence")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .take(1),
  ]);

  if (safetyByTurn.length || safetyBySession.length || safetyByProfile.length)
    return "safety_dependency";
  if (
    recordingBySession.length ||
    recordingByCampaign.length ||
    recordingByProfile.length ||
    composition.length
  ) {
    return "recording_dependency";
  }
  if (assetBySession.length || assetByProfile.length) return "asset_dependency";
  if (choiceBySession.length || choiceByCampaign.length || presence.length)
    return "ambiguous_dependency";
  return null;
}

/** Inspect a row read within the same snapshot as the verified quarantine. */
export async function inspectProfileTurnRow(
  ctx: ReadCtx,
  input: ProfileTurnReviewClaim,
  turn: Turn,
  quarantinedAt: number,
): Promise<TurnInspection> {
  const [session, campaign] = await Promise.all([
    ctx.db.get(turn.sessionId),
    ctx.db.get(turn.campaignId),
  ]);
  if (
    session?._id !== turn.sessionId ||
    !matchesCampaign(campaign, turn.campaignId, input) ||
    session.campaignId !== campaign._id ||
    session.profileId !== input.profileId
  ) {
    return { state: "hold", reason: "turn_scope_unverified" };
  }
  if (
    !isHistoricalCampaign(campaign, quarantinedAt) ||
    !isHistoricalTurnSession(session, campaign, quarantinedAt) ||
    !isTimeBetween(
      turn.createdAt,
      session.storyStartedAt ?? session.startedAt ?? session.createdAt,
      session.endedAt,
    ) ||
    !isTimeBetween(turn.updatedAt, turn.createdAt, session.endedAt)
  ) {
    return { state: "hold", reason: "turn_window_unverified" };
  }

  const dependency = await findDependency(ctx, turn, input.profileId);
  if (dependency !== null) return { state: "hold", reason: dependency };
  if (!hasHistoricalTurnShape(turn)) return { state: "hold", reason: "turn_provenance_unknown" };
  return { state: "provenance_review" };
}

/** Inspect one saved legacy turn. A provenance review result carries no erasure authority. */
export async function inspectProfileTurnDependencies(
  ctx: ReadCtx,
  input: ProfileTurnReviewClaim & { turnId: Id<"turns"> },
): Promise<TurnInspection | { state: "hold"; reason: "profile_job_unverified" }> {
  const quarantinedAt = await verifiedProfileTurnQuarantine(ctx, input);
  if (quarantinedAt === null) return { state: "hold", reason: "profile_job_unverified" };

  const turn = await ctx.db.get(input.turnId);
  if (turn?._id !== input.turnId) return { state: "hold", reason: "turn_scope_unverified" };
  return inspectProfileTurnRow(ctx, input, turn, quarantinedAt);
}
