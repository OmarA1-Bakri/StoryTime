import {
  FAMILY_SCHEMA_VERSION,
  FAMILY_TENANT_MIGRATION_VERSION,
  profileDeletionRequestPayloadSchema,
} from "@storytime/validators";
import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { minimizeProfileCampaignPage, ProfileCampaignCursorError } from "./profileCampaignCleanup";
import { admitProfileChapter } from "./profileChapterAdmission";
import { removeProfileInvitationPage } from "./profileInvitationCleanup";
import { removeProfileLegacyPage } from "./profileLegacyCleanup";

type Job = Doc<"profileDeletionJobs">;
type Claim = { jobId: Id<"profileDeletionJobs">; version: number };
type LegacyProgress = NonNullable<Job["legacyCleanup"]>;
type CampaignProgress = NonNullable<Job["campaignCleanup"]>;
type DueCleanup = { job: Job; dueAt: number };

const deliveries = {
  chapters: makeFunctionReference<"mutation", Claim>("profileDeletionJobs:reconcileChapters"),
  invitations: makeFunctionReference<"mutation", Claim>("profileDeletionJobs:reconcileInvitations"),
  minimization: makeFunctionReference<"mutation", Claim>("profileDeletionJobs:minimizeProfile"),
};
const minimizationAudit = "profile.deletion.minimized";

function stageOf(job: Job): keyof typeof deliveries {
  if (job.invitationsVerifiedAt !== undefined) return "minimization";
  return job.chaptersVerifiedAt === undefined ? "chapters" : "invitations";
}

export const profileDeletionJobPolicy = {
  batchPerStatus: 8,
  chapterBatch: 4,
  leaseMs: 60_000,
  retryBaseMs: 60_000,
  maxDeliveryAttempts: 3,
  maxBackoffExponent: 4,
} as const;

function sandboxEnvironment() {
  const environment = process.env.APP_ENV;
  return environment === "development" || environment === "test" ? environment : null;
}

function backoff(failures: number) {
  return (
    profileDeletionJobPolicy.retryBaseMs *
    2 ** Math.min(Math.max(0, failures - 1), profileDeletionJobPolicy.maxBackoffExponent)
  );
}

function releaseClaim(
  ctx: MutationCtx,
  job: Job,
  now: number,
  patch: Partial<Job> & Pick<Job, "status" | "notBefore">,
) {
  return ctx.db.patch(job._id, {
    ...patch,
    version: job.version + 1,
    updatedAt: now,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
  });
}

export async function recoverDueProfileDeletionJobs(ctx: MutationCtx, now: number) {
  const environment = sandboxEnvironment();
  if (!environment) return;
  const { batchPerStatus, leaseMs, maxDeliveryAttempts } = profileDeletionJobPolicy;

  // Reserve a quota for saved stages and exclude minimized profiles before taking a batch.
  for (const status of ["running", "retry_wait", "queued", "further_inventory_pending"] as const) {
    const due = ctx.db
      .query("profileDeletionJobs")
      .withIndex("by_environment_status_minimization_due", (q) =>
        q
          .eq("environment", environment)
          .eq("status", status)
          .eq("profileMinimizedAt", undefined)
          .lte("notBefore", now),
      );

    for (const job of await due.take(batchPerStatus)) {
      if (status === "running") {
        await releaseClaim(ctx, job, now, {
          status: job.attempt >= maxDeliveryAttempts ? "partial" : "retry_wait",
          notBefore: now + backoff(job.attempt),
          failureCode: "lease_expired",
        });
        continue;
      }

      const version = job.version + 1;
      const leaseExpiresAt = now + leaseMs;
      const stage = stageOf(job);
      await ctx.db.patch(job._id, {
        // Legacy saved jobs only recorded the coarse status. Recheck an entire chapter pass.
        ...(status === "further_inventory_pending" && stage === "chapters"
          ? {
              cursor: undefined,
              passHasUnreconciledChapters: undefined,
              unresolvedPasses: undefined,
            }
          : {}),
        status: "running",
        attempt: job.attempt + 1,
        version,
        notBefore: leaseExpiresAt,
        leaseExpiresAt,
        heartbeatAt: now,
        updatedAt: now,
        failureCode: undefined,
      });
      // Claim and scheduling are committed together. A lost delivery is recovered by the cron.
      await ctx.scheduler.runAfter(0, deliveries[stage], { jobId: job._id, version });
    }
  }

  await advanceMinimizedProfileCleanup(ctx, environment, now);
}

async function findBoundArchivedProfile(
  ctx: MutationCtx,
  job: Job,
  now: number,
  minimizedAt?: number,
) {
  const { familyId, profileId, requestId, requestedByUserId, createdAt } = job;
  const auditLimit = 16;
  if (
    job.schemaVersion !== 1 ||
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0 ||
    createdAt > now ||
    !profileDeletionRequestPayloadSchema.safeParse({ profileId, requestId }).success
  ) {
    return null;
  }

  const [profile, family, jobs, commands, removals, audits] = await Promise.all([
    ctx.db.get(profileId),
    ctx.db.get(familyId),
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
  const quarantine = audits.filter((audit) => audit.action === "profile.deletion.quarantined");
  const minimizations = audits.filter((audit) => audit.action === minimizationAudit);
  const matches =
    profile?.status === "archived" &&
    profile._id === profileId &&
    profile.familyId === familyId &&
    profile.tenantMigrationVersion === FAMILY_TENANT_MIGRATION_VERSION &&
    profile.updatedAt === createdAt &&
    family?._id === familyId &&
    profile.ownerUserId === family.ownerUserId &&
    jobs.length === 1 &&
    jobs[0]._id === job._id &&
    commands.length === 1 &&
    commands[0]._id === job._id &&
    removals.length === 1 &&
    removal._id === job.removalRequestId &&
    removal.scope === "profile" &&
    removal.profileId === profileId &&
    removal.status === "requested" &&
    removal.requestedByUserId === requestedByUserId &&
    removal.requestedAt === createdAt &&
    removal.sessionId === undefined &&
    removal.recordingId === undefined &&
    removal.completedAt === undefined &&
    // A truncated audit history cannot establish a singleton quarantine.
    audits.length <= auditLimit &&
    (minimizedAt === undefined
      ? minimizations.length === 0
      : minimizations.length === 1 &&
        minimizations[0].actorUserId === requestedByUserId &&
        minimizations[0].createdAt === minimizedAt &&
        minimizations[0].metadata === undefined) &&
    quarantine.length === 1 &&
    quarantine[0].actorUserId === requestedByUserId &&
    quarantine[0].createdAt === createdAt;
  return matches ? { profile, family, removal, audits } : null;
}

async function boundClaim(
  ctx: MutationCtx,
  claim: Claim,
  now: number,
  stage: keyof typeof deliveries,
) {
  const environment = sandboxEnvironment();
  if (!environment) return null;
  const job = await ctx.db.get(claim.jobId);
  if (
    job?.environment !== environment ||
    job._id !== claim.jobId ||
    job.status !== "running" ||
    job.version !== claim.version ||
    job.profileMinimizedAt !== undefined ||
    stageOf(job) !== stage ||
    !Number.isSafeInteger(now) ||
    job.heartbeatAt === undefined ||
    !Number.isSafeInteger(job.heartbeatAt) ||
    job.heartbeatAt !== job.updatedAt ||
    job.heartbeatAt > now ||
    job.leaseExpiresAt !== job.notBefore ||
    job.notBefore !== job.heartbeatAt + profileDeletionJobPolicy.leaseMs ||
    job.notBefore <= now
  ) {
    return null;
  }

  const binding = await findBoundArchivedProfile(ctx, job, now);
  if (!binding) {
    await releaseClaim(ctx, job, now, {
      status: "partial",
      notBefore: now,
      failureCode: "binding_mismatch",
    });
    return null;
  }
  return { job, profile: binding.profile };
}

function hasSettledChapterPass(job: Job, through: number) {
  const { chaptersVerifiedAt } = job;
  return (
    chaptersVerifiedAt !== undefined &&
    Number.isSafeInteger(chaptersVerifiedAt) &&
    chaptersVerifiedAt >= job.createdAt &&
    chaptersVerifiedAt <= through &&
    job.cursor === undefined &&
    job.passHasUnreconciledChapters === undefined &&
    job.unresolvedPasses === undefined
  );
}

function isTimeBetween(value: number | undefined, from: number, through: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= from && value <= through;
}

function hasValidInvitationProof(job: Job) {
  return (
    isTimeBetween(job.invitationsVerifiedAt, job.createdAt, job.updatedAt) &&
    hasSettledChapterPass(job, job.invitationsVerifiedAt)
  );
}

async function hasBoundMinimization(ctx: MutationCtx, job: Job, now: number) {
  const minimizedAt = job.profileMinimizedAt;
  if (
    !isTimeBetween(minimizedAt, Math.max(1, job.createdAt), now - 1) ||
    job.updatedAt !== minimizedAt ||
    job.notBefore !== minimizedAt ||
    job.attempt !== 0 ||
    !Number.isSafeInteger(job.version) ||
    job.version < 3 ||
    job.leaseExpiresAt !== undefined ||
    job.heartbeatAt !== undefined ||
    job.failureCode !== undefined ||
    !hasValidInvitationProof(job)
  ) {
    return false;
  }

  const [binding, actor, device] = await Promise.all([
    findBoundArchivedProfile(ctx, job, now, minimizedAt),
    ctx.db.get(job.requestedByUserId),
    ctx.db.get(job.deviceId),
  ]);
  if (
    !binding ||
    binding.family.schemaVersion !== FAMILY_SCHEMA_VERSION ||
    binding.profile.displayName !== "" ||
    binding.profile.ageBand !== null ||
    binding.profile.replayAllowedForProfile !== false ||
    Object.hasOwn(binding.profile, "avatarKey") ||
    !isTimeBetween(binding.profile.createdAt, 1, job.createdAt) ||
    binding.removal.lastError !== undefined ||
    binding.audits.some(
      (event) => event.action === "profile.deletion.quarantined" && event.metadata !== undefined,
    ) ||
    actor?._id !== job.requestedByUserId ||
    actor.role !== "adult" ||
    actor.authProvider !== "clerk" ||
    !isTimeBetween(actor.createdAt, 1, job.createdAt) ||
    device?._id !== job.deviceId ||
    device.schemaVersion !== 1 ||
    device.environment !== job.environment ||
    device.adultUserId !== actor._id ||
    !isTimeBetween(device.createdAt, 1, job.createdAt) ||
    (device.status === "active"
      ? device.revokedAt !== undefined
      : device.status !== "revoked" || !isTimeBetween(device.revokedAt, job.createdAt, now))
  ) {
    return false;
  }

  const pendingInvitation = await ctx.db
    .query("invitations")
    .withIndex("by_profile_status", (q) => q.eq("profileId", job.profileId).eq("status", "pending"))
    .first();
  return !pendingInvitation;
}

function firstDueCleanup(
  waiting: Job | null,
  active: Job | null,
  activeDueAt: number | null | undefined,
): DueCleanup | null {
  const waitingDueAt = waiting?.profileMinimizedAt;
  if (waiting && waitingDueAt !== undefined && waitingDueAt + 1 <= (activeDueAt ?? Infinity)) {
    return { job: waiting, dueAt: waitingDueAt + 1 };
  }
  return active && activeDueAt != null ? { job: active, dueAt: activeDueAt } : null;
}

async function findDueProfileLegacyCleanup(
  ctx: MutationCtx,
  environment: Job["environment"],
  now: number,
) {
  const [waiting, active] = await Promise.all([
    ctx.db
      .query("profileDeletionJobs")
      .withIndex("by_environment_status_legacy_due", (q) =>
        q
          .eq("environment", environment)
          .eq("status", "further_inventory_pending")
          .eq("legacyCleanupDueAt", undefined)
          .gt("profileMinimizedAt", 0)
          .lt("profileMinimizedAt", now),
      )
      .first(),
    ctx.db
      .query("profileDeletionJobs")
      .withIndex("by_environment_status_legacy_due", (q) =>
        q
          .eq("environment", environment)
          .eq("status", "further_inventory_pending")
          .gt("legacyCleanupDueAt", 0)
          .lte("legacyCleanupDueAt", now),
      )
      .first(),
  ]);

  return firstDueCleanup(waiting, active, active?.legacyCleanupDueAt);
}

async function findDueProfileCampaignCleanup(
  ctx: MutationCtx,
  environment: Job["environment"],
  now: number,
) {
  const [waiting, active] = await Promise.all([
    ctx.db
      .query("profileDeletionJobs")
      .withIndex("by_environment_status_campaign_due", (q) =>
        q
          .eq("environment", environment)
          .eq("status", "further_inventory_pending")
          .eq("campaignCleanupDueAt", undefined)
          .eq("legacyCleanup.stage", "verified")
          .gt("profileMinimizedAt", 0)
          .lt("profileMinimizedAt", now),
      )
      .first(),
    ctx.db
      .query("profileDeletionJobs")
      .withIndex("by_environment_status_campaign_due", (q) =>
        q
          .eq("environment", environment)
          .eq("status", "further_inventory_pending")
          .gt("campaignCleanupDueAt", null)
          .lte("campaignCleanupDueAt", now),
      )
      .first(),
  ]);

  return firstDueCleanup(waiting, active, active?.campaignCleanupDueAt);
}

async function advanceMinimizedProfileCleanup(
  ctx: MutationCtx,
  environment: Job["environment"],
  now: number,
) {
  if (!Number.isSafeInteger(now + 1) || now <= 0) return;
  const [legacy, campaign] = await Promise.all([
    findDueProfileLegacyCleanup(ctx, environment, now),
    findDueProfileCampaignCleanup(ctx, environment, now),
  ]);
  // Both queues yield after each page. Select across their heads before issuing any pagination.
  if (legacy && (!campaign || legacy.dueAt <= campaign.dueAt)) {
    await advanceProfileLegacyCleanup(ctx, legacy.job, now);
  } else if (campaign) {
    await advanceProfileCampaignCleanup(ctx, campaign.job, now);
  }
}

async function advanceProfileLegacyCleanup(ctx: MutationCtx, job: Job, now: number) {
  const { legacyCleanup: progress, legacyCleanupDueAt: dueAt } = job;
  const priorVersion = progress?.version ?? 0;
  const version = priorVersion + 1;
  const validVersion =
    Number.isSafeInteger(priorVersion) && priorVersion >= 0 && Number.isSafeInteger(version);
  const stopForReview = (reason: Extract<LegacyProgress, { stage: "review" }>["reason"]) =>
    ctx.db.patch(job._id, {
      legacyCleanup: { stage: "review", reason, version: validVersion ? version : 1 },
      legacyCleanupDueAt: null,
    });

  if (
    !validVersion ||
    progress?.stage === "verified" ||
    progress?.stage === "review" ||
    (progress === undefined
      ? dueAt !== undefined
      : priorVersion === 0 ||
        !isTimeBetween(dueAt ?? undefined, (job.profileMinimizedAt ?? now) + 1, now) ||
        (progress.cursor === null
          ? progress.stage === "storyChoices"
          : progress.cursor.length === 0))
  ) {
    await stopForReview("progress_mismatch");
    return;
  }
  if (!(await hasBoundMinimization(ctx, job, now))) {
    await stopForReview("binding_mismatch");
    return;
  }

  // Read, delete, and advance the cursor in one Convex transaction without a scheduled delivery.
  const stage = progress?.stage ?? "storyChoices";
  const cursor = progress?.cursor ?? null;
  const page = await removeProfileLegacyPage(ctx, job, stage, cursor);
  const conflict = progress?.conflict === true || page.conflict;
  if (page.nextCursor !== null && (page.nextCursor === cursor || page.nextCursor.length === 0)) {
    await stopForReview("progress_mismatch");
    return;
  }
  if (page.nextCursor === null && stage === "presence") {
    if (conflict) {
      await stopForReview("row_conflict");
    } else {
      await ctx.db.patch(job._id, {
        legacyCleanup: { version, stage: "verified" },
        legacyCleanupDueAt: null,
        ...(job.campaignCleanup === undefined && job.campaignCleanupDueAt === undefined
          ? { campaignCleanupDueAt: now + 1 }
          : {}),
      });
    }
    return;
  }

  await ctx.db.patch(job._id, {
    legacyCleanup: {
      version,
      stage: page.nextCursor === null ? "presence" : stage,
      cursor: page.nextCursor,
      conflict,
    },
    // Fence a duplicate tick and let older waiting jobs take their turn before the next page.
    legacyCleanupDueAt: now + 1,
  });
}

async function advanceProfileCampaignCleanup(ctx: MutationCtx, job: Job, now: number) {
  const { campaignCleanup: progress, campaignCleanupDueAt: dueAt, legacyCleanup } = job;
  const priorVersion = progress?.version ?? 0;
  const version = priorVersion + 1;
  const validVersion =
    Number.isSafeInteger(priorVersion) && priorVersion >= 0 && Number.isSafeInteger(version);
  const stopForReview = (reason: Extract<CampaignProgress, { stage: "review" }>["reason"]) =>
    ctx.db.patch(job._id, {
      campaignCleanup: { stage: "review", reason, version: validVersion ? version : 1 },
      campaignCleanupDueAt: null,
    });

  const validDueAt = isTimeBetween(dueAt ?? undefined, (job.profileMinimizedAt ?? now) + 1, now);
  if (
    !validVersion ||
    (dueAt !== undefined && !validDueAt) ||
    (progress !== undefined &&
      (progress.stage !== "campaigns" ||
        priorVersion === 0 ||
        !validDueAt ||
        progress.cursor.length === 0))
  ) {
    await stopForReview("progress_mismatch");
    return;
  }
  if (
    legacyCleanup?.stage !== "verified" ||
    !Number.isSafeInteger(legacyCleanup.version) ||
    legacyCleanup.version < 2 ||
    job.legacyCleanupDueAt !== null ||
    !(await hasBoundMinimization(ctx, job, now))
  ) {
    await stopForReview("binding_mismatch");
    return;
  }

  const cursor = progress?.cursor ?? null;
  let page: Awaited<ReturnType<typeof minimizeProfileCampaignPage>>;
  try {
    page = await minimizeProfileCampaignPage(ctx, job, cursor);
  } catch (error) {
    // The helper reports cursor errors before touching campaign rows. Other failures roll back.
    if (!(error instanceof ProfileCampaignCursorError)) throw error;
    await stopForReview("progress_mismatch");
    return;
  }

  const conflict = progress?.conflict === true || page.conflict;
  if (page.nextCursor === null) {
    if (conflict) {
      await stopForReview("row_conflict");
    } else {
      await ctx.db.patch(job._id, {
        campaignCleanup: { stage: "verified", version },
        campaignCleanupDueAt: null,
      });
    }
    return;
  }
  await ctx.db.patch(job._id, {
    campaignCleanup: { stage: "campaigns", version, cursor: page.nextCursor, conflict },
    campaignCleanupDueAt: now + 1,
  });
}

function hasValidStoppedProgress(job: Job) {
  const stage = stageOf(job);
  if (stage === "minimization" && !hasValidInvitationProof(job)) return false;
  if (stage === "invitations" && !hasSettledChapterPass(job, job.updatedAt)) return false;
  if (stage === "chapters") {
    const { cursor, passHasUnreconciledChapters, unresolvedPasses } = job;
    if (
      (cursor === undefined
        ? passHasUnreconciledChapters !== undefined
        : typeof cursor !== "string" ||
          cursor.length === 0 ||
          typeof passHasUnreconciledChapters !== "boolean") ||
      (unresolvedPasses !== undefined &&
        (!Number.isSafeInteger(unresolvedPasses) ||
          unresolvedPasses < 1 ||
          unresolvedPasses > profileDeletionJobPolicy.maxBackoffExponent + 1))
    ) {
      return false;
    }
  }

  if (job.failureCode === "lease_expired") {
    return (
      job.attempt === profileDeletionJobPolicy.maxDeliveryAttempts &&
      job.notBefore === job.updatedAt + backoff(job.attempt)
    );
  }
  return (
    job.notBefore === job.updatedAt &&
    ((stage === "chapters" && job.failureCode === "chapter_conflict") ||
      (stage === "invitations" && job.failureCode === "invitation_conflict") ||
      (stage === "minimization" && job.failureCode === "minimization_conflict"))
  );
}

export async function requeueStoppedProfileDeletionJob(
  ctx: MutationCtx,
  { jobId, version }: Claim,
  now: number,
): Promise<boolean> {
  const environment = sandboxEnvironment();
  if (
    !environment ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(version) ||
    version < 3 ||
    // Allow the requeue, claim and delivery to commit a version each.
    !Number.isSafeInteger(version + 3)
  ) {
    return false;
  }

  const job = await ctx.db.get(jobId);
  if (
    job?.environment !== environment ||
    job._id !== jobId ||
    job.version !== version ||
    job.status !== "partial" ||
    job.leaseExpiresAt !== undefined ||
    job.heartbeatAt !== undefined ||
    job.profileMinimizedAt !== undefined ||
    !isTimeBetween(job.updatedAt, job.createdAt, now) ||
    !isTimeBetween(job.notBefore, job.updatedAt, now) ||
    !Number.isSafeInteger(job.attempt) ||
    job.attempt < 1 ||
    job.attempt > profileDeletionJobPolicy.maxDeliveryAttempts ||
    version < 2 * job.attempt + 1 ||
    !hasValidStoppedProgress(job)
  ) {
    return false;
  }

  const targetType = "profile_deletion_recovery";
  const [binding, actor, device, priorRecovery] = await Promise.all([
    findBoundArchivedProfile(ctx, job, now),
    ctx.db.get(job.requestedByUserId),
    ctx.db.get(job.deviceId),
    ctx.db
      .query("auditLogs")
      .withIndex("by_target", (q) => q.eq("targetType", targetType).eq("targetId", jobId))
      .first(),
  ]);
  if (
    priorRecovery ||
    !binding ||
    binding.family.schemaVersion !== FAMILY_SCHEMA_VERSION ||
    binding.profile.ageBand === null ||
    !isTimeBetween(binding.profile.createdAt, 0, job.createdAt) ||
    binding.removal.lastError !== undefined ||
    binding.audits.some((event) => event.action === "profile.deletion.restore_minimized") ||
    actor?._id !== job.requestedByUserId ||
    actor.role !== "adult" ||
    actor.authProvider !== "clerk" ||
    !isTimeBetween(actor.createdAt, 0, job.createdAt) ||
    device?._id !== job.deviceId ||
    device.adultUserId !== actor._id ||
    device.schemaVersion !== 1 ||
    device.environment !== environment ||
    !isTimeBetween(device.createdAt, 0, job.createdAt) ||
    // Historical authorization can survive a subsequent device revocation.
    (device.status === "active"
      ? device.revokedAt !== undefined
      : !isTimeBetween(device.revokedAt, job.createdAt, now))
  ) {
    return false;
  }

  // Start any incomplete chapter pass at the head. The cron rechecks the saved stage.
  await releaseClaim(ctx, job, now, {
    status: "queued",
    notBefore: now,
    attempt: 0,
    cursor: undefined,
    passHasUnreconciledChapters: undefined,
    unresolvedPasses: undefined,
    failureCode: undefined,
  });
  await ctx.db.insert("auditLogs", {
    targetType,
    targetId: jobId,
    action: "profile.deletion.requeued",
    createdAt: now,
  });
  return true;
}

export async function reconcileProfileChapters(ctx: MutationCtx, claim: Claim, now: number) {
  const bound = await boundClaim(ctx, claim, now, "chapters");
  if (!bound) return;
  const { job } = bound;

  const limit = profileDeletionJobPolicy.chapterBatch;
  const page = await ctx.db
    .query("chapters")
    .withIndex("by_family_profile", (q) =>
      q.eq("familyId", job.familyId).eq("profileId", job.profileId),
    )
    .paginate({ cursor: job.cursor ?? null, numItems: limit, maximumRowsRead: limit });
  let unresolved = job.passHasUnreconciledChapters === true;
  for (const chapter of page.page) {
    const result = await admitProfileChapter(ctx, job, chapter, now);
    if (result === "conflict") {
      await releaseClaim(ctx, job, now, {
        status: "partial",
        notBefore: now,
        failureCode: "chapter_conflict",
      });
      return;
    }
    unresolved ||= result !== "completed";
  }

  if (!page.isDone) {
    await releaseClaim(ctx, job, now, {
      status: "queued",
      notBefore: now + 1,
      cursor: page.continueCursor,
      passHasUnreconciledChapters: unresolved,
      attempt: 0,
    });
    return;
  }

  const unresolvedPasses = Math.min(
    (job.unresolvedPasses ?? 0) + 1,
    profileDeletionJobPolicy.maxBackoffExponent + 1,
  );
  await releaseClaim(ctx, job, now, {
    status: unresolved ? "retry_wait" : "further_inventory_pending",
    notBefore: unresolved ? now + backoff(unresolvedPasses) : now,
    cursor: undefined,
    passHasUnreconciledChapters: undefined,
    unresolvedPasses: unresolved ? unresolvedPasses : undefined,
    chaptersVerifiedAt: unresolved ? undefined : now,
    attempt: 0,
  });
}

export async function reconcileProfileInvitations(ctx: MutationCtx, claim: Claim, now: number) {
  const bound = await boundClaim(ctx, claim, now, "invitations");
  if (!bound) return;
  const { job } = bound;

  if (!hasSettledChapterPass(job, job.updatedAt)) {
    await releaseClaim(ctx, job, now, {
      status: "partial",
      notBefore: now,
      failureCode: "chapter_conflict",
    });
    return;
  }

  const page = await removeProfileInvitationPage(ctx, job, now);
  if (page.state === "blocked") {
    await releaseClaim(ctx, job, now, {
      status: "partial",
      notBefore: now,
      failureCode: "invitation_conflict",
    });
    return;
  }

  await releaseClaim(ctx, job, now, {
    status: "further_inventory_pending",
    notBefore: page.state === "pending" ? now + 1 : now,
    invitationsVerifiedAt: page.state === "verified" ? now : undefined,
    attempt: 0,
  });
}

export async function minimizeArchivedProfile(ctx: MutationCtx, claim: Claim, now: number) {
  const bound = await boundClaim(ctx, claim, now, "minimization");
  if (!bound) return;
  const { job, profile } = bound;

  const { profileId } = job;
  if (
    !hasValidInvitationProof(job) ||
    (await ctx.db
      .query("invitations")
      .withIndex("by_profile_status", (q) => q.eq("profileId", profileId).eq("status", "pending"))
      .first())
  ) {
    await releaseClaim(ctx, job, now, {
      status: "partial",
      notBefore: now,
      failureCode: "minimization_conflict",
    });
    return;
  }

  // Keep the quarantine timestamp and resource binding intact for current receipt authority.
  await ctx.db.replace(profileId, {
    familyId: job.familyId,
    tenantMigrationVersion: FAMILY_TENANT_MIGRATION_VERSION,
    ownerUserId: profile.ownerUserId,
    status: "archived",
    displayName: "",
    ageBand: null,
    replayAllowedForProfile: false,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  });
  await ctx.db.insert("auditLogs", {
    actorUserId: job.requestedByUserId,
    action: minimizationAudit,
    targetType: "profile",
    targetId: profileId,
    createdAt: now,
  });
  await releaseClaim(ctx, job, now, {
    status: "further_inventory_pending",
    notBefore: now,
    profileMinimizedAt: now,
    attempt: 0,
  });
}
