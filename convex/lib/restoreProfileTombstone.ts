import { FAMILY_SCHEMA_VERSION, FAMILY_TENANT_MIGRATION_VERSION } from "@storytime/validators";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import type { RestoreProfileDecision, RestoreTombstoneGate } from "./restoreTombstones";

type Database = MutationCtx["db"];
const quarantineAction = "profile.deletion.quarantined";
const restoreMinimizationAction = "profile.deletion.restore_minimized";
const auditLimit = 16;

function block(reason: "scope" | "baseline" | "ambiguous"): never {
  throw new Error(`restore_tombstones_${reason}`);
}

function hasExactFields(row: Doc<"profileDeletionJobs">, expected: Record<string, unknown>) {
  const { _id, _creationTime, ...fields } = row;
  const entries = Object.entries(fields);
  return (
    entries.length === Object.keys(expected).length &&
    entries.every(([key, value]) => Object.hasOwn(expected, key) && expected[key] === value)
  );
}

async function restoreMinimization(
  db: Database,
  profile: Doc<"profiles">,
  familyId: Id<"families">,
  requester: Id<"users">,
  decidedAt: number,
  minimizedAt: number,
) {
  await db.replace(profile._id, {
    familyId,
    tenantMigrationVersion: FAMILY_TENANT_MIGRATION_VERSION,
    ownerUserId: profile.ownerUserId,
    status: "archived",
    displayName: "",
    ageBand: null,
    replayAllowedForProfile: false,
    createdAt: profile.createdAt,
    updatedAt: decidedAt,
  });
  // Restored identifiers are gone, but the candidate must establish its own cleanup evidence.
  await db.insert("auditLogs", {
    actorUserId: requester,
    action: restoreMinimizationAction,
    targetType: "profile",
    targetId: profile._id,
    createdAt: minimizedAt,
  });
}

/** Apply the source decision in the caller's isolated transaction. */
export async function reapplyProfileTombstone(
  db: Database,
  decision: RestoreProfileDecision,
  environment: RestoreTombstoneGate["environment"],
): Promise<boolean> {
  const { ownerUserId, requestId, profileCreatedAt, decidedAt, minimizedAt } = decision;
  const profileId = db.normalizeId("profiles", decision.profileId);
  const familyId = db.normalizeId("families", decision.familyId);
  const requester = db.normalizeId("users", decision.requestedByUserId);
  const deviceId = db.normalizeId("trustedDevices", decision.deviceId);
  if (!profileId || !familyId || !requester || !deviceId) block("scope");

  const [profile, family, actor, device, openCall, jobs, commands, removals, audits] =
    await Promise.all([
      db.get(profileId),
      db.get(familyId),
      db.get(requester),
      db.get(deviceId),
      db
        .query("callSessions")
        .withIndex("by_family_profile_open", (q) =>
          q.eq("familyId", familyId).eq("profileId", profileId).eq("open", true),
        )
        .first(),
      db
        .query("profileDeletionJobs")
        .withIndex("by_profile", (q) => q.eq("profileId", profileId))
        .take(2),
      db
        .query("profileDeletionJobs")
        .withIndex("by_requester_request", (q) =>
          q.eq("requestedByUserId", requester).eq("requestId", requestId),
        )
        .take(2),
      db
        .query("dataRemovalRequests")
        .withIndex("by_profile_scope_status", (q) =>
          q.eq("profileId", profileId).eq("scope", "profile"),
        )
        .take(2),
      db
        .query("auditLogs")
        .withIndex("by_target", (q) => q.eq("targetType", "profile").eq("targetId", profileId))
        .take(auditLimit + 1),
    ]);
  if (
    profile?.familyId !== familyId ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION ||
    profile.ownerUserId !== ownerUserId ||
    profile.createdAt !== profileCreatedAt ||
    family?.ownerUserId !== ownerUserId ||
    family.schemaVersion !== FAMILY_SCHEMA_VERSION ||
    actor?.role !== "adult" ||
    actor.authProvider !== "clerk" ||
    device?.adultUserId !== requester ||
    device.schemaVersion !== 1 ||
    device.environment !== environment ||
    !Number.isSafeInteger(device.createdAt) ||
    device.createdAt <= 0 ||
    device.createdAt > decidedAt
  ) {
    block("scope");
  }
  const [job] = jobs;
  const [removal] = removals;
  const quarantines = audits.filter((audit) => audit.action === quarantineAction);
  const restoredMinimizations = audits.filter(
    (audit) => audit.action === restoreMinimizationAction,
  );
  if (
    jobs.length > 1 ||
    commands.length > 1 ||
    job?._id !== commands[0]?._id ||
    removals.length > 1 ||
    audits.length > auditLimit ||
    quarantines.length > 1 ||
    restoredMinimizations.length > 1
  ) {
    block("ambiguous");
  }
  if (openCall || audits.some((audit) => audit.action === "profile.deletion.minimized")) {
    block("baseline");
  }
  const initialJob = {
    schemaVersion: 1,
    version: 1,
    environment,
    familyId,
    profileId,
    requestedByUserId: requester,
    deviceId,
    requestId,
    status: "queued",
    attempt: 0,
    createdAt: decidedAt,
    updatedAt: decidedAt,
    notBefore: decidedAt,
  } as const;
  const [quarantine] = quarantines;
  const [restoredMinimization] = restoredMinimizations;
  if (job || removal) {
    if (
      !job ||
      !removal ||
      !hasExactFields(job, { ...initialJob, removalRequestId: removal._id }) ||
      removal.status !== "requested" ||
      removal.requestedByUserId !== requester ||
      removal.requestedAt !== decidedAt ||
      removal.sessionId !== undefined ||
      removal.recordingId !== undefined ||
      removal.completedAt !== undefined ||
      removal.lastError !== undefined ||
      profile.status !== "archived" ||
      profile.updatedAt !== decidedAt ||
      quarantine?.actorUserId !== requester ||
      quarantine.createdAt !== decidedAt
    ) {
      block("baseline");
    }
    // Recovery is local to this job, so the independent restore ledger cannot replay it.
    const recoveryAudits = await db
      .query("auditLogs")
      .withIndex("by_target", (q) =>
        q.eq("targetType", "profile_deletion_recovery").eq("targetId", job._id),
      )
      .take(auditLimit + 1);
    if (
      recoveryAudits.length > auditLimit ||
      recoveryAudits.some((audit) => audit.action === "profile.deletion.requeued")
    ) {
      block("baseline");
    }
    if (restoredMinimization) {
      if (
        restoredMinimization.actorUserId !== requester ||
        restoredMinimization.createdAt !== minimizedAt ||
        profile.displayName !== "" ||
        profile.ageBand !== null ||
        profile.replayAllowedForProfile ||
        "avatarKey" in profile
      ) {
        block("baseline");
      }
      return false;
    }
    if (profile.ageBand === null) block("baseline");
    if (minimizedAt === null) return false;
    if (audits.length === auditLimit) block("baseline");
    await restoreMinimization(db, profile, familyId, requester, decidedAt, minimizedAt);
    return true;
  }
  if (
    quarantine ||
    restoredMinimization ||
    profile.status !== "active" ||
    profile.ageBand === null ||
    !Number.isSafeInteger(profile.updatedAt) ||
    profile.updatedAt < profile.createdAt ||
    profile.updatedAt > decidedAt ||
    audits.length + (minimizedAt === null ? 1 : 2) > auditLimit
  ) {
    block("baseline");
  }

  const removalRequestId = await db.insert("dataRemovalRequests", {
    scope: "profile",
    profileId,
    requestedByUserId: requester,
    status: "requested",
    requestedAt: decidedAt,
  });
  await db.insert("profileDeletionJobs", { ...initialJob, removalRequestId });
  await db.insert("auditLogs", {
    actorUserId: requester,
    action: quarantineAction,
    targetType: "profile",
    targetId: profileId,
    createdAt: decidedAt,
  });
  if (minimizedAt === null) {
    await db.patch(profileId, { status: "archived", updatedAt: decidedAt });
  } else {
    await restoreMinimization(db, profile, familyId, requester, decidedAt, minimizedAt);
  }
  return true;
}
