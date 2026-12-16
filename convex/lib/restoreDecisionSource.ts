import {
  accountDeletionRequestPayloadSchema,
  FAMILY_SCHEMA_VERSION,
  FAMILY_TENANT_MIGRATION_VERSION,
  profileDeletionRequestPayloadSchema,
} from "@storytime/validators";
import { chapterDeletionCommandSchema } from "../../packages/validators/src/chapterDeletion";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { RestoreTombstoneLedger } from "./restoreTombstones";

type Database = QueryCtx["db"];
type Binding = Pick<RestoreTombstoneLedger, "environment" | "originDeployment" | "snapshotId">;
type Decision = RestoreTombstoneLedger["decisions"][number];
type AccountDecision = Omit<Extract<Decision, { scope: "account" }>, "sequence">;
type ChapterDecision = Omit<Extract<Decision, { scope: "chapter" }>, "sequence">;
type ProfileDecision = Omit<Extract<Decision, { scope: "profile" }>, "sequence">;
type SourceDecision = AccountDecision | ChapterDecision | ProfileDecision;
const decisionLimit = 32;
const lookahead = decisionLimit + 1;
const quarantineAuditLimit = 32;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;

function validId(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value);
}

function block(reason: "binding" | "overflow" | "evidence"): never {
  throw new Error(`restore_decision_source_${reason}`);
}

function validTime(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

async function readAccountDecision(
  db: Database,
  job: Doc<"accountDeletionJobs">,
): Promise<AccountDecision> {
  const { userId, removalRequestId, requestId, quarantinedAt: decidedAt } = job;
  const [user, jobs, removals, audits] = await Promise.all([
    db.get(userId),
    db
      .query("accountDeletionJobs")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(2),
    db
      .query("dataRemovalRequests")
      .withIndex("by_requester_scope", (q) =>
        q.eq("requestedByUserId", userId).eq("scope", "account"),
      )
      .take(2),
    db
      .query("auditLogs")
      .withIndex("by_target", (q) =>
        q.eq("targetType", "account_deletion_job").eq("targetId", job._id),
      )
      .take(2),
  ]);
  const [removal] = removals;
  const [audit] = audits;
  if (
    job.schemaVersion !== 1 ||
    !validTime(decidedAt) ||
    ![userId, requestId].every(validId) ||
    !accountDeletionRequestPayloadSchema.safeParse({ requestId }).success ||
    !validId(user?.authSubject) ||
    user.authProvider !== "clerk" ||
    user.role !== "adult" ||
    (user.status !== "disabled" && user.status !== "deleted") ||
    user.updatedAt < decidedAt ||
    jobs.length !== 1 ||
    jobs[0]._id !== job._id ||
    removals.length !== 1 ||
    removal._id !== removalRequestId ||
    removal.status !== "requested" ||
    removal.requestedAt !== decidedAt ||
    removal.completedAt !== undefined ||
    removal.profileId !== undefined ||
    removal.sessionId !== undefined ||
    removal.recordingId !== undefined ||
    audits.length !== 1 ||
    audit.actorUserId !== userId ||
    audit.action !== "account_deletion_quarantined" ||
    audit.createdAt !== decidedAt
  )
    block("evidence");

  const accounts = await db
    .query("users")
    .withIndex("by_auth_subject", (q) => q.eq("authSubject", user.authSubject))
    .take(2);
  if (accounts.length !== 1 || accounts[0]._id !== userId) block("evidence");
  return { scope: "account", userId, authSubject: user.authSubject, requestId, decidedAt };
}

async function readChapterDecision(
  db: Database,
  request: Doc<"chapterDeletionRequests">,
): Promise<ChapterDecision> {
  const { chapterId, familyId, profileId, callId, requestedByUserId, requestId, createdAt } =
    request;
  const [chapter, requester, calls, requests, commands, audits] = await Promise.all([
    db.get(chapterId),
    db.get(requestedByUserId),
    db
      .query("callSessions")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
      .take(2),
    db
      .query("chapterDeletionRequests")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
      .take(2),
    db
      .query("chapterDeletionRequests")
      .withIndex("by_requester_request", (q) =>
        q.eq("requestedByUserId", requestedByUserId).eq("requestId", requestId),
      )
      .take(2),
    db
      .query("auditLogs")
      .withIndex("by_target", (q) => q.eq("targetType", "chapter").eq("targetId", chapterId))
      .take(quarantineAuditLimit + 1),
  ]);
  const completed = request.status === "completed";
  const [call] = calls;
  const quarantines = audits.filter((audit) => audit.action === "chapter.deletion.quarantined");
  if (
    request.schemaVersion !== 1 ||
    !validTime(createdAt) ||
    ![chapterId, familyId, profileId, callId, requestedByUserId, requestId].every(validId) ||
    !chapterDeletionCommandSchema.safeParse({ chapterId, requestId }).success ||
    chapter?.schemaVersion !== 1 ||
    chapter.familyId !== familyId ||
    chapter.profileId !== profileId ||
    chapter.status !== (completed ? "DELETED" : "DELETING") ||
    requester?.role !== "adult" ||
    requester.authProvider !== "clerk" ||
    requests.length !== 1 ||
    requests[0]._id !== request._id ||
    commands.length !== 1 ||
    commands[0]._id !== request._id ||
    audits.length > quarantineAuditLimit ||
    quarantines.length !== 1 ||
    quarantines[0].actorUserId !== requestedByUserId ||
    quarantines[0].createdAt !== createdAt
  )
    block("evidence");

  // A completed purge removes the call. Its opaque ID survives in the committed request.
  if (completed) {
    if (calls.length !== 0 || (await db.get(callId))) block("evidence");
  } else if (
    calls.length !== 1 ||
    call._id !== callId ||
    call.schemaVersion !== 1 ||
    call.environment !== request.environment ||
    call.familyId !== familyId ||
    call.profileId !== profileId
  ) {
    block("evidence");
  }

  return {
    scope: "chapter",
    chapterId,
    familyId,
    profileId,
    callId,
    requestedByUserId,
    requestId,
    decidedAt: createdAt,
  };
}

async function readProfileDecision(
  db: Database,
  job: Doc<"profileDeletionJobs">,
): Promise<ProfileDecision> {
  const {
    familyId,
    profileId,
    deviceId,
    requestedByUserId,
    requestId,
    createdAt: decidedAt,
    chaptersVerifiedAt,
    invitationsVerifiedAt,
    profileMinimizedAt,
  } = job;
  const [profile, family, requester, device, jobs, commands, removals, audits] = await Promise.all([
    db.get(profileId),
    db.get(familyId),
    db.get(requestedByUserId),
    db.get(deviceId),
    db
      .query("profileDeletionJobs")
      .withIndex("by_profile", (q) => q.eq("profileId", profileId))
      .take(2),
    db
      .query("profileDeletionJobs")
      .withIndex("by_requester_request", (q) =>
        q.eq("requestedByUserId", requestedByUserId).eq("requestId", requestId),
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
      .take(quarantineAuditLimit + 1),
  ]);
  const [removal] = removals;
  const quarantines = audits.filter(({ action }) => action === "profile.deletion.quarantined");
  const minimizations = audits.filter(({ action }) => action === "profile.deletion.minimized");
  if (
    job.schemaVersion !== 1 ||
    !validTime(decidedAt) ||
    !validTime(job.updatedAt) ||
    job.updatedAt < decidedAt ||
    ![familyId, profileId, deviceId, requestedByUserId, requestId].every(validId) ||
    !profileDeletionRequestPayloadSchema.safeParse({ profileId, requestId }).success ||
    profile?.status !== "archived" ||
    profile.familyId !== familyId ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION ||
    profile.updatedAt !== decidedAt ||
    !validTime(profile.createdAt) ||
    profile.createdAt > decidedAt ||
    !validId(profile.ownerUserId) ||
    family?.schemaVersion !== FAMILY_SCHEMA_VERSION ||
    family.ownerUserId !== profile.ownerUserId ||
    requester?.role !== "adult" ||
    requester.authProvider !== "clerk" ||
    device?.schemaVersion !== 1 ||
    device.adultUserId !== requestedByUserId ||
    device.environment !== job.environment ||
    !validTime(device.createdAt) ||
    device.createdAt > decidedAt ||
    jobs.length !== 1 ||
    jobs[0]._id !== job._id ||
    commands.length !== 1 ||
    commands[0]._id !== job._id ||
    removals.length !== 1 ||
    removal._id !== job.removalRequestId ||
    removal.status !== "requested" ||
    removal.requestedByUserId !== requestedByUserId ||
    removal.requestedAt !== decidedAt ||
    removal.sessionId !== undefined ||
    removal.recordingId !== undefined ||
    removal.completedAt !== undefined ||
    audits.length > quarantineAuditLimit ||
    quarantines.length !== 1 ||
    quarantines[0].actorUserId !== requestedByUserId ||
    quarantines[0].createdAt !== decidedAt
  ) {
    block("evidence");
  }

  if (
    (chaptersVerifiedAt !== undefined &&
      (!validTime(chaptersVerifiedAt) ||
        chaptersVerifiedAt < decidedAt ||
        chaptersVerifiedAt > job.updatedAt ||
        job.cursor !== undefined ||
        job.passHasUnreconciledChapters !== undefined ||
        job.unresolvedPasses !== undefined)) ||
    (invitationsVerifiedAt !== undefined &&
      (chaptersVerifiedAt === undefined ||
        !validTime(invitationsVerifiedAt) ||
        invitationsVerifiedAt < chaptersVerifiedAt ||
        invitationsVerifiedAt > job.updatedAt))
  ) {
    block("evidence");
  }

  if (profileMinimizedAt === undefined) {
    if (profile.ageBand === null || minimizations.length !== 0) block("evidence");
  } else {
    if (
      !validTime(profileMinimizedAt) ||
      invitationsVerifiedAt === undefined ||
      profileMinimizedAt < invitationsVerifiedAt ||
      profileMinimizedAt !== job.updatedAt ||
      job.status !== "further_inventory_pending" ||
      job.leaseExpiresAt !== undefined ||
      job.heartbeatAt !== undefined ||
      profile.displayName !== "" ||
      profile.ageBand !== null ||
      profile.replayAllowedForProfile ||
      "avatarKey" in profile ||
      minimizations.length !== 1 ||
      minimizations[0].actorUserId !== requestedByUserId ||
      minimizations[0].createdAt !== profileMinimizedAt
    ) {
      block("evidence");
    }
    const pendingInvitation = await db
      .query("invitations")
      .withIndex("by_profile_status", (q) => q.eq("profileId", profileId).eq("status", "pending"))
      .first();
    if (pendingInvitation) block("evidence");
  }

  return {
    scope: "profile",
    decidedAt,
    requestId,
    profileId,
    familyId,
    ownerUserId: profile.ownerUserId,
    requestedByUserId,
    deviceId,
    profileCreatedAt: profile.createdAt,
    minimizedAt: profileMinimizedAt ?? null,
  };
}

function decisionTarget(decision: SourceDecision) {
  switch (decision.scope) {
    case "account":
      return `account:${decision.userId}`;
    case "chapter":
      return `chapter:${decision.chapterId}`;
    case "profile":
      return `profile:${decision.profileId}`;
  }
}

/** Read in one source query transaction. The operator supplies trusted deployment and snapshot metadata. */
export async function readRestoreDecisionSource(
  { db }: Pick<QueryCtx, "db">,
  { environment, originDeployment, snapshotId }: Binding,
): Promise<RestoreTombstoneLedger> {
  if (
    (environment !== "test" && environment !== "development") ||
    process.env.APP_ENV !== environment ||
    !validId(originDeployment) ||
    !validId(snapshotId)
  )
    block("binding");

  const [accounts, chapters, profiles] = await Promise.all([
    db
      .query("accountDeletionJobs")
      .withIndex("by_environment_quarantined", (q) => q.eq("environment", environment))
      .take(lookahead),
    db
      .query("chapterDeletionRequests")
      .withIndex("by_environment_created", (q) => q.eq("environment", environment))
      .take(lookahead),
    db
      .query("profileDeletionJobs")
      .withIndex("by_environment_status_minimization_due", (q) => q.eq("environment", environment))
      .take(lookahead),
  ]);
  const through = accounts.length + chapters.length + profiles.length;
  if (through > decisionLimit) block("overflow");

  const decisions = await Promise.all([
    ...accounts.map((job) => readAccountDecision(db, job)),
    ...chapters.map((request) => readChapterDecision(db, request)),
    ...profiles.map((job) => readProfileDecision(db, job)),
  ]);
  // A timestamp tie is ordered by scope and opaque target ID, independent of index order.
  decisions.sort((left, right) => {
    if (left.decidedAt !== right.decidedAt) return left.decidedAt - right.decidedAt;
    const leftTarget = decisionTarget(left);
    const rightTarget = decisionTarget(right);
    if (leftTarget === rightTarget) return 0;
    return leftTarget < rightTarget ? -1 : 1;
  });

  return {
    schemaVersion: 1,
    environment,
    originDeployment,
    snapshotId,
    through,
    decisions: decisions.map((decision, index) => ({ ...decision, sequence: index + 1 })),
  };
}
