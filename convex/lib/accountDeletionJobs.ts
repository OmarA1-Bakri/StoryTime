import { accountDeletionRequestPayloadSchema } from "@storytime/validators";
import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { revokeAccountDevicePage } from "./accountDeviceCleanup";
import { removeAccountDeviceRegistrationPage } from "./accountDeviceRegistrationCleanup";
import { removeAccountExportPage } from "./accountExportCleanup";
import { removeAccountInvitationPage } from "./accountInvitationCleanup";
import { removeAccountNotificationPage } from "./accountNotificationCleanup";
import { removeAccountPlaybackPage } from "./accountPlaybackCleanup";
import { removeAccountSafetyAlertPage } from "./accountSafetyAlertCleanup";

type Job = Doc<"accountDeletionJobs">;
type Claim = { jobId: Id<"accountDeletionJobs">; version: number };

const removePreferences = makeFunctionReference<"mutation", Claim>(
  "accountDeletionJobs:removePreferences",
);
const removeDevices = makeFunctionReference<"mutation", Claim>("accountDeletionJobs:removeDevices");
const removeInventory = makeFunctionReference<"mutation", Claim>(
  "accountDeletionJobs:removeInventory",
);
const inventoryStages = {
  playback: { removePage: removeAccountPlaybackPage, proof: "playbackRemoval" },
  exports: { removePage: removeAccountExportPage, proof: "exportsRemoval" },
  notifications: { removePage: removeAccountNotificationPage, proof: "notificationsRemoval" },
  safetyAlerts: { removePage: removeAccountSafetyAlertPage, proof: "safetyAlertsRemoval" },
  deviceRegistrations: {
    removePage: removeAccountDeviceRegistrationPage,
    proof: "deviceRegistrationsRemoval",
  },
  pendingInvitations: {
    removePage: removeAccountInvitationPage,
    proof: "pendingInvitationsRemoval",
  },
} as const;

export const accountDeletionJobPolicy = {
  batchPerStatus: 8,
  preferenceBatch: 16,
  leaseMs: 60_000,
  retryBaseMs: 60_000,
  maxAttempts: 3,
} as const;

function accountDeletionEnvironment() {
  const environment = process.env.APP_ENV;
  return environment === "development" || environment === "test" ? environment : null;
}

export async function recoverDueAccountDeletionJobs(ctx: MutationCtx, timestamp: number) {
  const environment = accountDeletionEnvironment();
  if (!environment) return;

  const { batchPerStatus, leaseMs, retryBaseMs, maxAttempts } = accountDeletionJobPolicy;
  // Give each due status its own quota so an influx of new work cannot starve recovery.
  for (const status of ["claimed", "retry_wait", "pending", "further_inventory_pending"] as const) {
    const jobs =
      status === "further_inventory_pending"
        ? await ctx.db
            .query("accountDeletionJobs")
            .withIndex("by_environment_inventory_due", (q) =>
              q
                .eq("environment", environment)
                .eq("status", status)
                .eq("pendingInvitationsRemoval", undefined)
                .lte("notBefore", timestamp),
            )
            .take(batchPerStatus)
        : await ctx.db
            .query("accountDeletionJobs")
            .withIndex("by_environment_status_due", (q) =>
              q.eq("environment", environment).eq("status", status).lte("notBefore", timestamp),
            )
            .take(batchPerStatus);
    for (const job of jobs) {
      const version = job.version + 1;
      if (status === "claimed") {
        await ctx.db.patch(job._id, {
          status: job.attempt >= maxAttempts ? "dead_letter" : "retry_wait",
          version,
          notBefore: timestamp + retryBaseMs * 2 ** (job.attempt - 1),
          heartbeatAt: undefined,
          failureCode: "lease_expired",
        });
        continue;
      }

      // Recording the claim and scheduling its delivery commit together. While claimed,
      // notBefore is the lease deadline. Each delivery has a single bounded transaction.
      await ctx.db.patch(job._id, {
        status: "claimed",
        version,
        attempt: status === "further_inventory_pending" ? 1 : job.attempt + 1,
        notBefore: timestamp + leaseMs,
        heartbeatAt: timestamp,
      });
      const operation = job.devicesRemoval
        ? removeInventory
        : job.preferencesRemoval || status === "further_inventory_pending"
          ? removeDevices
          : removePreferences;
      await ctx.scheduler.runAfter(0, operation, { jobId: job._id, version });
    }
  }
}

async function accountBindingFailure(ctx: MutationCtx, job: Job, timestamp: number) {
  const { userId } = job;
  const [user, jobs, removals, audits] = await Promise.all([
    ctx.db.get(userId),
    ctx.db
      .query("accountDeletionJobs")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(2),
    ctx.db
      .query("dataRemovalRequests")
      .withIndex("by_requester_scope", (q) =>
        q.eq("requestedByUserId", userId).eq("scope", "account"),
      )
      .take(2),
    ctx.db
      .query("auditLogs")
      .withIndex("by_target", (q) =>
        q.eq("targetType", "account_deletion_job").eq("targetId", job._id),
      )
      .take(2),
  ]);
  const [removal] = removals;
  const [audit] = audits;
  if (
    user?.status !== "disabled" ||
    user.role !== "adult" ||
    user.authProvider !== "clerk" ||
    user.updatedAt < job.quarantinedAt ||
    !Number.isSafeInteger(job.quarantinedAt) ||
    job.quarantinedAt < 0 ||
    job.quarantinedAt > timestamp ||
    !accountDeletionRequestPayloadSchema.safeParse({ requestId: job.requestId }).success ||
    jobs.length !== 1 ||
    jobs[0]._id !== job._id ||
    removals.length !== 1 ||
    removal._id !== job.removalRequestId ||
    removal.status !== "requested" ||
    removal.requestedAt !== job.quarantinedAt ||
    removal.profileId !== undefined ||
    removal.sessionId !== undefined ||
    removal.recordingId !== undefined ||
    removal.completedAt !== undefined ||
    audits.length !== 1 ||
    audit.actorUserId !== userId ||
    audit.action !== "account_deletion_quarantined" ||
    audit.createdAt !== job.quarantinedAt
  ) {
    return "binding_mismatch";
  }

  // Recheck the ownership, membership and session fences used by request admission.
  const owned = await Promise.all([
    ...(["active", "deleting", "ownership_pending"] as const).map((status) =>
      ctx.db
        .query("families")
        .withIndex("by_owner_status", (q) => q.eq("ownerUserId", userId).eq("status", status))
        .first(),
    ),
    ctx.db
      .query("familyOwnershipResolutions")
      .withIndex("by_prior_owner_status", (q) =>
        q.eq("priorOwnerUserId", userId).eq("status", "pending"),
      )
      .first(),
    ...(["active", "archived"] as const).map((status) =>
      ctx.db
        .query("profiles")
        .withIndex("by_owner_status", (q) => q.eq("ownerUserId", userId).eq("status", status))
        .first(),
    ),
    ctx.db
      .query("provisionalChildSlots")
      .withIndex("by_owner_expiry", (q) => q.eq("ownerUserId", userId).gt("expiresAt", timestamp))
      .first(),
  ]);
  if (owned.some(Boolean)) return "ownership_required";

  const [member, grant, lock, caller, recipient] = await Promise.all([
    ctx.db
      .query("familyMembers")
      .withIndex("by_adult_status", (q) => q.eq("adultUserId", userId).eq("status", "active"))
      .first(),
    ctx.db
      .query("accessGrants")
      .withIndex("by_adult_status", (q) => q.eq("adultUserId", userId).eq("status", "active"))
      .first(),
    ctx.db
      .query("childModeLocks")
      .withIndex("by_user_release", (q) => q.eq("userId", userId).eq("releasedAt", undefined))
      .first(),
    ctx.db
      .query("callSessions")
      .withIndex("by_caller_open", (q) => q.eq("callerAdultId", userId).eq("open", true))
      .first(),
    ctx.db
      .query("callSessions")
      .withIndex("by_recipient_open", (q) => q.eq("recipientAdultId", userId).eq("open", true))
      .first(),
  ]);
  if (member || grant) return "membership_review";
  if (lock || caller || recipient) return "active_session";
  return null;
}

async function readClaim(ctx: MutationCtx, claim: Claim, timestamp: number) {
  const environment = accountDeletionEnvironment();
  if (!environment) return;

  const job = await ctx.db.get(claim.jobId);
  if (
    job?.environment !== environment ||
    job.status !== "claimed" ||
    job.version !== claim.version ||
    job.heartbeatAt === undefined ||
    job.notBefore <= timestamp
  ) {
    return;
  }

  return job;
}

function scopedPreferences(ctx: MutationCtx, job: Job) {
  return ctx.db
    .query("accountNotificationPreferences")
    .withIndex("by_adult_environment", (q) =>
      q.eq("adultUserId", job.userId).eq("environment", job.environment),
    );
}

function validProofTime(verifiedAt: number | undefined, earliest: number, timestamp: number) {
  return (
    verifiedAt !== undefined &&
    Number.isSafeInteger(verifiedAt) &&
    verifiedAt >= earliest &&
    verifiedAt <= timestamp
  );
}

function validTeardownCount(count: number) {
  return Number.isSafeInteger(count) && count >= 0;
}

function inventoryTarget(job: Job) {
  if (job.deviceRegistrationsRemoval) return "pendingInvitations";
  if (job.safetyAlertsRemoval) return "deviceRegistrations";
  if (job.notificationsRemoval) return "safetyAlerts";
  return job.exportsRemoval ? "notifications" : job.playbackRemoval ? "exports" : "playback";
}

function hasInventoryState(job: Job) {
  return (
    job.playbackRemoval !== undefined ||
    job.exportsRemoval !== undefined ||
    job.notificationsRemoval !== undefined ||
    job.safetyAlertsRemoval !== undefined ||
    job.deviceRegistrationsRemoval !== undefined ||
    job.pendingInvitationsRemoval !== undefined ||
    job.inventoryCleanupProgress !== undefined
  );
}

function validInventoryProgress(job: Job, timestamp: number) {
  const {
    preferencesRemoval,
    devicesRemoval,
    playbackRemoval,
    exportsRemoval,
    notificationsRemoval,
    safetyAlertsRemoval,
    deviceRegistrationsRemoval,
  } = job;
  if (
    !devicesRemoval ||
    !preferencesRemoval ||
    job.deviceCleanupProgress ||
    job.pendingInvitationsRemoval
  ) {
    return false;
  }

  const { verifiedAbsentAt, teardownsScheduled } = devicesRemoval;
  const progress = job.inventoryCleanupProgress;
  return (
    validProofTime(verifiedAbsentAt, preferencesRemoval.verifiedAbsentAt, timestamp) &&
    validTeardownCount(teardownsScheduled) &&
    (!playbackRemoval ||
      validProofTime(playbackRemoval.verifiedAbsentAt, verifiedAbsentAt, timestamp)) &&
    (!exportsRemoval ||
      (playbackRemoval !== undefined &&
        validProofTime(
          exportsRemoval.verifiedAbsentAt,
          playbackRemoval.verifiedAbsentAt,
          timestamp,
        ))) &&
    (!notificationsRemoval ||
      (exportsRemoval !== undefined &&
        validProofTime(
          notificationsRemoval.verifiedAbsentAt,
          exportsRemoval.verifiedAbsentAt,
          timestamp,
        ))) &&
    (!safetyAlertsRemoval ||
      (notificationsRemoval !== undefined &&
        validProofTime(
          safetyAlertsRemoval.verifiedAbsentAt,
          notificationsRemoval.verifiedAbsentAt,
          timestamp,
        ))) &&
    (!deviceRegistrationsRemoval ||
      (safetyAlertsRemoval !== undefined &&
        validProofTime(
          deviceRegistrationsRemoval.verifiedAbsentAt,
          safetyAlertsRemoval.verifiedAbsentAt,
          timestamp,
        ))) &&
    (!progress ||
      (progress.target === inventoryTarget(job) &&
        ((progress.target !== "playback" &&
          progress.target !== "safetyAlerts" &&
          progress.target !== "pendingInvitations") ||
          progress.cursor === "") &&
        (progress.target !== "deviceRegistrations" || progress.cursor !== "")))
  );
}

function activeAccountDevice(ctx: MutationCtx, job: Job) {
  return ctx.db
    .query("trustedDevices")
    .withIndex("by_adult_environment_status", (q) =>
      q.eq("adultUserId", job.userId).eq("environment", job.environment).eq("status", "active"),
    )
    .first();
}

function validRecoveryProgress(job: Job) {
  if (
    job.preferencesRemoval &&
    !validProofTime(job.preferencesRemoval.verifiedAbsentAt, job.quarantinedAt, job.notBefore)
  ) {
    return false;
  }
  if (job.devicesRemoval) return validInventoryProgress(job, job.notBefore);
  if (hasInventoryState(job)) return false;

  const progress = job.deviceCleanupProgress;
  return (
    !progress ||
    (job.preferencesRemoval !== undefined &&
      progress.cursor !== "" &&
      validTeardownCount(progress.teardownsScheduled))
  );
}

export async function requeueStoppedAccountDeletionJob(
  ctx: MutationCtx,
  { jobId, version }: Claim,
  timestamp: number,
): Promise<boolean> {
  const environment = accountDeletionEnvironment();
  if (
    !environment ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    // Requeue, claim and delivery each commit a new version.
    !Number.isSafeInteger(version + 3) ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0
  ) {
    return false;
  }

  const job = await ctx.db.get(jobId);
  const { maxAttempts } = accountDeletionJobPolicy;
  if (
    job?.environment !== environment ||
    job.version !== version ||
    job.status !== "dead_letter" ||
    job.heartbeatAt !== undefined ||
    !validProofTime(job.notBefore, job.quarantinedAt, timestamp) ||
    !Number.isSafeInteger(job.attempt) ||
    job.attempt < 1 ||
    job.attempt > maxAttempts ||
    (job.failureCode !== "active_session" &&
      !(job.failureCode === "lease_expired" && job.attempt === maxAttempts)) ||
    !validRecoveryProgress(job)
  ) {
    return false;
  }

  const recoveryTarget = "account_deletion_recovery";
  const [priorRecovery, bindingFailure, preference, device] = await Promise.all([
    ctx.db
      .query("auditLogs")
      .withIndex("by_target", (q) => q.eq("targetType", recoveryTarget).eq("targetId", job._id))
      .first(),
    accountBindingFailure(ctx, job, timestamp),
    job.preferencesRemoval ? scopedPreferences(ctx, job).first() : null,
    job.devicesRemoval ? activeAccountDevice(ctx, job) : null,
  ]);
  if (priorRecovery || bindingFailure || preference || device) return false;

  // The indexed audit row spends the recovery window in the same transaction as the requeue.
  await ctx.db.patch(job._id, {
    status: "pending",
    version: version + 1,
    attempt: 0,
    notBefore: timestamp,
    failureCode: undefined,
  });
  await ctx.db.insert("auditLogs", {
    targetType: recoveryTarget,
    targetId: job._id,
    action: "account_deletion_requeued",
    createdAt: timestamp,
  });
  return true;
}

async function postPreferenceFailure(ctx: MutationCtx, job: Job, timestamp: number) {
  const failure = await accountBindingFailure(ctx, job, timestamp);
  if (failure) return failure;
  if (!validProofTime(job.preferencesRemoval?.verifiedAbsentAt, job.quarantinedAt, timestamp)) {
    return "binding_mismatch";
  }
  return (await scopedPreferences(ctx, job).first()) ? "preferences_present" : null;
}

export async function removeAccountPreferences(ctx: MutationCtx, claim: Claim, timestamp: number) {
  const job = await readClaim(ctx, claim, timestamp);
  if (!job || job.preferencesRemoval || job.devicesRemoval) return;

  const failureCode = hasInventoryState(job)
    ? "binding_mismatch"
    : await accountBindingFailure(ctx, job, timestamp);
  const release = { version: job.version + 1, heartbeatAt: undefined };
  if (failureCode) {
    await ctx.db.patch(job._id, { ...release, status: "dead_letter", failureCode });
    return;
  }

  for (const row of await scopedPreferences(ctx, job).take(
    accountDeletionJobPolicy.preferenceBatch,
  )) {
    await ctx.db.delete(row._id);
  }

  // Commit the absence proof with the deletes. The same transaction leaves partial batches
  // queued behind older work, and an interrupted transaction leaves no partial result.
  const remaining = await scopedPreferences(ctx, job).first();
  await ctx.db.patch(job._id, {
    ...release,
    status: "pending",
    attempt: 0,
    notBefore: timestamp + 1,
    failureCode: undefined,
    preferencesRemoval: remaining ? undefined : { schemaVersion: 1, verifiedAbsentAt: timestamp },
  });
}

export async function removeAccountDevices(ctx: MutationCtx, claim: Claim, timestamp: number) {
  const job = await readClaim(ctx, claim, timestamp);
  if (!job || job.devicesRemoval) return;

  const failureCode = hasInventoryState(job)
    ? "binding_mismatch"
    : await postPreferenceFailure(ctx, job, timestamp);
  const release = { version: job.version + 1, heartbeatAt: undefined };
  if (failureCode) {
    await ctx.db.patch(job._id, { ...release, status: "dead_letter", failureCode });
    return;
  }

  const page = await revokeAccountDevicePage(ctx, job, timestamp);
  if (page.state === "pending") {
    await ctx.db.patch(job._id, {
      ...release,
      status: "pending",
      attempt: 0,
      notBefore: timestamp + 1,
      failureCode: undefined,
      deviceCleanupProgress: { cursor: page.cursor, teardownsScheduled: page.teardownsScheduled },
    });
    return;
  }
  await ctx.db.patch(job._id, {
    ...release,
    status: "further_inventory_pending",
    notBefore: timestamp,
    failureCode: undefined,
    deviceCleanupProgress: undefined,
    devicesRemoval: {
      schemaVersion: 1,
      verifiedAbsentAt: timestamp,
      teardownsScheduled: page.teardownsScheduled,
    },
  });
}

export async function removeAccountInventory(ctx: MutationCtx, claim: Claim, timestamp: number) {
  const job = await readClaim(ctx, claim, timestamp);
  if (!job?.devicesRemoval) return;

  const target = inventoryTarget(job);
  const progress = job.inventoryCleanupProgress;
  const release = { version: job.version + 1, heartbeatAt: undefined };
  const failureCode = await postPreferenceFailure(ctx, job, timestamp);
  if (failureCode) {
    await ctx.db.patch(job._id, { ...release, status: "dead_letter", failureCode });
    return;
  }

  if (!validInventoryProgress(job, timestamp)) {
    await ctx.db.patch(job._id, {
      ...release,
      status: "dead_letter",
      failureCode: "binding_mismatch",
    });
    return;
  }

  const activeDevice = await activeAccountDevice(ctx, job);
  if (activeDevice) {
    await ctx.db.patch(job._id, {
      ...release,
      status: "dead_letter",
      failureCode: "devices_present",
    });
    return;
  }

  const { removePage, proof } = inventoryStages[target];
  const page = await removePage(ctx, job, timestamp, progress?.cursor ?? null);
  if (page.state === "blocked") {
    await ctx.db.patch(job._id, {
      ...release,
      status: "dead_letter",
      failureCode: "binding_mismatch",
    });
    return;
  }

  const checkpoint = { schemaVersion: 1 as const, verifiedAbsentAt: timestamp };
  // Page effects and their checkpoint commit together. Successful pages go behind older due work.
  await ctx.db.patch(job._id, {
    ...release,
    status:
      page.state === "verified" && target !== "playback" ? "further_inventory_pending" : "pending",
    attempt: 0,
    notBefore: timestamp + 1,
    failureCode: undefined,
    inventoryCleanupProgress:
      page.state === "pending" ? { target, cursor: page.cursor } : undefined,
    ...(page.state === "verified" ? { [proof]: checkpoint } : {}),
  });
}
