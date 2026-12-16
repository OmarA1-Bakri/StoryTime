import {
  consentAuthorityContextSchema,
  consentScopeSchema,
  decideConsentGrantTransition,
  evaluateConsentAuthority,
  FAMILY_TENANT_MIGRATION_VERSION,
  PROVISIONAL_SLOT_VERSION,
  provisionalEligibilitySchema,
  validateConsentGrantSuccessor,
  type RecentAuthAction,
} from "@storytime/validators";
import type { ConsentGrant, ConsentGrantTransitionInput } from "@storytime/validators";
import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAuthenticatedUser, requireFamilyCapability } from "../guards";
import { endCallsForConsentLoss } from "./callAuthorityLoss";
import { assert } from "./errors";
import { requireRecentAuthentication } from "./recentAuth";

export { requireRecentAdultAuthentication } from "./recentAuth";

type Context = QueryCtx | MutationCtx;
type GrantRow = Doc<"consentGrants">;
type ConsentScope = (typeof consentScopeSchema)["_type"];
type Policy = ConsentGrantTransitionInput["policy"];
type Subject = {
  familyId: Id<"families">;
  profileId?: Id<"profiles">;
  slotId?: Id<"provisionalChildSlots">;
};

export type ConsentTarget = Pick<Subject, "familyId" | "profileId">;
type Command = ConsentGrantTransitionInput["command"];
type Request = Subject & {
  actorUserId?: Id<"users">;
  requestId: string;
  fingerprint: string;
};

const attemptTtlMs = 15 * 60 * 1000;
const previewNoticeVersion = "2026-07-10";

type ConsentExpiryArgs = {
  grantId: Id<"consentGrants">;
  expectedVersion: number;
  expectedExpiresAt: number;
};

/** Internal deadline handler in `convex/consentExpiry.ts`; referenced without generated code. */
const expiryMutation = makeFunctionReference<"mutation", ConsentExpiryArgs, boolean>(
  "consentExpiry:expireAtDeadline",
);

/** Enqueued in the verification transaction, so a rolled-back grant never leaves a live job. */
function scheduleGrantExpiry(ctx: MutationCtx, args: ConsentExpiryArgs) {
  return ctx.scheduler.runAt(args.expectedExpiresAt, expiryMutation, args);
}

export function currentNoticeVersions() {
  return {
    noticeVersion: process.env.STORYTIME_CONSENT_NOTICE_VERSION ?? previewNoticeVersion,
    termsVersion: process.env.STORYTIME_CONSENT_TERMS_VERSION ?? previewNoticeVersion,
    privacyPolicyVersion: process.env.STORYTIME_CONSENT_PRIVACY_VERSION ?? previewNoticeVersion,
  };
}

export function requireCurrentNoticeVersions(
  supplied: Pick<ReturnType<typeof currentNoticeVersions>, "noticeVersion" | "termsVersion"> & {
    privacyPolicyVersion?: string;
  },
) {
  const current = currentNoticeVersions();
  assert(
    Object.values(current).every((value) => value.length > 0 && value === value.trim()) &&
      supplied.noticeVersion === current.noticeVersion &&
      supplied.termsVersion === current.termsVersion &&
      (supplied.privacyPolicyVersion === undefined ||
        supplied.privacyPolicyVersion === current.privacyPolicyVersion),
    "consent_notice_stale",
    "Current notices are required",
  );
}

function sandboxEnvironment(): "development" | "test" | null {
  const environment = process.env.APP_ENV;
  if (environment === "development" || environment === "test") return environment;
  return null;
}

function mockPolicy(family: Doc<"families">, environment: "development" | "test"): Policy {
  const { noticeVersion, termsVersion, privacyPolicyVersion } = currentNoticeVersions();
  return {
    environment: "development",
    noticeVersion,
    termsVersion,
    jurisdictionConfigVersion: JSON.stringify([family.regionKey, family.configVersion]),
    scopeVersion: JSON.stringify([environment, 1, privacyPolicyVersion]),
    provider: { mode: "mock", providerId: "mock", method: "mock" },
    allowedScopes: [...consentScopeSchema.options],
  };
}

function currentPolicy(family: Doc<"families">) {
  const environment = sandboxEnvironment();
  if (!environment || process.env.VPC_PROVIDER !== "mock") return null;
  const policy = mockPolicy(family, environment);
  const parsed = consentAuthorityContextSchema.shape.policy.safeParse(policy);
  if (!parsed.success) return null;
  return { environment, policy: parsed.data };
}

function authorityLossPolicy(row: GrantRow, family: Doc<"families">): Policy {
  const current = currentPolicy(family);
  if (current) return current.policy;
  assert("configuration" in row, "consent_attempt_missing", "Consent attempt is unavailable");
  return {
    ...row.configuration,
    environment: "development",
    scopeVersion: "unavailable",
    allowedScopes: [...consentScopeSchema.options],
  };
}

function subjectId(subject: Subject) {
  const id = subject.profileId ?? subject.slotId;
  assert(
    id && !(subject.profileId && subject.slotId),
    "consent_subject_invalid",
    "Invalid consent subject",
  );
  return id;
}

function subjectOf(row: GrantRow): Subject {
  return { familyId: row.familyId, profileId: row.profileId, slotId: row.slotId };
}

function toGrant(row: GrantRow): ConsentGrant {
  const { _id, _creationTime, profileId, slotId, environment, ...record } = row;
  return {
    ...record,
    grantId: _id,
    childProfileId: subjectId({ familyId: row.familyId, profileId, slotId }),
  };
}

async function findCurrent(ctx: Context, subject: Subject): Promise<GrantRow | null> {
  return ctx.db
    .query("consentGrants")
    .withIndex("by_subject", (q) =>
      q
        .eq("familyId", subject.familyId)
        .eq("profileId", subject.profileId)
        .eq("slotId", subject.slotId),
    )
    .order("desc")
    .first();
}

async function requireActiveProfile(
  ctx: Context,
  familyId: Id<"families">,
  profileId: Id<"profiles">,
) {
  const profile = await ctx.db.get(profileId);
  assert(
    profile?.familyId === familyId &&
      profile.status === "active" &&
      profile.tenantMigrationVersion === FAMILY_TENANT_MIGRATION_VERSION,
    "consent_subject_unavailable",
    "Consent subject is unavailable",
  );
  return profile;
}

export async function activeSlot(ctx: Context, family: Doc<"families">, timestamp: number) {
  const slots = await ctx.db
    .query("provisionalChildSlots")
    .withIndex("by_family_owner", (q) =>
      q.eq("familyId", family._id).eq("ownerUserId", family.ownerUserId),
    )
    .take(2);
  assert(slots.length <= 1, "consent_subject_conflict", "Consent subject is unavailable");
  const slot = slots[0];
  return slot?.schemaVersion === PROVISIONAL_SLOT_VERSION &&
    Number.isSafeInteger(slot.expiresAt) &&
    slot.expiresAt > timestamp &&
    provisionalEligibilitySchema.safeParse({
      jurisdiction: slot.jurisdiction,
      ageBand: slot.ageBand,
    }).success
    ? slot
    : null;
}

type RecentAuthenticationBinding = {
  action: RecentAuthAction;
  payload: Record<string, unknown>;
  proof: string | undefined;
};

async function authorizeTarget(
  ctx: Context,
  target: ConsentTarget,
  timestamp: number,
  options: {
    write: boolean;
    user: Doc<"users">;
    recentAuthenticationVerified: boolean;
  },
) {
  const { user, write, recentAuthenticationVerified } = options;
  const profile = target.profileId
    ? await requireActiveProfile(ctx, target.familyId, target.profileId)
    : null;
  const { family } = await requireFamilyCapability(
    ctx,
    target.familyId,
    write ? "consent:manage" : profile ? "profiles:manage" : "profiles:create",
    {
      authenticatedUser: user,
      profileId: profile?._id,
      profileOwnerUserId: profile?.ownerUserId,
      recentAuthenticationVerified,
    },
  );
  if (profile)
    return { user, family, subject: { familyId: family._id, profileId: profile._id }, slot: null };

  assert(
    family.ownerUserId === user._id,
    "consent_subject_unavailable",
    "Consent subject is unavailable",
  );
  const slot = await activeSlot(ctx, family, timestamp);
  return { user, family, subject: slot ? { familyId: family._id, slotId: slot._id } : null, slot };
}

async function requireReadTarget(ctx: Context, target: ConsentTarget, timestamp: number) {
  const user = await requireAuthenticatedUser(ctx);
  return authorizeTarget(ctx, target, timestamp, {
    write: false,
    user,
    recentAuthenticationVerified: false,
  });
}

/** Verifies proof consumption before family authority, matching the trusted-claim ordering. */
async function requireWriteTarget(
  ctx: MutationCtx,
  target: ConsentTarget,
  timestamp: number,
  recentAuthentication: RecentAuthenticationBinding,
) {
  const user = await requireAuthenticatedUser(ctx);
  await requireRecentAuthentication(ctx, timestamp, recentAuthentication);
  return authorizeTarget(ctx, target, timestamp, {
    write: true,
    user,
    recentAuthenticationVerified: true,
  });
}

async function requireGuardianSubject(ctx: Context, row: GrantRow, timestamp: number) {
  subjectId(subjectOf(row));
  const guardian = await ctx.db.get(row.guardianAdultId);
  assert(
    guardian?.status === "active" &&
      guardian.identityStatus !== "disabled" &&
      guardian.identityStatus !== "deleted",
    "consent_guardian_unavailable",
    "Consent guardian is unavailable",
  );
  const profile = row.profileId
    ? await requireActiveProfile(ctx, row.familyId, row.profileId)
    : null;
  const { family } = await requireFamilyCapability(
    ctx,
    row.familyId,
    profile ? "profiles:manage" : "profiles:create",
    {
      authenticatedUser: guardian,
      profileId: profile?._id,
      profileOwnerUserId: profile?.ownerUserId,
    },
  );
  if (!profile) {
    const slot = await activeSlot(ctx, family, timestamp);
    assert(
      slot && slot._id === row.slotId,
      "consent_subject_unavailable",
      "Consent subject is unavailable",
    );
  }
  return family;
}

async function readAuthority(
  ctx: Context,
  row: GrantRow | null,
  timestamp: number,
  requiredScopes: ConsentScope[],
) {
  if (!row) return { allowed: false, reason: "missing_grant" } as const;
  if (row.status !== "VERIFIED") return { allowed: false, reason: "not_verified" } as const;
  try {
    const family = await requireGuardianSubject(ctx, row, timestamp);
    const current = currentPolicy(family);
    if (!current || row.environment !== current.environment) {
      return { allowed: false, reason: "policy_changed" } as const;
    }
    return evaluateConsentAuthority(toGrant(row), {
      familyId: family._id,
      childProfileId: subjectId(subjectOf(row)),
      now: timestamp,
      policy: current.policy,
      requiredScopes,
    });
  } catch {
    return { allowed: false, reason: "subject_unavailable" } as const;
  }
}

/** Callers authorize the acting adult independently in the same transaction. */
export async function readProfileConsentAuthority(
  ctx: Context,
  target: Required<ConsentTarget>,
  requiredScopes: ConsentScope[],
  timestamp: number,
) {
  return readAuthority(ctx, await findCurrent(ctx, target), timestamp, requiredScopes);
}

/**
 * Resolves the current verified slot grant and re-derives the authoritative decision in the same
 * transaction. Callers still authorize the acting adult; the returned row is safe to rebind.
 */
export async function requireVerifiedSlotConsent(
  ctx: Context,
  args: {
    familyId: Id<"families">;
    slotId: Id<"provisionalChildSlots">;
    grantId: Id<"consentGrants">;
    expectedVersion: number;
  },
  requiredScopes: ConsentScope[],
  timestamp: number,
) {
  const row = await findCurrent(ctx, { familyId: args.familyId, slotId: args.slotId });
  assert(row, "consent_grant_unavailable", "Consent grant is unavailable");
  assert(row._id === args.grantId, "consent_grant_stale", "Consent grant is no longer current");
  assert(row.status === "VERIFIED", "not_verified", "Consent grant is not verified");
  assert(
    row.version === args.expectedVersion,
    "consent_grant_stale",
    "Consent grant is no longer current",
  );
  const authority = await readAuthority(ctx, row, timestamp, requiredScopes);
  assert(
    authority.allowed,
    authority.allowed ? "consent_authority_denied" : authority.reason,
    "Consent authority is unavailable",
  );
  return row;
}

async function safeProjection(ctx: Context, row: GrantRow, timestamp: number) {
  const scopes = "scopes" in row ? row.scopes : [];
  const current = await findCurrent(ctx, subjectOf(row));
  const authority =
    current?._id === row._id
      ? await readAuthority(ctx, row, timestamp, scopes)
      : { allowed: false as const, reason: "not_current" as const };
  const expiresAt = "expiresAt" in row ? row.expiresAt : null;
  return {
    grantId: row._id,
    version: row.version,
    status: row.status,
    scopes,
    expiresAt,
    ...(row.status === "PENDING" ? { attemptExpiresAt: row.attemptExpiresAt } : {}),
    authority,
  };
}

export async function currentConsent(ctx: QueryCtx, target: ConsentTarget, timestamp: number) {
  const { subject } = await requireReadTarget(ctx, target, timestamp);
  const row = subject && (await findCurrent(ctx, subject));
  if (row) return safeProjection(ctx, row, timestamp);
  return {
    grantId: null,
    version: null,
    status: "NOT_STARTED" as const,
    scopes: [],
    expiresAt: null,
    authority: { allowed: false as const, reason: "missing_grant" as const },
  };
}

async function requestFor(
  subject: Subject,
  requestId: string,
  command: object,
  actorUserId?: Id<"users">,
): Promise<Request> {
  assert(
    /^[A-Za-z0-9_-]{1,128}$/.test(requestId),
    "consent_request_invalid",
    "Invalid consent request ID",
  );
  const bytes = new TextEncoder().encode(JSON.stringify(command));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return { ...subject, actorUserId, requestId, fingerprint };
}

async function findReceipt(ctx: Context, request: Request) {
  const receipt = await ctx.db
    .query("consentCommandReceipts")
    .withIndex("by_subject_request", (q) =>
      q
        .eq("familyId", request.familyId)
        .eq("profileId", request.profileId)
        .eq("slotId", request.slotId)
        .eq("actorUserId", request.actorUserId)
        .eq("requestId", request.requestId),
    )
    .unique();
  if (!receipt) return null;
  assert(
    receipt.fingerprint === request.fingerprint,
    "consent_request_conflict",
    "Consent request ID was already used",
  );
  const row = await ctx.db.get(receipt.grantId);
  assert(
    row && row.version >= receipt.appliedVersion,
    "consent_grant_missing",
    "Consent grant is unavailable",
  );
  return row;
}

async function commitTransition(
  ctx: MutationCtx,
  row: GrantRow,
  request: Request,
  expectedVersion: number,
  command: Command,
  policy: Policy,
  timestamp: number,
  recordReceipt = true,
) {
  const result = decideConsentGrantTransition(toGrant(row), {
    commandVersion: 1,
    grantId: row._id,
    expectedVersion,
    expectedStatus: row.status,
    requestId: request.requestId,
    requestPreviouslyApplied: false,
    now: timestamp,
    policy,
    command,
  });
  assert(
    result.ok,
    result.ok ? "consent_transition_invalid" : result.reason,
    "Consent transition denied",
  );
  const { grantId, familyId, childProfileId, guardianAdultId, previousGrantId, ...state } =
    result.grant;
  const { _id, _creationTime, ...record } = row;
  await ctx.db.replace(_id, { ...record, ...state });
  if (state.status === "VERIFIED" && state.expiresAt !== null) {
    await scheduleGrantExpiry(ctx, {
      grantId: _id,
      expectedVersion: state.version,
      expectedExpiresAt: state.expiresAt,
    });
  }
  if (recordReceipt) {
    await ctx.db.insert("consentCommandReceipts", {
      ...request,
      grantId: _id,
      appliedVersion: state.version,
      createdAt: timestamp,
    });
  }
  if (
    result.authorityLost &&
    (state.status === "REVOKED" || state.status === "EXPIRED" || state.status === "SUPERSEDED")
  ) {
    const lossId = await ctx.db.insert("consentAuthorityLosses", {
      ...subjectOf(row),
      grantId: _id,
      grantVersion: state.version,
      reason: state.status,
      createdAt: timestamp,
    });
    if (row.profileId) {
      await endCallsForConsentLoss(
        ctx,
        { familyId: row.familyId, profileId: row.profileId, grantId: _id, version: record.version },
        lossId,
        timestamp,
      );
    }
  }
  await ctx.db.insert("auditLogs", {
    actorUserId: request.actorUserId,
    action: `consent.${command.action}`,
    targetType: "consent_grant",
    targetId: _id,
    metadata: { version: state.version, status: state.status },
    createdAt: timestamp,
  });
  return { ...row, ...state };
}

type RecentAuthRequest = { recentAuthProof?: string };

type ConsentAttemptRequest = ReturnType<typeof currentNoticeVersions> & {
  scopes: ConsentScope[];
  requestId: string;
} & RecentAuthRequest;

function beginRecentAuthentication(
  args: ConsentTarget & ConsentAttemptRequest,
): RecentAuthenticationBinding {
  return {
    action: "consentOps:begin",
    payload: {
      familyId: args.familyId,
      requestId: args.requestId,
      ...(args.profileId === undefined ? {} : { profileId: args.profileId }),
      noticeVersion: args.noticeVersion,
      privacyPolicyVersion: args.privacyPolicyVersion,
      termsVersion: args.termsVersion,
      scopes: args.scopes,
    },
    proof: args.recentAuthProof,
  };
}

function hasElapsed(row: GrantRow, timestamp: number) {
  return (
    (row.status === "PENDING" && timestamp >= row.attemptExpiresAt) ||
    (row.status === "VERIFIED" && row.expiresAt !== null && timestamp >= row.expiresAt)
  );
}

export async function beginConsent(
  ctx: MutationCtx,
  args: ConsentTarget & ConsentAttemptRequest,
  timestamp: number,
) {
  const { user, family, subject, slot } = await requireWriteTarget(
    ctx,
    args,
    timestamp,
    beginRecentAuthentication(args),
  );
  assert(subject, "consent_subject_unavailable", "Consent subject is unavailable");
  requireCurrentNoticeVersions(args);
  const active = currentPolicy(family);
  assert(active, "consent_provider_unavailable", "Consent verification is unavailable");
  const scopes = [...args.scopes].sort();
  const request = await requestFor(
    subject,
    args.requestId,
    {
      action: "begin",
      noticeVersion: args.noticeVersion,
      privacyPolicyVersion: args.privacyPolicyVersion,
      termsVersion: args.termsVersion,
      scopes,
    },
    user._id,
  );
  const replay = await findReceipt(ctx, request);
  if (replay) return safeProjection(ctx, replay, timestamp);

  assert(
    !slot || (scopes.length === 1 && scopes[0] === "child_session"),
    "consent_initial_scope_invalid",
    "Initial consent is limited to child sessions",
  );
  let prior = await findCurrent(ctx, subject);
  if (slot && prior && hasElapsed(prior, timestamp)) {
    prior = await commitTransition(
      ctx,
      prior,
      request,
      prior.version,
      { action: "expire" },
      active.policy,
      timestamp,
      false,
    );
  }
  return startConsentAttempt(
    ctx,
    subject,
    user._id,
    active,
    scopes,
    request,
    prior,
    timestamp,
    slot?.expiresAt,
  );
}

async function startConsentAttempt(
  ctx: MutationCtx,
  subject: Subject,
  guardianAdultId: Id<"users">,
  active: NonNullable<ReturnType<typeof currentPolicy>>,
  scopes: ConsentScope[],
  request: Request,
  prior: GrantRow | null,
  timestamp: number,
  slotExpiresAt?: number,
) {
  const grantId = await ctx.db.insert("consentGrants", {
    ...subject,
    previousGrantId: prior?._id,
    environment: active.environment,
    schemaVersion: 1,
    status: "NOT_STARTED",
    guardianAdultId,
    version: 1,
    updatedAt: timestamp,
  });
  const row = await ctx.db.get(grantId);
  assert(row, "consent_grant_missing", "Consent grant is unavailable");
  assert(
    !prior || validateConsentGrantSuccessor(toGrant(prior), toGrant(row)),
    "consent_successor_denied",
    "Existing consent must reach a terminal state before renewal",
  );
  const attemptId = Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const policy = active.policy;
  const next = await commitTransition(
    ctx,
    row,
    request,
    row.version,
    {
      action: "begin",
      configuration: {
        noticeVersion: policy.noticeVersion,
        termsVersion: policy.termsVersion,
        jurisdictionConfigVersion: policy.jurisdictionConfigVersion,
        scopeVersion: policy.scopeVersion,
        provider: policy.provider,
      },
      scopes,
      attemptId,
      attemptExpiresAt: Math.min(timestamp + attemptTtlMs, slotExpiresAt ?? Infinity),
    },
    policy,
    timestamp,
  );
  return safeProjection(ctx, next, timestamp);
}

type VersionedRequest = {
  grantId: Id<"consentGrants">;
  expectedVersion: number;
  requestId: string;
};

/** `recentAuthProof` itself is excluded from the proof's command payload. */
function renewRecentAuthentication(
  args: Required<ConsentTarget> &
    ConsentAttemptRequest &
    VersionedRequest & { confirmSupersession: boolean },
): RecentAuthenticationBinding {
  return {
    action: "consentOps:renew",
    payload: {
      familyId: args.familyId,
      requestId: args.requestId,
      profileId: args.profileId,
      grantId: args.grantId,
      expectedVersion: args.expectedVersion,
      noticeVersion: args.noticeVersion,
      privacyPolicyVersion: args.privacyPolicyVersion,
      termsVersion: args.termsVersion,
      scopes: args.scopes,
      confirmSupersession: args.confirmSupersession,
    },
    proof: args.recentAuthProof,
  };
}

export async function renewConsent(
  ctx: MutationCtx,
  args: Required<ConsentTarget> &
    ConsentAttemptRequest &
    VersionedRequest & {
      confirmSupersession: boolean;
    },
  timestamp: number,
) {
  const { user, family } = await requireWriteTarget(
    ctx,
    args,
    timestamp,
    renewRecentAuthentication(args),
  );
  const subject = { familyId: family._id, profileId: args.profileId };
  requireCurrentNoticeVersions(args);
  const active = currentPolicy(family);
  assert(active, "consent_provider_unavailable", "Consent verification is unavailable");
  const scopes = [...args.scopes].sort();
  const request = await requestFor(
    subject,
    args.requestId,
    {
      action: "renew",
      grantId: args.grantId,
      expectedVersion: args.expectedVersion,
      noticeVersion: args.noticeVersion,
      privacyPolicyVersion: args.privacyPolicyVersion,
      termsVersion: args.termsVersion,
      scopes,
      confirmSupersession: args.confirmSupersession,
    },
    user._id,
  );
  const replay = await findReceipt(ctx, request);
  if (replay) return safeProjection(ctx, replay, timestamp);

  let prior = await findCurrent(ctx, subject);
  assert(
    prior?._id === args.grantId && prior.version === args.expectedVersion,
    "consent_grant_stale",
    "Consent grant is no longer current",
  );
  let transition: Command | undefined;
  if (hasElapsed(prior, timestamp)) {
    transition = { action: "expire" };
  } else if (prior.status === "VERIFIED") {
    const existingScopes = prior.scopes;
    const scopeChanged =
      scopes.length !== existingScopes.length ||
      scopes.some((scope) => !existingScopes.includes(scope));
    assert(
      !scopeChanged || args.confirmSupersession,
      "consent_supersession_confirmation_required",
      "A change to active consent requires explicit confirmation",
    );
    transition = scopeChanged
      ? { action: "supersede", scopeChange: { scopes, confirmed: true } }
      : { action: "supersede" };
  }
  if (transition) {
    // The command receipt belongs to the successor. The predecessor transition shares its transaction.
    prior = await commitTransition(
      ctx,
      prior,
      request,
      args.expectedVersion,
      transition,
      active.policy,
      timestamp,
      false,
    );
  }
  return startConsentAttempt(ctx, subject, user._id, active, scopes, request, prior, timestamp);
}

async function requireCurrentGrant(ctx: Context, grantId: Id<"consentGrants">, subject?: Subject) {
  const row = await ctx.db.get(grantId);
  assert(row, "consent_grant_missing", "Consent grant is unavailable");
  const current = await findCurrent(ctx, subject ?? subjectOf(row));
  assert(current?._id === row._id, "consent_grant_stale", "Consent grant is no longer current");
  return row;
}

/** `recentAuthProof` itself is excluded from the proof's command payload. */
function withdrawRecentAuthentication(
  args: ConsentTarget & VersionedRequest & RecentAuthRequest,
): RecentAuthenticationBinding {
  return {
    action: "consentOps:withdraw",
    payload: {
      familyId: args.familyId,
      requestId: args.requestId,
      ...(args.profileId === undefined ? {} : { profileId: args.profileId }),
      grantId: args.grantId,
      expectedVersion: args.expectedVersion,
    },
    proof: args.recentAuthProof,
  };
}

export async function withdrawConsent(
  ctx: MutationCtx,
  args: ConsentTarget & VersionedRequest & RecentAuthRequest,
  timestamp: number,
) {
  const { user, family, subject } = await requireWriteTarget(
    ctx,
    args,
    timestamp,
    withdrawRecentAuthentication(args),
  );
  assert(subject, "consent_subject_unavailable", "Consent subject is unavailable");
  const request = await requestFor(
    subject,
    args.requestId,
    { action: "withdraw", grantId: args.grantId, expectedVersion: args.expectedVersion },
    user._id,
  );
  const replay = await findReceipt(ctx, request);
  if (replay) return safeProjection(ctx, replay, timestamp);
  const row = await requireCurrentGrant(ctx, args.grantId, subject);
  const next = await commitTransition(
    ctx,
    row,
    request,
    args.expectedVersion,
    { action: "withdraw", guardianAdultId: user._id },
    authorityLossPolicy(row, family),
    timestamp,
  );
  return safeProjection(ctx, next, timestamp);
}

type ProviderOutcome =
  { status: "verified"; evidenceRef: string; expiresAt: number | null } | { status: "rejected" };

export async function applyConsentProviderOutcome(
  ctx: MutationCtx,
  args: VersionedRequest & { attemptId: string; providerId: string; outcome: ProviderOutcome },
  timestamp: number,
) {
  const row = await ctx.db.get(args.grantId);
  assert(row, "consent_grant_missing", "Consent grant is unavailable");
  const request = await requestFor(subjectOf(row), args.requestId, {
    action: "providerOutcome",
    ...args,
  });
  const replay = await findReceipt(ctx, request);
  if (replay) return safeProjection(ctx, replay, timestamp);
  await requireCurrentGrant(ctx, args.grantId);
  const family = await requireGuardianSubject(ctx, row, timestamp);
  const active = currentPolicy(family);
  assert(
    active &&
      row.environment === active.environment &&
      args.providerId === active.policy.provider.providerId,
    "consent_provider_unavailable",
    "Consent verification is unavailable",
  );
  const { outcome, attemptId } = args;
  let command: Command = { action: "reject", attemptId };
  if (outcome.status === "verified") {
    assert(
      /^[A-Za-z0-9_-]{1,128}$/.test(outcome.evidenceRef),
      "consent_evidence_invalid",
      "Invalid consent evidence reference",
    );
    const existingEvidence = await ctx.db
      .query("consentGrants")
      .withIndex("by_environment_evidence_ref", (q) =>
        q.eq("environment", row.environment).eq("evidenceRef", outcome.evidenceRef),
      )
      .first();
    assert(
      !existingEvidence,
      "consent_evidence_replayed",
      "Consent evidence has already been used",
    );
    command = {
      action: "verify",
      attemptId,
      evidenceRef: outcome.evidenceRef,
      expiresAt: outcome.expiresAt,
    };
  }
  const next = await commitTransition(
    ctx,
    row,
    request,
    args.expectedVersion,
    command,
    active.policy,
    timestamp,
  );
  return safeProjection(ctx, next, timestamp);
}

export async function reconcileConsent(
  ctx: MutationCtx,
  args: VersionedRequest,
  timestamp: number,
) {
  const row = await ctx.db.get(args.grantId);
  assert(row, "consent_grant_missing", "Consent grant is unavailable");
  const request = await requestFor(subjectOf(row), args.requestId, {
    action: "reconcile",
    ...args,
  });
  const replay = await findReceipt(ctx, request);
  if (replay) return safeProjection(ctx, replay, timestamp);
  await requireCurrentGrant(ctx, args.grantId);
  const family = await ctx.db.get(row.familyId);
  assert(family, "family_missing", "Family is unavailable");
  const policy = authorityLossPolicy(row, family);
  const expired =
    row.status === "PENDING" ||
    (row.status === "VERIFIED" && row.expiresAt !== null && timestamp >= row.expiresAt);
  const next = await commitTransition(
    ctx,
    row,
    request,
    args.expectedVersion,
    { action: expired ? "expire" : "supersede" },
    policy,
    timestamp,
  );
  return safeProjection(ctx, next, timestamp);
}

/**
 * Deadline guard for an internally scheduled job or the bounded cron recovery. The stored row is
 * authoritative: a renewed, revoked, superseded, rebound, or otherwise re-versioned grant makes
 * the job stale and this handler a no-op. Only the existing expiry transition and its authority
 * loss cascade run, and only once the actual finite deadline has passed.
 */
export async function expireVerifiedGrantAtDeadline(
  ctx: MutationCtx,
  args: ConsentExpiryArgs,
  timestamp: number,
) {
  const row = await ctx.db.get(args.grantId);
  if (
    !row ||
    row.status !== "VERIFIED" ||
    row.expiresAt === null ||
    row.version !== args.expectedVersion ||
    row.expiresAt !== args.expectedExpiresAt ||
    timestamp < row.expiresAt
  ) {
    return false;
  }
  const current = await findCurrent(ctx, subjectOf(row));
  if (current?._id !== row._id) return false;
  const family = await ctx.db.get(row.familyId);
  if (!family) return false;
  const request = await requestFor(subjectOf(row), `expiry_${row._id}_${row.version}`, {
    action: "expire",
    grantId: row._id,
    expectedVersion: row.version,
    expiresAt: row.expiresAt,
  });
  await commitTransition(
    ctx,
    row,
    request,
    row.version,
    { action: "expire" },
    authorityLossPolicy(row, family),
    timestamp,
  );
  return true;
}
