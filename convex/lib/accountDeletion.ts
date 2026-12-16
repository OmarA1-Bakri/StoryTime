import { accountDeletionRequestPayloadSchema } from "@storytime/validators";
import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAdultSession } from "./childMode";
import { DomainError } from "./errors";
import { readRecentAuthProofConfig, requireRecentAuthentication } from "./recentAuth";

type Context = QueryCtx | MutationCtx;
type Eligibility = "eligible" | "ownership_required" | "membership_review" | "unavailable";
type AccountDeletionStatus =
  | { state: "active" }
  | { state: "quarantined"; version: 1 }
  | { state: "review_required"; version: 1 }
  | { state: "unavailable" };

const quarantineReceipt = { state: "quarantined", version: 1 } as const;

async function selfAccount(ctx: Context) {
  const config = readRecentAuthProofConfig();
  if (!config) return null;

  const identity = await requireAdultSession(ctx).catch((error: unknown) => {
    if (error instanceof DomainError) return null;
    throw error;
  });
  if (
    !identity ||
    (identity.issuer !== config.issuer && identity.issuer !== `${config.issuer}/`) ||
    typeof identity.sid !== "string" ||
    !/^sess_[A-Za-z0-9]{1,128}$/.test(identity.sid)
  ) {
    return null;
  }

  const users = await ctx.db
    .query("users")
    .withIndex("by_auth_subject", (q) => q.eq("authSubject", identity.subject))
    .take(2);
  const user = users[0];
  if (
    users.length !== 1 ||
    user.authProvider !== "clerk" ||
    user.role !== "adult" ||
    user.status === "deleted" ||
    user.identityStatus === "deleted" ||
    user.identityStatus === "disabled"
  ) {
    return null;
  }
  return { user, environment: config.environment };
}

function jobsForAccount(ctx: Context, userId: Id<"users">) {
  return ctx.db
    .query("accountDeletionJobs")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .take(2);
}

function removalRequestsForAccount(ctx: Context, userId: Id<"users">) {
  return ctx.db
    .query("dataRemovalRequests")
    .withIndex("by_requester_scope", (q) =>
      q.eq("requestedByUserId", userId).eq("scope", "account"),
    );
}

export async function readAccountDeletionStatus(ctx: QueryCtx): Promise<AccountDeletionStatus> {
  const account = await selfAccount(ctx);
  if (!account) return { state: "unavailable" };

  const { user, environment } = account;
  const [jobs, removals] = await Promise.all([
    jobsForAccount(ctx, user._id),
    removalRequestsForAccount(ctx, user._id).take(2),
  ]);
  if (user.status === "active" && jobs.length === 0 && removals.length === 0) {
    return { state: "active" };
  }

  const [job] = jobs;
  const [removal] = removals;
  if (
    user.status !== "disabled" ||
    jobs.length !== 1 ||
    job.environment !== environment ||
    removals.length !== 1 ||
    removal._id !== job.removalRequestId ||
    removal.status !== "requested" ||
    removal.requestedAt !== job.quarantinedAt ||
    removal.completedAt !== undefined ||
    removal.profileId !== undefined ||
    removal.sessionId !== undefined ||
    removal.recordingId !== undefined
  ) {
    return { state: "unavailable" };
  }

  return job.status === "dead_letter"
    ? { state: "review_required", version: 1 }
    : quarantineReceipt;
}

async function accountEligibility(ctx: Context, userId: Id<"users">, timestamp: number) {
  const [removal, lock, caller, recipient] = await Promise.all([
    removalRequestsForAccount(ctx, userId).first(),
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
  if (removal || lock || caller || recipient) return "unavailable";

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

  const [member, legacyGrant] = await Promise.all([
    ctx.db
      .query("familyMembers")
      .withIndex("by_adult_status", (q) => q.eq("adultUserId", userId).eq("status", "active"))
      .first(),
    ctx.db
      .query("accessGrants")
      .withIndex("by_adult_status", (q) => q.eq("adultUserId", userId).eq("status", "active"))
      .first(),
  ]);
  return member || legacyGrant ? "membership_review" : "eligible";
}

export async function readAccountDeletionEligibility(
  ctx: QueryCtx,
  timestamp: number,
): Promise<Eligibility> {
  const account = await selfAccount(ctx);
  if (account?.user.status !== "active") return "unavailable";
  if ((await jobsForAccount(ctx, account.user._id)).length) return "unavailable";
  return accountEligibility(ctx, account.user._id, timestamp);
}

export async function requestAccountDeletion(
  ctx: MutationCtx,
  { requestId, recentAuthProof }: { requestId: string; recentAuthProof: string },
  timestamp: number,
) {
  const payload = { requestId };
  if (!accountDeletionRequestPayloadSchema.safeParse(payload).success) {
    throw new ConvexError({ code: "account_deletion_request_invalid" });
  }
  const account = await selfAccount(ctx);
  if (!account) throw new ConvexError({ code: "account_deletion_unavailable" });
  const { user, environment } = account;
  const jobs = await jobsForAccount(ctx, user._id);
  const prior = jobs[0];
  if (prior) {
    if (
      jobs.length !== 1 ||
      user.status !== "disabled" ||
      prior.requestId !== requestId ||
      prior.environment !== environment
    ) {
      throw new ConvexError({ code: "account_deletion_unavailable" });
    }
  } else {
    const state =
      user.status === "active" ? await accountEligibility(ctx, user._id, timestamp) : "unavailable";
    if (state !== "eligible") throw new ConvexError({ code: `account_deletion_${state}` });
  }

  try {
    await requireRecentAuthentication(ctx, timestamp, {
      action: "accountDeletion:request",
      payload,
      proof: recentAuthProof,
    });
  } catch (error) {
    if (error instanceof DomainError) throw new ConvexError({ code: error.code });
    throw error;
  }

  if (prior) return quarantineReceipt;

  // Keep the local access fence distinct from the provider's identity status and timestamps.
  await ctx.db.patch(user._id, { status: "disabled", updatedAt: timestamp });
  const removalRequestId = await ctx.db.insert("dataRemovalRequests", {
    requestedByUserId: user._id,
    scope: "account",
    status: "requested",
    requestedAt: timestamp,
  });
  const jobId = await ctx.db.insert("accountDeletionJobs", {
    schemaVersion: 1,
    version: 1,
    environment,
    userId: user._id,
    removalRequestId,
    requestId,
    status: "pending",
    attempt: 0,
    notBefore: timestamp,
    quarantinedAt: timestamp,
  });
  await ctx.db.insert("auditLogs", {
    actorUserId: user._id,
    action: "account_deletion_quarantined",
    targetType: "account_deletion_job",
    targetId: jobId,
    createdAt: timestamp,
  });
  return quarantineReceipt;
}
