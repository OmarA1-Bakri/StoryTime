import {
  accountDeletionRequestPayloadSchema,
  profileDeletionRequestPayloadSchema,
} from "@storytime/validators";
import { z } from "zod";
import { chapterDeletionCommandSchema } from "../../packages/validators/src/chapterDeletion";
import type { MutationCtx } from "../_generated/server";
import { reapplyProfileTombstone } from "./restoreProfileTombstone";

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const watermark = z.number().int().safe().nonnegative();
const binding = {
  environment: z.enum(["development", "test"]),
  originDeployment: identifier,
  snapshotId: identifier,
};
const restoreGateSchema = z
  .object({
    ...binding,
    isolatedDeployment: identifier,
    snapshotWatermark: watermark,
    requiredWatermark: watermark,
  })
  .strict();

const decisionFields = {
  sequence: watermark.positive(),
  decidedAt: watermark.positive(),
  requestId: identifier,
};
const restoreLedgerSchema = z
  .object({
    ...binding,
    schemaVersion: z.literal(1),
    through: watermark,
    decisions: z
      .array(
        z.discriminatedUnion("scope", [
          z
            .object({
              ...decisionFields,
              scope: z.literal("account"),
              userId: identifier,
              authSubject: identifier,
            })
            .strict(),
          z
            .object({
              ...decisionFields,
              scope: z.literal("chapter"),
              chapterId: identifier,
              familyId: identifier,
              profileId: identifier,
              callId: identifier,
              requestedByUserId: identifier,
            })
            .strict(),
          z
            .object({
              ...decisionFields,
              ...profileDeletionRequestPayloadSchema.shape,
              scope: z.literal("profile"),
              familyId: identifier,
              ownerUserId: identifier,
              requestedByUserId: identifier,
              deviceId: identifier,
              profileCreatedAt: watermark.positive(),
              minimizedAt: watermark.positive().nullable(),
            })
            .strict(),
        ]),
      )
      .max(32),
  })
  .strict()
  .refine(({ decisions }) =>
    decisions.every(
      (decision) =>
        decision.scope !== "profile" ||
        (decision.profileCreatedAt <= decision.decidedAt &&
          (decision.minimizedAt === null || decision.decidedAt <= decision.minimizedAt)),
    ),
  );

export type RestoreTombstoneGate = z.infer<typeof restoreGateSchema>;
export type RestoreTombstoneLedger = z.infer<typeof restoreLedgerSchema>;
type Decision = RestoreTombstoneLedger["decisions"][number];
export type RestoreProfileDecision = Extract<Decision, { scope: "profile" }>;
type Environment = RestoreTombstoneGate["environment"];
type Database = MutationCtx["db"];

function block(
  reason: "manifest" | "binding" | "coverage" | "ambiguous" | "scope" | "baseline",
): never {
  throw new Error(`restore_tombstones_${reason}`);
}

async function reapplyAccount(
  db: Database,
  { userId, authSubject, decidedAt, requestId }: Extract<Decision, { scope: "account" }>,
  environment: Environment,
) {
  const id = db.normalizeId("users", userId);
  if (!id || !accountDeletionRequestPayloadSchema.safeParse({ requestId }).success) block("scope");
  const [[user, duplicate], jobs, removals] = await Promise.all([
    db
      .query("users")
      .withIndex("by_auth_subject", (q) => q.eq("authSubject", authSubject))
      .take(2),
    db
      .query("accountDeletionJobs")
      .withIndex("by_user", (q) => q.eq("userId", id))
      .take(2),
    db
      .query("dataRemovalRequests")
      .withIndex("by_requester_scope", (q) => q.eq("requestedByUserId", id).eq("scope", "account"))
      .take(2),
  ]);
  if (duplicate || jobs.length > 1 || removals.length > 1) block("ambiguous");
  if (user?._id !== id || user.authProvider !== "clerk" || user.role !== "adult") block("scope");
  const [job] = jobs;
  const [removal] = removals;
  if (job || removal) {
    if (
      user.status !== "disabled" ||
      !job ||
      !removal ||
      job.removalRequestId !== removal._id ||
      job.requestId !== requestId ||
      job.environment !== environment ||
      job.schemaVersion !== 1 ||
      job.version !== 1 ||
      job.status !== "pending" ||
      job.attempt !== 0 ||
      job.notBefore !== decidedAt ||
      job.quarantinedAt !== decidedAt ||
      user.updatedAt < decidedAt ||
      job.heartbeatAt !== undefined ||
      job.failureCode !== undefined ||
      job.preferencesRemoval !== undefined ||
      job.deviceCleanupProgress !== undefined ||
      job.devicesRemoval !== undefined ||
      job.inventoryCleanupProgress !== undefined ||
      job.playbackRemoval !== undefined ||
      job.exportsRemoval !== undefined ||
      job.notificationsRemoval !== undefined ||
      job.safetyAlertsRemoval !== undefined ||
      job.deviceRegistrationsRemoval !== undefined ||
      job.pendingInvitationsRemoval !== undefined ||
      removal.status !== "requested" ||
      removal.requestedAt !== decidedAt ||
      removal.completedAt !== undefined ||
      removal.lastError !== undefined ||
      removal.profileId !== undefined ||
      removal.sessionId !== undefined ||
      removal.recordingId !== undefined
    )
      block("baseline");
    const [audits, recoveryAudit] = await Promise.all([
      db
        .query("auditLogs")
        .withIndex("by_target", (q) =>
          q.eq("targetType", "account_deletion_job").eq("targetId", job._id),
        )
        .take(2),
      db
        .query("auditLogs")
        .withIndex("by_target", (q) =>
          q.eq("targetType", "account_deletion_recovery").eq("targetId", job._id),
        )
        .first(),
    ]);
    if (
      recoveryAudit ||
      audits.length !== 1 ||
      audits[0].actorUserId !== id ||
      audits[0].action !== "account_deletion_quarantined" ||
      audits[0].createdAt !== decidedAt
    )
      block("baseline");
    return false;
  }
  if (user.status !== "active" || user.identityStatus === "deleted") block("baseline");
  await db.patch(id, { status: "disabled", updatedAt: Math.max(user.updatedAt, decidedAt) });
  const removalRequestId = await db.insert("dataRemovalRequests", {
    scope: "account",
    requestedByUserId: id,
    status: "requested",
    requestedAt: decidedAt,
  });
  const jobId = await db.insert("accountDeletionJobs", {
    schemaVersion: 1,
    version: 1,
    environment,
    userId: id,
    removalRequestId,
    requestId,
    status: "pending",
    attempt: 0,
    notBefore: decidedAt,
    quarantinedAt: decidedAt,
  });
  await db.insert("auditLogs", {
    actorUserId: id,
    action: "account_deletion_quarantined",
    targetType: "account_deletion_job",
    targetId: jobId,
    createdAt: decidedAt,
  });
  return true;
}

async function reapplyChapter(
  db: Database,
  decision: Extract<Decision, { scope: "chapter" }>,
  environment: Environment,
) {
  const { chapterId, callId, familyId, profileId, requestedByUserId, requestId, decidedAt } =
    decision;
  const id = db.normalizeId("chapters", chapterId);
  const requester = db.normalizeId("users", requestedByUserId);
  if (
    !id ||
    !requester ||
    !chapterDeletionCommandSchema.safeParse({ chapterId, requestId }).success
  ) {
    block("scope");
  }
  const [chapter, actor, calls, requests, requesterRequests] = await Promise.all([
    db.get(id),
    db.get(requester),
    db
      .query("callSessions")
      .withIndex("by_chapter", (q) => q.eq("chapterId", id))
      .take(2),
    db
      .query("chapterDeletionRequests")
      .withIndex("by_chapter", (q) => q.eq("chapterId", id))
      .take(2),
    db
      .query("chapterDeletionRequests")
      .withIndex("by_requester_request", (q) =>
        q.eq("requestedByUserId", requester).eq("requestId", requestId),
      )
      .take(2),
  ]);
  if (calls.length > 1 || requests.length > 1 || requesterRequests.length > 1) block("ambiguous");
  const [call] = calls;
  if (
    chapter?.schemaVersion !== 1 ||
    chapter.familyId !== familyId ||
    chapter.profileId !== profileId ||
    actor?.authProvider !== "clerk" ||
    actor.role !== "adult" ||
    call?._id !== callId ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId
  )
    block("scope");
  const [family, profile] = await Promise.all([
    db.get(chapter.familyId),
    db.get(chapter.profileId),
  ]);
  if (!family || profile?.familyId !== family._id) block("scope");

  if (
    call.open !== false ||
    (call.status !== "ENDED" && call.status !== "CANCELLED" && call.status !== "FAILED")
  ) {
    block("baseline");
  }
  if (
    !Number.isSafeInteger(chapter.version) ||
    chapter.version < 1 ||
    chapter.version > Number.MAX_SAFE_INTEGER - 2
  ) {
    block("baseline");
  }

  const [prior] = requests;
  if (prior?._id !== requesterRequests[0]?._id) block("ambiguous");
  if (prior) {
    if (
      chapter.status !== "DELETING" ||
      chapter.updatedAt < decidedAt ||
      prior.schemaVersion !== 1 ||
      prior.environment !== environment ||
      prior.callId !== call._id ||
      prior.familyId !== chapter.familyId ||
      prior.profileId !== chapter.profileId ||
      prior.status !== "quarantined" ||
      prior.version !== 1 ||
      prior.createdAt !== decidedAt ||
      prior.updatedAt !== decidedAt
    )
      block("baseline");
    const [progress, target] = await Promise.all([
      db
        .query("chapterPurgeProgress")
        .withIndex("by_deletion", (q) => q.eq("deletionId", prior._id))
        .first(),
      db
        .query("chapterPurgeTargets")
        .withIndex("by_identity", (q) => q.eq("deletionId", prior._id))
        .first(),
    ]);
    if (progress || target) block("baseline");
    return false;
  }
  if (
    chapter.status === "DRAFT" ||
    chapter.status === "DELETING" ||
    chapter.status === "DELETED" ||
    chapter.version > Number.MAX_SAFE_INTEGER - 3
  )
    block("baseline");
  await db.patch(id, {
    status: "DELETING",
    version: chapter.version + 1,
    updatedAt: Math.max(chapter.updatedAt, decidedAt),
  });
  await db.insert("chapterDeletionRequests", {
    schemaVersion: 1,
    chapterId: id,
    callId: call._id,
    familyId: chapter.familyId,
    profileId: chapter.profileId,
    environment,
    requestedByUserId: requester,
    requestId,
    status: "quarantined",
    version: 1,
    createdAt: decidedAt,
    updatedAt: decidedAt,
  });
  await db.insert("auditLogs", {
    actorUserId: requester,
    action: "chapter.deletion.quarantined",
    targetType: "chapter",
    targetId: id,
    createdAt: decidedAt,
  });
  return true;
}

/**
 * Run in one transaction in the isolated candidate. The operator must authenticate the
 * independent ledger and current watermark and keep all client and worker access disconnected.
 */
export async function reapplyRestoreTombstones(
  { db }: Pick<MutationCtx, "db">,
  expected: RestoreTombstoneGate,
  source: unknown,
) {
  const gate = restoreGateSchema.safeParse(expected);
  const ledger = restoreLedgerSchema.safeParse(source);
  if (!gate.success || !ledger.success) block("manifest");
  const {
    environment,
    originDeployment,
    isolatedDeployment,
    snapshotId,
    snapshotWatermark,
    requiredWatermark,
  } = gate.data;
  const { through, decisions } = ledger.data;
  if (
    process.env.APP_ENV !== environment ||
    environment !== ledger.data.environment ||
    originDeployment !== ledger.data.originDeployment ||
    isolatedDeployment === originDeployment ||
    snapshotId !== ledger.data.snapshotId
  )
    block("binding");
  // The capsule covers the full ledger, including decisions visible at snapshot time.
  if (
    snapshotWatermark > requiredWatermark ||
    through !== requiredWatermark ||
    through !== decisions.length
  ) {
    block("coverage");
  }
  const targets = new Set<string>();
  for (const [index, decision] of decisions.entries()) {
    if (decision.sequence !== index + 1) block("coverage");
    const id =
      decision.scope === "account"
        ? decision.userId
        : decision.scope === "chapter"
          ? decision.chapterId
          : decision.profileId;
    const target = `${decision.scope}:${id}`;
    if (targets.has(target)) block("ambiguous");
    targets.add(target);
  }

  let applied = 0;
  for (const decision of decisions) {
    switch (decision.scope) {
      case "account":
        if (await reapplyAccount(db, decision, environment)) applied++;
        break;
      case "chapter":
        if (await reapplyChapter(db, decision, environment)) applied++;
        break;
      case "profile":
        if (await reapplyProfileTombstone(db, decision, environment)) applied++;
        break;
    }
  }
  return { through, applied, activation: "blocked", reconciliation: "required" } as const;
}
