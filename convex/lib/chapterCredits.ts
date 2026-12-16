import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  activeGrantRows,
  betaEnvironmentMatches,
  grantMatches,
  hasFamilyBetaGrants,
  hasOwnerBetaGrants,
  validGrantBalance,
} from "./betaGrants";
import { readStoppedChapterTeardown } from "./chapterShutdown";
import { matchesProfileDeletion } from "./profileDeletionBinding";

/**
 * Server-only chapter credit ledger.
 *
 * The canonical entitlement credit lifecycle (`docs/state-machines.md` §12) is a ledger, not a
 * mutable decrement alone:
 *
 * - `RESERVE` when a chapter crosses the recording/start threshold;
 * - `CONSUME` when a valid retained chapter reaches `STOPPED`;
 * - `RELEASE` when the chapter is cancelled before meaningful retained work;
 * - `REFUND` only through an explicit idempotent policy operation.
 *
 * Each hold and settlement identifies its funding pool. The available balance subtracts open holds
 * from the remaining allowance, atomically with the chapter transition. Reconciliation compares
 * pool counters with the append-only ledger.
 */

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Recording = Doc<"chapterRecordings">;
type LedgerEntry = Doc<"chapterCreditLedger">;
type Account = Doc<"chapterCreditAccounts">;
type ProfileDeletionJob = Doc<"profileDeletionJobs">;
type ReadContext = QueryCtx | MutationCtx;

export const chapterCreditRefundReason = v.union(
  v.literal("provider_failure"),
  v.literal("policy_exception"),
  v.literal("dispute"),
  v.literal("operator_correction"),
);
export type ChapterCreditRefundReason = Infer<typeof chapterCreditRefundReason>;

const environment = v.union(v.literal("development"), v.literal("test"));
const ledgerKind = v.union(
  v.literal("RESERVE"),
  v.literal("CONSUME"),
  v.literal("RELEASE"),
  v.literal("REFUND"),
);
const creditEvidence = v.union(
  v.object({
    kind: v.literal("reserve"),
    callVersion: v.number(),
    callAuthorityRevision: v.number(),
    chapterVersion: v.number(),
    grantedRemaining: v.number(),
    openHolds: v.number(),
  }),
  v.object({
    kind: v.literal("consume"),
    callVersion: v.number(),
    chapterVersion: v.number(),
    recordingVersion: v.number(),
    retainedSegments: v.number(),
    evidenceTruncated: v.boolean(),
    grantedRemainingBefore: v.number(),
  }),
  v.object({
    kind: v.literal("release"),
    callVersion: v.number(),
    chapterVersion: v.number(),
    recordingVersion: v.union(v.number(), v.null()),
    retainedSegments: v.number(),
    meaningfulRetainedWork: v.literal(false),
  }),
  v.object({
    kind: v.literal("refund"),
    consumptionCreatedAt: v.number(),
    grantedRemainingBefore: v.number(),
  }),
);

export const chapterCreditTables = {
  /**
   * Owner-wide derived counters. `reserved` is the number of open `RESERVE` entries; `consumed` is
   * net of refunds; `released` and `refunded` are historical totals. Reconciliation compares every
   * field with the ledger and fails closed on drift.
   */
  chapterCreditAccounts: defineTable({
    schemaVersion: v.literal(1),
    ownerUserId: v.id("users"),
    reserved: v.number(),
    consumed: v.number(),
    released: v.number(),
    refunded: v.number(),
    lastLedgerId: v.optional(v.id("chapterCreditLedger")),
    version: v.number(),
    updatedAt: v.number(),
  }).index("by_owner", ["ownerUserId"]),

  /**
   * Append-only movement evidence. One `RESERVE` per chapter; at most one of `CONSUME` or
   * `RELEASE`; at most one `REFUND` per `CONSUME`. Operation keys make duplicate commands
   * detectable without a table scan. No child name, transcript, room, participant or media value is
   * stored here.
   */
  chapterCreditLedger: defineTable({
    schemaVersion: v.literal(1),
    environment,
    ownerUserId: v.id("users"),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    chapterId: v.id("chapters"),
    callId: v.id("callSessions"),
    kind: ledgerKind,
    quantity: v.literal(1),
    operationKey: v.string(),
    grantId: v.optional(v.id("betaGrants")),
    legacyPlanId: v.optional(v.id("entitlements")),
    reservationId: v.optional(v.id("chapterCreditLedger")),
    consumptionId: v.optional(v.id("chapterCreditLedger")),
    policyOperationId: v.optional(v.string()),
    evidence: creditEvidence,
    createdAt: v.number(),
  })
    .index("by_chapter", ["chapterId"])
    .index("by_operation_key", ["operationKey"])
    .index("by_owner_created", ["ownerUserId", "createdAt"])
    .index("by_owner_grant", ["ownerUserId", "grantId", "createdAt"]),

  /**
   * Explicit refund policy operations. The operation ID is the idempotency key and the durable
   * authorization reference supplied by the server-only operator/internal caller; a reused ID with
   * a different scope is refused rather than replayed.
   */
  chapterCreditPolicyOperations: defineTable({
    schemaVersion: v.literal(1),
    environment,
    policyOperationId: v.string(),
    ownerUserId: v.id("users"),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    chapterId: v.id("chapters"),
    callId: v.id("callSessions"),
    reason: chapterCreditRefundReason,
    ledgerId: v.id("chapterCreditLedger"),
    createdAt: v.number(),
  })
    .index("by_policy_operation", ["policyOperationId"])
    .index("by_chapter", ["chapterId"]),
};

const maxChapterEntries = 4;
const maxReconcileEntries = 2_000;
const maxRetainedSegments = 32;
const policyOperationPattern = /^[A-Za-z0-9][A-Za-z0-9:_.-]{7,127}$/;

/** Chapter states in which an existing reservation still authorizes the recorded call. */
const recordedChapterStatuses: readonly Chapter["status"][] = [
  "DRAFT",
  "RECORDING_STARTING",
  "SETUP_IN_PROGRESS",
  "SEED_LOCKED",
  "STORY_ACTIVE",
  "CHECKPOINT",
  "ENDING",
  "PAUSING",
  "FINALIZING",
  "RECOVERING",
];

const terminalCallStatuses: readonly Call["status"][] = [
  "ENDED",
  "DECLINED",
  "MISSED",
  "CANCELLED",
  "EXPIRED",
  "FAILED",
];

function validTimestamp(timestamp: number) {
  return Number.isSafeInteger(timestamp) && timestamp > 0;
}

/** The existing consent/entitlement providers are only usable in the synthetic sandbox. */
function sandboxMatches(call: Pick<Call, "environment">) {
  return betaEnvironmentMatches(call.environment);
}

function callSnapshotMatches(provided: Call, stored: Call) {
  return (
    provided._id === stored._id &&
    provided.familyId === stored.familyId &&
    provided.profileId === stored.profileId &&
    provided.chapterId === stored.chapterId &&
    provided.environment === stored.environment &&
    provided.status === stored.status &&
    provided.open === stored.open &&
    provided.version === stored.version &&
    provided.authorityRevision === stored.authorityRevision
  );
}

function chapterLinked(call: Call, chapter: Chapter | null): chapter is Chapter {
  return (
    chapter !== null &&
    chapter._id === call.chapterId &&
    chapter.familyId === call.familyId &&
    chapter.profileId === call.profileId
  );
}

async function isOnlyOpenCall(ctx: ReadContext, call: Call) {
  const rows = await ctx.db
    .query("callSessions")
    .withIndex("by_family_profile_open", (q) =>
      q.eq("familyId", call.familyId).eq("profileId", call.profileId).eq("open", true),
    )
    .take(2);
  return rows.length === 1 && rows[0]._id === call._id;
}

async function hasPendingDeletion(ctx: ReadContext, profileId: Id<"profiles">) {
  for (const status of ["requested", "processing"] as const) {
    const row = await ctx.db
      .query("dataRemovalRequests")
      .withIndex("by_profile_scope_status", (q) =>
        q.eq("profileId", profileId).eq("scope", "profile").eq("status", status),
      )
      .first();
    if (row) return true;
  }
  return false;
}

export function hasChapterDeletion(ctx: ReadContext, call: Call, ownerUserId: Id<"users">) {
  return hasCompetingDeletion(ctx, call, ownerUserId);
}

async function hasCompetingDeletion(
  ctx: ReadContext,
  call: Call,
  ownerUserId: Id<"users">,
  profileJob?: ProfileDeletionJob,
) {
  const adults = new Set([ownerUserId, call.callerAdultId, call.recipientAdultId]);
  if (profileJob) adults.add(profileJob.requestedByUserId);
  const profileRequests = ctx.db
    .query("dataRemovalRequests")
    .withIndex("by_profile_scope_status", (q) =>
      q.eq("profileId", call.profileId).eq("scope", "profile"),
    );
  const [profileConflict, ...requests] = await Promise.all([
    profileJob
      ? profileRequests
          .take(2)
          .then(
            (rows) =>
              rows.length !== 1 ||
              rows[0]._id !== profileJob.removalRequestId ||
              rows[0].status !== "requested",
          )
      : profileRequests.first().then((row) => row !== null),
    ctx.db
      .query("chapterDeletionRequests")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .first(),
    ...Array.from(adults, (adult) =>
      ctx.db
        .query("dataRemovalRequests")
        .withIndex("by_requester_scope", (q) =>
          q.eq("requestedByUserId", adult).eq("scope", "account"),
        )
        .first(),
    ),
  ]);
  return profileConflict || requests.some((request) => request !== null);
}

async function readPlanRows(ctx: ReadContext, ownerUserId: Id<"users">) {
  return ctx.db
    .query("entitlements")
    .withIndex("by_user", (q) => q.eq("userId", ownerUserId))
    .take(2);
}

function activePlan(plan?: Doc<"entitlements">) {
  if (
    !plan?.active ||
    !Number.isSafeInteger(plan.remainingAdventureCredits) ||
    plan.remainingAdventureCredits < 0
  ) {
    return null;
  }
  return plan;
}

async function readAccountRows(ctx: ReadContext, ownerUserId: Id<"users">) {
  return await ctx.db
    .query("chapterCreditAccounts")
    .withIndex("by_owner", (q) => q.eq("ownerUserId", ownerUserId))
    .take(2);
}

export async function hasLegacyChapterCreditLedger(ctx: ReadContext, ownerUserId: Id<"users">) {
  return (
    (await ctx.db
      .query("chapterCreditLedger")
      .withIndex("by_owner_grant", (q) => q.eq("ownerUserId", ownerUserId).eq("grantId", undefined))
      .first()) !== null
  );
}

async function chapterEntries(ctx: ReadContext, chapterId: Id<"chapters">) {
  return await ctx.db
    .query("chapterCreditLedger")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
    .take(maxChapterEntries + 1);
}

function settled(entries: LedgerEntry[]) {
  return entries.some((entry) => entry.kind === "CONSUME" || entry.kind === "RELEASE");
}

function isSafeCounter(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

type LegacyPool = {
  kind: "legacy";
  account: Account | null;
  plan: Doc<"entitlements"> | null;
  planId?: Id<"entitlements">;
};
type ManagedPool = { kind: "beta"; grant: Doc<"betaGrants"> };
type CreditPool = LegacyPool | ManagedPool;
type FamilyScope = Pick<LedgerEntry, "familyId" | "ownerUserId" | "environment">;

async function legacyPool(ctx: ReadContext, ownerUserId: Id<"users">): Promise<LegacyPool | null> {
  const [plans, accounts] = await Promise.all([
    readPlanRows(ctx, ownerUserId),
    readAccountRows(ctx, ownerUserId),
  ]);
  if (plans.length > 1 || accounts.length > 1) return null;
  const account = accounts[0] ?? null;
  if (!account && (await hasLegacyChapterCreditLedger(ctx, ownerUserId))) return null;
  if (
    account &&
    ![account.reserved, account.consumed, account.released, account.refunded].every(isSafeCounter)
  )
    return null;
  return { kind: "legacy", account, plan: activePlan(plans[0]), planId: plans[0]?._id };
}

async function familyPool(
  ctx: ReadContext,
  scope: FamilyScope,
  now: number,
): Promise<CreditPool | null> {
  if (!betaEnvironmentMatches(scope.environment) || !validTimestamp(now)) return null;
  const family = await ctx.db.get(scope.familyId);
  if (family?.status !== "active" || family.ownerUserId !== scope.ownerUserId) return null;

  const managed = await activeGrantRows(ctx, scope);
  if (managed.length > 0) {
    const grant = managed[0];
    return managed.length === 1 &&
      grant.expiresAt > now &&
      validGrantBalance(grant) &&
      Number.isSafeInteger(grant.storageLimitBytes) &&
      grant.storageLimitBytes > 0
      ? { kind: "beta", grant }
      : null;
  }
  if ((await hasFamilyBetaGrants(ctx, scope)) || (await hasOwnerBetaGrants(ctx, scope.ownerUserId)))
    return null;

  const families = await ctx.db
    .query("families")
    .withIndex("by_owner_status", (q) =>
      q.eq("ownerUserId", scope.ownerUserId).eq("status", "active"),
    )
    .take(2);
  return families.length === 1 && families[0]._id === scope.familyId
    ? legacyPool(ctx, scope.ownerUserId)
    : null;
}

/** Server-side entitlement read for callers which already resolved family access. */
export async function resolveFamilyChapterEntitlement(
  ctx: ReadContext,
  scope: FamilyScope,
  now: number,
) {
  const pool = await familyPool(ctx, scope, now);
  if (pool?.kind === "beta") {
    const { grant } = pool;
    return {
      source: "beta" as const,
      grantId: grant._id,
      available: grant.remainingAdventureCredits - grant.reserved,
      expiresAt: grant.expiresAt,
      storageLimitBytes: grant.storageLimitBytes,
      canDownload: false,
      canRemaster: false,
      canCloudBackup: false,
    };
  }
  if (!pool?.plan) return null;
  const available = pool.plan.remainingAdventureCredits - (pool.account?.reserved ?? 0);
  return available >= 0
    ? {
        source: "legacy" as const,
        available,
        storageLimitBytes: pool.plan.storageLimitBytes,
        canDownload: false,
        canRemaster: false,
        canCloudBackup: false,
      }
    : null;
}

function funding(entry: LedgerEntry) {
  if (entry.grantId !== undefined) return { grantId: entry.grantId };
  return entry.legacyPlanId === undefined ? {} : { legacyPlanId: entry.legacyPlanId };
}

async function settlementPool(ctx: ReadContext, entry: LedgerEntry): Promise<CreditPool | null> {
  if (entry.grantId !== undefined) {
    if (entry.legacyPlanId !== undefined) return null;
    const grant = await ctx.db.get(entry.grantId);
    return grantMatches(grant, entry) && validGrantBalance(grant) ? { kind: "beta", grant } : null;
  }
  const pool = await legacyPool(ctx, entry.ownerUserId);
  return pool && (entry.legacyPlanId === undefined || entry.legacyPlanId === pool.planId)
    ? pool
    : null;
}

async function updateSettlement(
  ctx: MutationCtx,
  pool: CreditPool,
  account: Account | Doc<"betaGrants">,
  ledgerId: Id<"chapterCreditLedger">,
  kind: "CONSUME" | "RELEASE" | "REFUND",
  now: number,
) {
  const counters = {
    reserved: account.reserved - (kind === "REFUND" ? 0 : 1),
    consumed: account.consumed + (kind === "CONSUME" ? 1 : kind === "REFUND" ? -1 : 0),
    released: account.released + (kind === "RELEASE" ? 1 : 0),
    refunded: account.refunded + (kind === "REFUND" ? 1 : 0),
    updatedAt: now,
  };
  const change = kind === "CONSUME" ? -1 : kind === "REFUND" ? 1 : 0;
  if (pool.kind === "beta") {
    await ctx.db.patch(pool.grant._id, {
      ...counters,
      remainingAdventureCredits: pool.grant.remainingAdventureCredits + change,
    });
  } else {
    if (!pool.account) throw new Error("Missing legacy credit account");
    await ctx.db.patch(pool.account._id, {
      ...counters,
      lastLedgerId: ledgerId,
      version: pool.account.version + 1,
    });
    if (change !== 0 && pool.plan) {
      await ctx.db.patch(pool.plan._id, {
        remainingAdventureCredits: pool.plan.remainingAdventureCredits + change,
        updatedAt: now,
      });
    }
  }
}

function matchesCall(entry: LedgerEntry, call: Call) {
  return (
    entry.callId === call._id &&
    entry.chapterId === call.chapterId &&
    entry.familyId === call.familyId &&
    entry.profileId === call.profileId &&
    entry.environment === call.environment
  );
}

function sameFunding(first: LedgerEntry, second: LedgerEntry) {
  return (
    first.grantId === second.grantId &&
    first.legacyPlanId === second.legacyPlanId &&
    first.ownerUserId === second.ownerUserId &&
    first.familyId === second.familyId &&
    first.profileId === second.profileId &&
    first.environment === second.environment
  );
}

/** A cancelled start is releasable only when the whole bounded history proves no dispatch or work. */
export async function hasNoChapterWork(
  ctx: ReadContext,
  call: Call,
  chapter: Chapter,
  recording: Recording | null,
): Promise<boolean> {
  const [setup, event, baton, turn, job, scene, boundary, composition, segments] =
    await Promise.all([
      ctx.db
        .query("chapterSetupStates")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
        .first(),
      ctx.db
        .query("chapterSetupEvents")
        .withIndex("by_chapter_sequence", (q) => q.eq("chapterId", chapter._id))
        .first(),
      ctx.db
        .query("chapterBatons")
        .withIndex("by_call", (q) => q.eq("callId", call._id))
        .first(),
      ctx.db
        .query("chapterTurns")
        .withIndex("by_chapter_sequence", (q) => q.eq("chapterId", chapter._id))
        .first(),
      ctx.db
        .query("chapterTurnJobs")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
        .first(),
      ctx.db
        .query("chapterTurnScenes")
        .withIndex("by_chapter_version", (q) => q.eq("chapterId", chapter._id))
        .first(),
      ctx.db
        .query("chapterReplayBoundaries")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
        .first(),
      ctx.db
        .query("chapterCompositionOutbox")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
        .first(),
      recording
        ? ctx.db
            .query("chapterSegments")
            .withIndex("by_stream", (q) => q.eq("recordingId", recording._id))
            .take(maxRetainedSegments + 1)
        : [],
    ]);
  if (setup || event || baton || turn || job || scene || boundary || composition) return false;
  if (!recording) return call.status !== "ENDED";
  return (
    recording.phase === "stopped" &&
    segments.length <= maxRetainedSegments &&
    segments.every(
      (segment) =>
        segment.chapter.callId === call._id &&
        segment.chapter.chapterId === chapter._id &&
        segment.chapter.roomSid === recording.binding.roomSid &&
        segment.open === false &&
        segment.stopRequested === true &&
        segment.startDispatched === false &&
        segment.attempt === 0 &&
        segment.confirmedAt === undefined &&
        segment.observation === undefined &&
        segment.leaseUntil === undefined &&
        segment.dueAt === undefined &&
        segment.deadLetterAt === undefined,
    )
  );
}

function reserveStateAllows(call: Call, chapter: Chapter, existing: boolean) {
  const allowedCall =
    call.status === "HANDOFF_CONFIRMED" ||
    call.status === "ACTIVE" ||
    call.status === "RECONNECTING";
  if (!allowedCall) return false;
  if (existing) return recordedChapterStatuses.includes(chapter.status);
  // A new hold may only be created at the recording/start threshold. Both orderings of the same
  // mutation are accepted: reserve before the call/chapter patch, or recovery after it committed.
  return (
    (call.status === "HANDOFF_CONFIRMED" && chapter.status === "DRAFT") ||
    ((call.status === "ACTIVE" || call.status === "RECONNECTING") &&
      chapter.status === "RECORDING_STARTING")
  );
}

async function audit(
  ctx: MutationCtx,
  action: string,
  chapterId: Id<"chapters">,
  metadata: Record<string, unknown>,
  timestamp: number,
) {
  await ctx.db.insert("auditLogs", {
    action,
    targetType: "chapter_credit",
    targetId: chapterId,
    metadata,
    createdAt: timestamp,
  });
}

/**
 * Available credits for an owner, net of open holds. Returns `null` when the plan is absent,
 * inactive, malformed, or the derived account disagrees with the ledger (fail closed).
 */
export async function chapterCreditAvailable(
  ctx: ReadContext,
  ownerUserId: Id<"users">,
): Promise<number | null> {
  if (await hasOwnerBetaGrants(ctx, ownerUserId)) return null;
  const pool = await legacyPool(ctx, ownerUserId);
  if (!pool?.plan) return null;
  const available = pool.plan.remainingAdventureCredits - (pool.account?.reserved ?? 0);
  return available >= 0 ? available : null;
}

type CreditCall = Pick<Call, "_id" | "chapterId" | "environment">;

/** Once a chapter has a ledger, another grant cannot replace its original funding. */
export async function hasLiveChapterCredit(
  ctx: ReadContext,
  scope: FamilyScope & Pick<Call, "profileId">,
  now: number,
  call?: CreditCall,
) {
  if (call) {
    const entries = await chapterEntries(ctx, call.chapterId);
    if (entries.length > 0) {
      const [entry] = entries;
      return (
        entry.familyId === scope.familyId &&
        entry.profileId === scope.profileId &&
        entry.ownerUserId === scope.ownerUserId &&
        call.environment === scope.environment &&
        (await validLiveReservation(ctx, call, entries))
      );
    }
  }
  const entitlement = await resolveFamilyChapterEntitlement(ctx, scope, now);
  return (entitlement?.available ?? 0) >= 1;
}

/**
 * True when the exact current call still holds the open reservation for its chapter.
 *
 * Call continuation (reconnect, authority re-checks, post-consume reads) uses this to accept a call
 * whose granted remainder already reads zero because the last credit is held by this same call. It
 * reads the chapter ledger index and the derived account, so a settled, refunded, foreign or
 * drifted hold fails closed. This is not a grant and never creates a credit.
 */
export async function hasOpenChapterCreditReservation(ctx: ReadContext, call: CreditCall) {
  return validLiveReservation(ctx, call, await chapterEntries(ctx, call.chapterId));
}

async function validLiveReservation(
  ctx: ReadContext,
  call: CreditCall,
  entries: LedgerEntry[],
): Promise<boolean> {
  const [reservation] = entries;
  if (
    entries.length !== 1 ||
    reservation.kind !== "RESERVE" ||
    reservation.callId !== call._id ||
    reservation.chapterId !== call.chapterId ||
    reservation.environment !== call.environment
  ) {
    return false;
  }
  const pool = await settlementPool(ctx, reservation);
  // Inactive legacy plans can settle old holds but cannot authorize live media.
  if (pool?.kind === "legacy" && !pool.plan) return false;
  return (pool?.kind === "beta" ? pool.grant.reserved : (pool?.account?.reserved ?? 0)) >= 1;
}

/**
 * Atomically reserves exactly one credit for the chapter at the recording/start threshold.
 *
 * Must be called inside the same Convex mutation as the recording-start transition. A `true`
 * result means the hold exists and the current call is still the exact open call for its family and
 * profile; a duplicate retry of an open reservation returns `true` without a second hold. Every
 * denial (stale snapshot, wrong owner, inactive state, insufficient net balance, ambiguous call,
 * settled chapter, unsupported environment) returns `false` without writing.
 */
export async function reserveChapterCredit(
  ctx: MutationCtx,
  call: Call,
  now: number,
): Promise<boolean> {
  if (!validTimestamp(now) || !sandboxMatches(call)) return false;
  const stored = await ctx.db.get(call._id);
  if (!stored || !callSnapshotMatches(call, stored) || !stored.open) return false;
  if (!(await isOnlyOpenCall(ctx, stored))) return false;

  const chapter = await ctx.db.get(stored.chapterId);
  if (!chapterLinked(stored, chapter)) return false;

  const [family, profile] = await Promise.all([
    ctx.db.get(stored.familyId),
    ctx.db.get(stored.profileId),
  ]);
  if (!family || family.status !== "active" || !profile || profile.status !== "active")
    return false;
  if (profile.familyId !== stored.familyId || profile.ownerUserId !== family.ownerUserId) {
    return false;
  }
  if (await hasPendingDeletion(ctx, profile._id)) return false;

  const entries = await chapterEntries(ctx, chapter._id);
  if (entries.length > maxChapterEntries) return false;
  const reservation = entries.find((entry) => entry.kind === "RESERVE");
  if (reservation) {
    if (settled(entries) || entries.some((entry) => entry.kind === "REFUND")) return false;
    if (
      reservation.ownerUserId !== family.ownerUserId ||
      reservation.familyId !== stored.familyId ||
      reservation.profileId !== stored.profileId ||
      reservation.callId !== stored._id ||
      reservation.environment !== stored.environment
    ) {
      return false;
    }
    const pool = await settlementPool(ctx, reservation);
    const held =
      pool?.kind === "beta" ? pool.grant.reserved : pool?.plan ? pool.account?.reserved : 0;
    return (held ?? 0) >= 1 && reserveStateAllows(stored, chapter, true);
  }
  if (entries.length !== 0) return false;
  if (!reserveStateAllows(stored, chapter, false)) return false;

  const pool = await familyPool(ctx, { ...stored, ownerUserId: family.ownerUserId }, now);
  if (!pool) return false;
  const plan = pool.kind === "beta" ? pool.grant : pool.plan;
  const account = pool.kind === "beta" ? pool.grant : pool.account;
  const reserved = account?.reserved ?? 0;
  if (!plan || plan.remainingAdventureCredits - reserved < 1) return false;

  // Re-measure after every read: the final reserved credit must still leave this call authorized.
  const confirmation = await ctx.db.get(call._id);
  if (!confirmation || !callSnapshotMatches(call, confirmation) || !confirmation.open) return false;
  if (!(await isOnlyOpenCall(ctx, confirmation))) return false;
  const confirmedChapter = await ctx.db.get(confirmation.chapterId);
  if (!chapterLinked(confirmation, confirmedChapter)) return false;
  if (!reserveStateAllows(confirmation, confirmedChapter, false)) return false;

  const ledgerId = await ctx.db.insert("chapterCreditLedger", {
    schemaVersion: 1,
    environment: stored.environment,
    ownerUserId: family.ownerUserId,
    familyId: stored.familyId,
    profileId: stored.profileId,
    chapterId: chapter._id,
    callId: stored._id,
    kind: "RESERVE",
    quantity: 1,
    operationKey: `reserve:${chapter._id}`,
    ...(pool.kind === "beta" ? { grantId: pool.grant._id } : { legacyPlanId: pool.plan?._id }),
    evidence: {
      kind: "reserve",
      callVersion: stored.version,
      callAuthorityRevision: stored.authorityRevision,
      chapterVersion: chapter.version,
      grantedRemaining: plan.remainingAdventureCredits,
      openHolds: reserved + 1,
    },
    createdAt: now,
  });
  if (pool.kind === "beta") {
    await ctx.db.patch(pool.grant._id, { reserved: reserved + 1, updatedAt: now });
  } else if (pool.account) {
    await ctx.db.patch(pool.account._id, {
      reserved: reserved + 1,
      lastLedgerId: ledgerId,
      version: pool.account.version + 1,
      updatedAt: now,
    });
  } else {
    await ctx.db.insert("chapterCreditAccounts", {
      schemaVersion: 1,
      ownerUserId: family.ownerUserId,
      reserved: 1,
      consumed: 0,
      released: 0,
      refunded: 0,
      lastLedgerId: ledgerId,
      version: 1,
      updatedAt: now,
    });
  }
  await audit(
    ctx,
    "chapter.credit.reserved",
    chapter._id,
    { operationKey: `reserve:${chapter._id}` },
    now,
  );
  return true;
}

/**
 * Consumes the reservation when the persisted chapter is a valid retained `STOPPED` chapter with a
 * sealed ledger, verified inventory and exact composition outbox. Idempotent after consumption. A release,
 * missing reservation, live/finalizing chapter, pending deletion, inactive plan, or unpriced
 * entitlement returns `false`; nothing is decremented before every proof is read.
 */
export async function consumeChapterCredit(
  ctx: MutationCtx,
  call: Call,
  now: number,
): Promise<boolean> {
  if (!validTimestamp(now) || !sandboxMatches(call)) return false;
  const stored = await ctx.db.get(call._id);
  if (!stored || !callSnapshotMatches(call, stored)) return false;
  const chapter = await ctx.db.get(stored.chapterId);
  if (!chapterLinked(stored, chapter)) return false;

  const entries = await chapterEntries(ctx, chapter._id);
  if (entries.length > maxChapterEntries) return false;
  const existing = entries.find((entry) => entry.kind === "CONSUME");
  if (existing) {
    return matchesCall(existing, stored);
  }
  if (entries.some((entry) => entry.kind === "RELEASE")) return false;
  if (entries.some((entry) => entry.kind === "REFUND")) return false;
  if (chapter.status !== "STOPPED" || stored.status !== "ENDED" || stored.open) return false;

  const [family, profile] = await Promise.all([
    ctx.db.get(stored.familyId),
    ctx.db.get(stored.profileId),
  ]);
  if (!family || family.status !== "active") return false;
  if (
    !profile ||
    profile.status !== "active" ||
    profile.familyId !== stored.familyId ||
    profile.ownerUserId !== family.ownerUserId
  ) {
    return false;
  }
  if (await hasChapterDeletion(ctx, stored, family.ownerUserId)) return false;

  const reservation = entries.find((entry) => entry.kind === "RESERVE");
  if (
    !reservation ||
    reservation.ownerUserId !== family.ownerUserId ||
    !matchesCall(reservation, stored)
  ) {
    return false;
  }

  const [boundaries, jobs, recordings] = await Promise.all([
    ctx.db
      .query("chapterReplayBoundaries")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
      .take(2),
    ctx.db
      .query("chapterCompositionOutbox")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
      .take(2),
    ctx.db
      .query("chapterRecordings")
      .withIndex("by_call", (q) => q.eq("callId", stored._id))
      .take(2),
  ]);
  const [boundary] = boundaries;
  const [recording] = recordings;
  const [job] = jobs;
  if (
    boundaries.length !== 1 ||
    jobs.length !== 1 ||
    recordings.length !== 1 ||
    boundary.callId !== stored._id ||
    boundary.familyId !== stored.familyId ||
    boundary.profileId !== stored.profileId ||
    boundary.environment !== stored.environment ||
    boundary.callVersion !== stored.version ||
    boundary.authorityRevision !== stored.authorityRevision ||
    boundary.chapterVersion !== chapter.version ||
    boundary.recordingId !== recording._id ||
    recording.chapterId !== chapter._id ||
    recording.phase !== "stopped" ||
    boundary.recordingVersion !== recording.version ||
    boundary.startedAt !== recording.startedAt ||
    boundary.stoppedAt !== recording.stoppedAt ||
    boundary.inputs.length < 4 ||
    boundary.ledger.closedSequence < 8 ||
    boundary.ledger.closedSequence !== boundary.ledger.events.length ||
    job.boundaryId !== boundary._id ||
    job.kind !== "COMPOSE_REPLAY" ||
    job.status !== "PENDING" ||
    job.idempotencyKey !== `compose:${chapter._id}:1`
  )
    return false;

  const pool = await settlementPool(ctx, reservation);
  if (!pool) return false;
  const plan = pool.kind === "beta" ? pool.grant : pool.plan;
  const account = pool.kind === "beta" ? pool.grant : pool.account;
  if (
    !plan ||
    !account ||
    account.reserved < 1 ||
    plan.remainingAdventureCredits < account.reserved
  )
    return false;

  const ledgerId = await ctx.db.insert("chapterCreditLedger", {
    schemaVersion: 1,
    environment: stored.environment,
    ownerUserId: family.ownerUserId,
    familyId: stored.familyId,
    profileId: stored.profileId,
    chapterId: chapter._id,
    callId: stored._id,
    kind: "CONSUME",
    quantity: 1,
    operationKey: `consume:${chapter._id}`,
    ...funding(reservation),
    reservationId: reservation._id,
    evidence: {
      kind: "consume",
      callVersion: stored.version,
      chapterVersion: chapter.version,
      recordingVersion: recording.version,
      retainedSegments: boundary.inputs.length,
      evidenceTruncated: false,
      grantedRemainingBefore: plan.remainingAdventureCredits,
    },
    createdAt: now,
  });
  await updateSettlement(ctx, pool, account, ledgerId, "CONSUME", now);
  await audit(
    ctx,
    "chapter.credit.consumed",
    chapter._id,
    { operationKey: `consume:${chapter._id}` },
    now,
  );
  return true;
}

/**
 * Releases the reservation for a call that ended before any meaningful retained work. The call must
 * be closed in a terminal status and the chapter cancelled/failed; a stopped or captured chapter is
 * never released. Idempotent for an existing release. Never touches the entitlement pool.
 */
export function releaseChapterCredit(ctx: MutationCtx, call: Call, now: number): Promise<boolean> {
  return settleCancelledReservation(ctx, call, now);
}

function newlyQueued(job: ProfileDeletionJob, now: number) {
  return (
    job.status === "queued" &&
    job.createdAt === now &&
    job.updatedAt === now &&
    job.notBefore === now &&
    job.version === 1 &&
    job.attempt === 0 &&
    job.leaseExpiresAt === undefined &&
    job.heartbeatAt === undefined &&
    job.cursor === undefined
  );
}

/** Call within the profile-quarantine mutation, after persisting the job and cancellation. */
export async function releaseProfileCancellationCredit(
  ctx: MutationCtx,
  call: Call,
  job: ProfileDeletionJob,
  now: number,
): Promise<boolean> {
  if (!validTimestamp(now) || !newlyQueued(job, now)) return false;
  const storedJob = await ctx.db.get(job._id);
  if (
    !storedJob ||
    !newlyQueued(storedJob, now) ||
    job.schemaVersion !== storedJob.schemaVersion ||
    job.environment !== storedJob.environment ||
    job.familyId !== storedJob.familyId ||
    job.profileId !== storedJob.profileId ||
    job.removalRequestId !== storedJob.removalRequestId ||
    job.requestedByUserId !== storedJob.requestedByUserId ||
    job.deviceId !== storedJob.deviceId ||
    job.requestId !== storedJob.requestId
  ) {
    return false;
  }
  return settleCancelledReservation(ctx, call, now, storedJob);
}

async function hasChapterCapture(ctx: ReadContext, chapterId: Id<"chapters">) {
  const [intent, segment] = await Promise.all([
    ctx.db
      .query("chapterCaptureIntents")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
      .first(),
    ctx.db
      .query("chapterSegments")
      .withIndex("by_chapter", (q) => q.eq("chapter.chapterId", chapterId))
      .first(),
  ]);
  return intent !== null || segment !== null;
}

async function settleCancelledReservation(
  ctx: MutationCtx,
  call: Call,
  now: number,
  profileJob?: ProfileDeletionJob,
): Promise<boolean> {
  if (!validTimestamp(now) || !sandboxMatches(call)) return false;
  const stored = await ctx.db.get(call._id);
  if (!stored || !callSnapshotMatches(call, stored)) return false;
  const chapter = await ctx.db.get(stored.chapterId);
  if (!chapterLinked(stored, chapter)) return false;

  const entries = await chapterEntries(ctx, chapter._id);
  if (entries.length > maxChapterEntries) return false;
  const existing = entries.find((entry) => entry.kind === "RELEASE");
  if (existing && !profileJob) {
    return matchesCall(existing, stored);
  }
  if (entries.some((entry) => entry.kind === "CONSUME")) return false;
  if (entries.some((entry) => entry.kind === "REFUND")) return false;
  if (!terminalCallStatuses.includes(stored.status) || stored.open) return false;
  if (chapter.status !== "CANCELLED" && chapter.status !== "FAILED_TERMINAL") return false;
  if (
    profileJob &&
    (stored.status !== "CANCELLED" ||
      stored.updatedAt !== now ||
      chapter.status !== "CANCELLED" ||
      chapter.updatedAt !== now ||
      !(await matchesProfileDeletion(ctx, stored, profileJob._id, now)))
  ) {
    return false;
  }

  const [family, profile] = await Promise.all([
    ctx.db.get(stored.familyId),
    ctx.db.get(stored.profileId),
  ]);
  if (
    !family ||
    !profile ||
    profile.familyId !== stored.familyId ||
    profile.ownerUserId !== family.ownerUserId
  ) {
    return false;
  }

  const reservation = entries.find((entry) => entry.kind === "RESERVE");
  if (
    !reservation ||
    reservation.ownerUserId !== family.ownerUserId ||
    !matchesCall(reservation, stored)
  ) {
    return false;
  }

  if (
    profileJob &&
    (entries.length !== (existing ? 2 : 1) ||
      reservation.schemaVersion !== 1 ||
      reservation.quantity !== 1 ||
      !validTimestamp(reservation.createdAt) ||
      reservation.createdAt > now ||
      reservation.operationKey !== `reserve:${chapter._id}` ||
      reservation.evidence.kind !== "reserve")
  ) {
    return false;
  }
  if (await hasCompetingDeletion(ctx, stored, family.ownerUserId, profileJob)) return false;
  const recordings = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", stored._id))
    .take(2);
  const recording = recordings[0] ?? null;
  if (
    recordings.length > 1 ||
    (profileJob && (recording || (await hasChapterCapture(ctx, chapter._id)))) ||
    (recording && !(await readStoppedChapterTeardown(ctx, stored, recording, now))) ||
    !(await hasNoChapterWork(ctx, stored, chapter, recording))
  )
    return false;

  if (existing) {
    return (
      matchesCall(existing, stored) &&
      sameFunding(existing, reservation) &&
      existing.operationKey === `release:${chapter._id}` &&
      existing.reservationId === reservation._id &&
      existing.evidence.kind === "release"
    );
  }

  const pool = await settlementPool(ctx, reservation);
  if (!pool) return false;
  const account = pool.kind === "beta" ? pool.grant : pool.account;
  if (!account || account.reserved < 1 || !isSafeCounter(account.released + 1)) return false;

  const ledgerId = await ctx.db.insert("chapterCreditLedger", {
    schemaVersion: 1,
    environment: stored.environment,
    ownerUserId: family.ownerUserId,
    familyId: stored.familyId,
    profileId: stored.profileId,
    chapterId: chapter._id,
    callId: stored._id,
    kind: "RELEASE",
    quantity: 1,
    operationKey: `release:${chapter._id}`,
    ...funding(reservation),
    reservationId: reservation._id,
    evidence: {
      kind: "release",
      callVersion: stored.version,
      chapterVersion: chapter.version,
      recordingVersion: recording?.version ?? null,
      retainedSegments: 0,
      meaningfulRetainedWork: false,
    },
    createdAt: now,
  });
  await updateSettlement(ctx, pool, account, ledgerId, "RELEASE", now);
  await audit(
    ctx,
    "chapter.credit.released",
    chapter._id,
    { operationKey: `release:${chapter._id}` },
    now,
  );
  return true;
}

export type ChapterCreditRefundArgs = {
  callId: Id<"callSessions">;
  policyOperationId: string;
  reason: ChapterCreditRefundReason;
};

/**
 * Explicit, idempotent policy refund. It restores exactly one previously consumed credit and is the
 * only operation that can move a consumed credit back into the pool. Reusing a policy operation ID
 * for a different call, chapter, or reason is refused; a repeat of the same operation is a no-op
 * success.
 */
export async function refundChapterCredit(
  ctx: MutationCtx,
  args: ChapterCreditRefundArgs,
  now: number,
): Promise<boolean> {
  if (!validTimestamp(now) || !policyOperationPattern.test(args.policyOperationId)) return false;
  if (
    args.reason !== "provider_failure" &&
    args.reason !== "policy_exception" &&
    args.reason !== "dispute" &&
    args.reason !== "operator_correction"
  ) {
    return false;
  }
  const stored = await ctx.db.get(args.callId);
  if (!stored || !sandboxMatches(stored)) return false;
  const chapter = await ctx.db.get(stored.chapterId);
  if (!chapterLinked(stored, chapter)) return false;

  const operations = await ctx.db
    .query("chapterCreditPolicyOperations")
    .withIndex("by_policy_operation", (q) => q.eq("policyOperationId", args.policyOperationId))
    .take(2);
  if (operations.length > 1) return false;
  if (operations.length === 1) {
    const existing = operations[0];
    return (
      existing.callId === stored._id &&
      existing.chapterId === chapter._id &&
      existing.familyId === stored.familyId &&
      existing.profileId === stored.profileId &&
      existing.environment === stored.environment &&
      existing.reason === args.reason
    );
  }

  const entries = await chapterEntries(ctx, chapter._id);
  if (entries.length > maxChapterEntries) return false;
  const consumption = entries.find((entry) => entry.kind === "CONSUME");
  if (!consumption || entries.some((entry) => entry.kind === "REFUND")) return false;
  if (entries.some((entry) => entry.kind === "RELEASE")) return false;

  const [family, profile] = await Promise.all([
    ctx.db.get(stored.familyId),
    ctx.db.get(stored.profileId),
  ]);
  if (
    !family ||
    !profile ||
    profile.familyId !== stored.familyId ||
    profile.ownerUserId !== family.ownerUserId
  ) {
    return false;
  }
  if (consumption.ownerUserId !== family.ownerUserId || !matchesCall(consumption, stored)) {
    return false;
  }

  const reservation = entries.find((entry) => entry.kind === "RESERVE");
  if (
    !reservation ||
    consumption.reservationId !== reservation._id ||
    !matchesCall(reservation, stored) ||
    !sameFunding(reservation, consumption)
  )
    return false;
  const pool = await settlementPool(ctx, reservation);
  if (!pool) return false;
  const plan = pool.kind === "beta" ? pool.grant : pool.plan;
  const account = pool.kind === "beta" ? pool.grant : pool.account;
  if (
    !plan ||
    !account ||
    account.consumed < 1 ||
    !isSafeCounter(account.refunded + 1) ||
    !isSafeCounter(plan.remainingAdventureCredits + 1)
  )
    return false;

  const ledgerId = await ctx.db.insert("chapterCreditLedger", {
    schemaVersion: 1,
    environment: stored.environment,
    ownerUserId: family.ownerUserId,
    familyId: stored.familyId,
    profileId: stored.profileId,
    chapterId: chapter._id,
    callId: stored._id,
    kind: "REFUND",
    quantity: 1,
    operationKey: `refund:${chapter._id}:${args.policyOperationId}`,
    ...funding(reservation),
    reservationId: consumption.reservationId,
    consumptionId: consumption._id,
    policyOperationId: args.policyOperationId,
    evidence: {
      kind: "refund",
      consumptionCreatedAt: consumption.createdAt,
      grantedRemainingBefore: plan.remainingAdventureCredits,
    },
    createdAt: now,
  });
  await ctx.db.insert("chapterCreditPolicyOperations", {
    schemaVersion: 1,
    environment: stored.environment,
    policyOperationId: args.policyOperationId,
    ownerUserId: family.ownerUserId,
    familyId: stored.familyId,
    profileId: stored.profileId,
    chapterId: chapter._id,
    callId: stored._id,
    reason: args.reason,
    ledgerId,
    createdAt: now,
  });
  await updateSettlement(ctx, pool, account, ledgerId, "REFUND", now);
  await audit(
    ctx,
    "chapter.credit.refunded",
    chapter._id,
    { policyOperationId: args.policyOperationId, reason: args.reason },
    now,
  );
  return true;
}

export type ChapterCreditIssue =
  | "entitlement_missing"
  | "account_missing"
  | "account_drift"
  | "counter_mismatch"
  | "invalid_chain"
  | "negative_available"
  | "orphaned_reservation"
  | "grant_drift"
  | "scan_limit";

type OrphanedChapterCreditReservation = {
  reservationId: Id<"chapterCreditLedger">;
  reason:
    | "chapter_quarantined"
    | "chapter_deleted"
    | "chapter_missing"
    | "call_missing"
    | "scope_mismatch";
};

export type ChapterCreditReconciliation = {
  ok: boolean;
  ownerUserId: Id<"users">;
  grantedRemaining: number | null;
  reserved: number;
  consumed: number;
  released: number;
  refunded: number;
  available: number | null;
  expected: {
    reserved: number;
    consumed: number;
    released: number;
    refunded: number;
  } | null;
  issues: ChapterCreditIssue[];
  orphanedReservations: OrphanedChapterCreditReservation[];
  grants: {
    grantId: Id<"betaGrants">;
    status: Doc<"betaGrants">["status"];
    expected: NonNullable<ChapterCreditReconciliation["expected"]>;
    grantedRemaining: number;
    issues: ChapterCreditIssue[];
  }[];
};

async function orphanReason(
  ctx: ReadContext,
  reservation: LedgerEntry,
): Promise<OrphanedChapterCreditReservation["reason"] | null> {
  const chapter = await ctx.db.get(reservation.chapterId);
  if (!chapter) return "chapter_missing";
  if (chapter.familyId !== reservation.familyId || chapter.profileId !== reservation.profileId) {
    return "scope_mismatch";
  }
  if (chapter.status === "DELETING") return "chapter_quarantined";
  if (chapter.status === "DELETED") return "chapter_deleted";

  const call = await ctx.db.get(reservation.callId);
  if (!call) return "call_missing";
  return chapterLinked(call, chapter) && call.environment === reservation.environment
    ? null
    : "scope_mismatch";
}

/**
 * Compares owner counters with the ledger and checks lifecycle links for unsettled reservations.
 * Bounded and read-only. Findings identify the reservation and a reason for operator review.
 */
async function reconcileCreditPool(
  ctx: ReadContext,
  ownerUserId: Id<"users">,
  entries: LedgerEntry[],
  scanLimited: boolean,
  pool: CreditPool | null,
) {
  const issues: ChapterCreditIssue[] = [];
  const plan = pool?.kind === "beta" ? pool.grant : pool?.plan;
  const account = pool?.kind === "beta" ? pool.grant : (pool?.account ?? null);
  if (!plan) issues.push("entitlement_missing");
  if (scanLimited) issues.push("scan_limit");

  const reserves = new Map<string, LedgerEntry>();
  const settlementCounts = new Map<string, number>();
  const consumptions = new Map<string, LedgerEntry>();
  const refundedConsumptions = new Map<string, number>();
  const operationKeys = new Set<string>();
  let releaseCount = 0;

  for (const entry of entries) {
    if (
      entry.ownerUserId !== ownerUserId ||
      entry.quantity !== 1 ||
      !validTimestamp(entry.createdAt) ||
      (pool?.kind === "beta"
        ? !grantMatches(pool.grant, entry) || entry.legacyPlanId !== undefined
        : entry.legacyPlanId !== undefined && entry.legacyPlanId !== pool?.planId)
    ) {
      issues.push("invalid_chain");
    }
    if (operationKeys.has(entry.operationKey)) issues.push("invalid_chain");
    operationKeys.add(entry.operationKey);
    switch (entry.kind) {
      case "RESERVE":
        if (
          entry.reservationId !== undefined ||
          entry.consumptionId !== undefined ||
          entry.policyOperationId !== undefined ||
          entry.operationKey !== `reserve:${entry.chapterId}` ||
          reserves.has(entry._id)
        ) {
          issues.push("invalid_chain");
        }
        reserves.set(entry._id, entry);
        break;
      case "CONSUME": {
        if (
          entry.reservationId === undefined ||
          entry.consumptionId !== undefined ||
          entry.policyOperationId !== undefined ||
          entry.operationKey !== `consume:${entry.chapterId}`
        ) {
          issues.push("invalid_chain");
        }
        const reservation = entry.reservationId ? reserves.get(entry.reservationId) : undefined;
        if (
          !reservation ||
          reservation.chapterId !== entry.chapterId ||
          reservation.callId !== entry.callId ||
          !sameFunding(reservation, entry)
        ) {
          issues.push("invalid_chain");
        } else {
          settlementCounts.set(reservation._id, (settlementCounts.get(reservation._id) ?? 0) + 1);
        }
        consumptions.set(entry._id, entry);
        break;
      }
      case "RELEASE": {
        if (
          entry.reservationId === undefined ||
          entry.consumptionId !== undefined ||
          entry.policyOperationId !== undefined ||
          entry.operationKey !== `release:${entry.chapterId}`
        ) {
          issues.push("invalid_chain");
        }
        const reservation = entry.reservationId ? reserves.get(entry.reservationId) : undefined;
        if (
          !reservation ||
          reservation.chapterId !== entry.chapterId ||
          reservation.callId !== entry.callId ||
          !sameFunding(reservation, entry)
        ) {
          issues.push("invalid_chain");
        } else {
          settlementCounts.set(reservation._id, (settlementCounts.get(reservation._id) ?? 0) + 1);
        }
        releaseCount += 1;
        break;
      }
      case "REFUND": {
        if (
          entry.consumptionId === undefined ||
          entry.policyOperationId === undefined ||
          entry.operationKey !== `refund:${entry.chapterId}:${entry.policyOperationId ?? "missing"}`
        ) {
          issues.push("invalid_chain");
        }
        const consumption = entry.consumptionId ? consumptions.get(entry.consumptionId) : undefined;
        if (
          !consumption ||
          consumption.chapterId !== entry.chapterId ||
          consumption.reservationId !== entry.reservationId ||
          !sameFunding(consumption, entry) ||
          consumption.callId !== entry.callId
        ) {
          issues.push("invalid_chain");
        } else {
          refundedConsumptions.set(
            consumption._id,
            (refundedConsumptions.get(consumption._id) ?? 0) + 1,
          );
        }
        break;
      }
    }
  }

  for (const count of settlementCounts.values()) {
    if (count > 1) issues.push("invalid_chain");
  }
  for (const count of refundedConsumptions.values()) {
    if (count > 1) issues.push("invalid_chain");
  }

  const orphanedReservations: OrphanedChapterCreditReservation[] = [];
  // A truncated ledger may omit a settlement and would make an orphan finding unreliable.
  if (!scanLimited) {
    for (const [reservationId, reservation] of reserves) {
      if (settlementCounts.has(reservationId)) continue;
      const reason = await orphanReason(ctx, reservation);
      if (reason) orphanedReservations.push({ reservationId: reservation._id, reason });
    }
  }
  if (orphanedReservations.length) issues.push("orphaned_reservation");

  const expected = {
    reserved: Math.max(0, reserves.size - settlementCounts.size),
    consumed: Math.max(0, consumptions.size - refundedConsumptions.size),
    released: releaseCount,
    refunded: refundedConsumptions.size,
  };
  const available = plan ? plan.remainingAdventureCredits - expected.reserved : null;
  if (available !== null && available < 0) issues.push("negative_available");
  if (
    pool?.kind === "beta" &&
    (!validGrantBalance(pool.grant) ||
      pool.grant.remainingAdventureCredits !== pool.grant.credits - expected.consumed)
  ) {
    issues.push("grant_drift");
  }

  if (!account) {
    if (entries.length > 0) issues.push("account_missing");
  } else if (
    account.reserved !== expected.reserved ||
    account.consumed !== expected.consumed ||
    account.released !== expected.released ||
    account.refunded !== expected.refunded ||
    !isSafeCounter(account.reserved) ||
    !isSafeCounter(account.consumed) ||
    !isSafeCounter(account.released) ||
    !isSafeCounter(account.refunded)
  ) {
    issues.push("counter_mismatch");
  }

  return {
    grantedRemaining: plan?.remainingAdventureCredits ?? null,
    reserved: account?.reserved ?? 0,
    consumed: account?.consumed ?? 0,
    released: account?.released ?? 0,
    refunded: account?.refunded ?? 0,
    available,
    expected: entries.length > 0 || account !== null ? expected : null,
    issues: [...new Set(issues)],
    orphanedReservations,
  };
}

export async function reconcileOwnerChapterCredits(
  ctx: ReadContext,
  ownerUserId: Id<"users">,
): Promise<ChapterCreditReconciliation> {
  const maxGrants = 200;
  const [plans, accounts, entries, grants] = await Promise.all([
    readPlanRows(ctx, ownerUserId),
    readAccountRows(ctx, ownerUserId),
    ctx.db
      .query("chapterCreditLedger")
      .withIndex("by_owner_created", (q) => q.eq("ownerUserId", ownerUserId))
      .take(maxReconcileEntries + 1),
    ctx.db
      .query("betaGrants")
      .withIndex("by_owner", (q) => q.eq("ownerUserId", ownerUserId))
      .take(maxGrants + 1),
  ]);
  const scanLimited = entries.length > maxReconcileEntries;
  const byGrant = new Map<Id<"betaGrants">, LedgerEntry[]>();
  const legacyEntries: LedgerEntry[] = [];
  for (const entry of entries) {
    if (entry.grantId === undefined) legacyEntries.push(entry);
    else {
      const movements = byGrant.get(entry.grantId) ?? [];
      movements.push(entry);
      byGrant.set(entry.grantId, movements);
    }
  }
  const plan = plans.length === 1 ? activePlan(plans[0]) : null;
  const legacy = await reconcileCreditPool(ctx, ownerUserId, legacyEntries, scanLimited, {
    kind: "legacy",
    plan,
    planId: plans.length === 1 ? plans[0]._id : undefined,
    account: accounts.length === 1 ? accounts[0] : null,
  });
  const issues = new Set(legacy.issues);
  if (accounts.length > 1) issues.add("account_drift");
  if (!plan && legacyEntries.length === 0 && accounts.length === 0 && grants.length > 0) {
    issues.delete("entitlement_missing");
  }
  if (grants.length > maxGrants) issues.add("scan_limit");
  const grantResults: ChapterCreditReconciliation["grants"] = [];
  const activeScopes = new Set<string>();
  for (const grant of grants.slice(0, maxGrants)) {
    if (grant.status === "active") {
      const scopeKey = JSON.stringify([grant.familyId, grant.environment]);
      if (activeScopes.has(scopeKey)) issues.add("grant_drift");
      activeScopes.add(scopeKey);
    }
    const report = await reconcileCreditPool(
      ctx,
      ownerUserId,
      byGrant.get(grant._id) ?? [],
      scanLimited,
      {
        kind: "beta",
        grant,
      },
    );
    byGrant.delete(grant._id);
    grantResults.push({
      grantId: grant._id,
      status: grant.status,
      expected: report.expected ?? { reserved: 0, consumed: 0, released: 0, refunded: 0 },
      grantedRemaining: grant.remainingAdventureCredits,
      issues: report.issues,
    });
    report.issues.forEach((issue) => issues.add(issue));
    legacy.orphanedReservations.push(...report.orphanedReservations);
  }
  if (byGrant.size && grants.length <= maxGrants) issues.add("grant_drift");
  return {
    ...legacy,
    ok: issues.size === 0,
    ownerUserId,
    issues: [...issues],
    grants: grantResults,
  };
}
