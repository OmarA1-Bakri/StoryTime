import {
  DEFAULT_INVITATION_TTL_MS,
  FAMILY_ACCESS_POLICY_VERSION,
  FAMILY_MEMBER_SCHEMA_VERSION,
  FAMILY_MEMBERSHIP_MIGRATION_VERSION,
  FAMILY_PROFILE_ASSIGNMENT_SCHEMA_VERSION,
  FAMILY_TENANT_MIGRATION_VERSION,
  INVITATION_POLICY_VERSION,
  INVITATION_ROLE,
  INVITATION_SCHEMA_VERSION,
  authorizeFamilyCapability,
  createInvitationExpiry,
  decideInvitationAction,
  familyMemberPolicyMetadataSchema,
  familyProfileAssignmentMetadataSchema,
  familyTenantMetadataSchema,
  invitationStatusSchema,
  planInvitationAcceptanceMembership,
  type InvitationStatus,
  type InvitationTransitionDecision,
} from "@storytime/validators";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAuthenticatedUser, requireProfileCapability } from "../guards";
import { assert, DomainError } from "./errors";
import { requireCanonicalOwnerMembership } from "./familyMembership";
import { now as serverNow } from "./time";

/**
 * Server-authoritative ST-104 invitation transactions.
 *
 * Invariants enforced here:
 * - raw tokens never touch the database, audit rows, or error messages;
 * - only the SHA-256 hash of a 256-bit server-generated token is stored;
 * - privileged actions require server-verified recent authentication;
 * - acceptance creates at most one canonical membership and one canonical profile assignment;
 * - legacy `accessGrants` are never written or mutated by this lifecycle;
 * - pending invitation revocation is distinct from membership revocation.
 */

export const INVITATION_EXPIRY_BATCH_SIZE = 100;
export const INVITATION_TOKEN_BYTES = 32;
export const INVITATION_TOKEN_HEX_LENGTH = INVITATION_TOKEN_BYTES * 2;

const HEX_DIGITS = "0123456789abcdef";
const INVITATION_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const pendingInvitationScanLimit = 200;

export type InvitationTransactionOptions = {
  /** Server-supplied clock for deterministic tests. Never accepted from a client argument. */
  nowMs?: number;
  /**
   * Set by the command boundary after consuming a trusted proof.
   */
  recentAuthenticationVerified?: boolean;
};

type InvitationRecord = Doc<"invitations">;

function invitationEnvironment(): InvitationRecord["environment"] {
  const environment = process.env.APP_ENV;
  return environment === "development" || environment === "test" ? environment : undefined;
}

export type PendingInvitationProjection = {
  invitationId: string;
  profileId: string;
  invitedUserId: string;
  invitedByUserId: string;
  role: "approved_adult";
  status: "pending";
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  version: number;
};

export type CreateInvitationResult = {
  invitationId: Id<"invitations">;
  status: "pending";
  expiresAt: number;
  token: string;
};

export type AcceptInvitationResult = {
  invitationId: string;
  status: "accepted";
  membershipId: string;
  assignmentId: string;
};

export type DeclineInvitationResult = {
  invitationId: string;
  status: "declined";
};

export type RevokeInvitationResult = {
  invitationId: Id<"invitations">;
  status: "revoked";
};

export type ResendInvitationResult = {
  invitationId: Id<"invitations">;
  replacedInvitationId: Id<"invitations">;
  status: "pending";
  expiresAt: number;
  token: string;
};

export type ReconcileExpiredResult = {
  expiredCount: number;
};

type AuditAction =
  | "invitation.created"
  | "invitation.accepted"
  | "invitation.declined"
  | "invitation.revoked"
  | "invitation.expired"
  | "invitation.superseded"
  | "invitation.resent";

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += HEX_DIGITS[(byte >> 4) & 0x0f];
    hex += HEX_DIGITS[byte & 0x0f];
  }
  return hex;
}

/** 256 bits of server-side entropy, encoded as lowercase hex. */
function generateInvitationToken(): string {
  const bytes = new Uint8Array(INVITATION_TOKEN_BYTES);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/** Only this digest is persisted. The raw token is returned once and never stored. */
export async function hashInvitationToken(rawToken: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawToken));
  return bytesToHex(new Uint8Array(digest));
}

function normalizeInvitationToken(rawToken: unknown): string {
  assert(typeof rawToken === "string", "invitation_token_invalid", "Invitation token is invalid");
  const token = rawToken.trim().toLowerCase();
  assert(
    INVITATION_TOKEN_PATTERN.test(token),
    "invitation_token_invalid",
    "Invitation token is invalid",
  );
  return token;
}

function resolveNow(options: InvitationTransactionOptions): number {
  const nowMs = options.nowMs ?? serverNow();
  assert(
    Number.isSafeInteger(nowMs) && nowMs >= 0,
    "invitation_record_invalid",
    "Invitation clock is invalid",
  );
  return nowMs;
}

function isTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function parseInvitationRecord(
  row: InvitationRecord | null | undefined,
): InvitationRecord | null {
  if (
    !row ||
    row.role !== INVITATION_ROLE ||
    !invitationStatusSchema.safeParse(row.status).success ||
    typeof row.tokenHash !== "string" ||
    !INVITATION_TOKEN_PATTERN.test(row.tokenHash) ||
    !isTimestamp(row.expiresAt) ||
    !isTimestamp(row.createdAt) ||
    !isTimestamp(row.updatedAt) ||
    row.schemaVersion !== INVITATION_SCHEMA_VERSION ||
    row.policyVersion !== INVITATION_POLICY_VERSION ||
    !Number.isSafeInteger(row.version) ||
    row.version < 1
  ) {
    return null;
  }
  return row;
}

function requireInvitationRecord(row: InvitationRecord | null | undefined): InvitationRecord {
  const invitation = parseInvitationRecord(row);
  assert(invitation, "invitation_record_invalid", "Invitation record is invalid");
  return invitation;
}

function invitationDenialCode(decision: InvitationTransitionDecision): string {
  if (!decision.ok) {
    switch (decision.reason) {
      case "invalid_time":
      case "invalid_action":
      case "invalid_status":
      case "invitation_not_expired":
        return "invitation_record_invalid";
      case "recipient_required":
      case "recipient_mismatch":
        return "invitation_recipient_mismatch";
      default:
        return decision.reason;
    }
  }
  return "invitation_record_invalid";
}

function throwInvitationDenial(decision: InvitationTransitionDecision): never {
  throw new DomainError(invitationDenialCode(decision), "Invitation action is denied");
}

export async function writeInvitationAudit(
  ctx: MutationCtx,
  invitation: InvitationRecord,
  action: AuditAction,
  status: InvitationStatus,
  nowMs: number,
  actorUserId?: Id<"users">,
) {
  await ctx.db.insert("auditLogs", {
    ...(actorUserId ? { actorUserId } : {}),
    action,
    targetType: "invitation",
    targetId: invitation._id,
    metadata: { role: INVITATION_ROLE, status },
    createdAt: nowMs,
  });
}

/**
 * Same-mutation compare-and-set: the record must still be in the expected state and version
 * before the transition is written. Convex mutations are serializable, so this denies a stale
 * or duplicate transition rather than overwriting it.
 */
async function applyInvitationTransition(
  ctx: MutationCtx,
  invitation: InvitationRecord,
  expectedStatus: InvitationStatus,
  patch: Partial<InvitationRecord>,
) {
  const currentRow = await ctx.db.get(invitation._id);
  const current = requireInvitationRecord(currentRow);
  assert(
    current.status === expectedStatus && current.version === invitation.version,
    "invitation_version_invalid",
    "Invitation state changed before the transition committed",
  );
  await ctx.db.patch(invitation._id, { ...patch, version: current.version + 1 });
}

async function loadInvitationTenancy(ctx: MutationCtx, invitation: InvitationRecord) {
  const profile = await ctx.db.get(invitation.profileId);
  assert(
    profile &&
      profile.familyId &&
      profile.status === "active" &&
      profile.tenantMigrationVersion === FAMILY_TENANT_MIGRATION_VERSION,
    "profile_unavailable",
    "Invitation profile is unavailable",
  );
  assert(
    profile.familyId === invitation.familyId,
    "invitation_tenancy_invalid",
    "Invitation profile does not belong to the invitation family",
  );
  const family = await ctx.db.get(invitation.familyId);
  assert(family && family.status === "active", "family_missing", "Invitation family is missing");
  assert(
    familyTenantMetadataSchema.safeParse(family).success,
    "invitation_tenancy_invalid",
    "Invitation family is unsupported",
  );
  assert(
    profile.ownerUserId === family.ownerUserId,
    "profile_tenant_mismatch",
    "Invitation profile does not belong to the family owner",
  );
  await requireCanonicalOwnerMembership(ctx, family);
  return { profile, family };
}

/**
 * Rechecks that the inviter still holds invitation authority for this profile. Recent
 * authentication belongs to the adult performing a privileged action, so it is not re-applied to
 * the historical inviter here; role, delegation, assignment, and tenancy are re-applied.
 */
async function requireInviterAuthority(
  ctx: QueryCtx | MutationCtx,
  invitation: InvitationRecord,
  family: Doc<"families">,
) {
  const inviter = await ctx.db.get(invitation.invitedByUserId);
  assert(
    inviter &&
      inviter.status === "active" &&
      inviter.identityStatus !== "disabled" &&
      inviter.identityStatus !== "deleted",
    "invitation_inviter_authority_invalid",
    "Invitation issuer is no longer active",
  );

  const memberships = await ctx.db
    .query("familyMembers")
    .withIndex("by_family_adult", (q) =>
      q.eq("familyId", invitation.familyId).eq("adultUserId", invitation.invitedByUserId),
    )
    .take(2);
  assert(
    memberships.length === 1,
    "invitation_inviter_authority_invalid",
    "Invitation issuer membership is not canonical",
  );
  const membership = memberships[0];
  const parsed = familyMemberPolicyMetadataSchema.safeParse(membership);
  assert(
    parsed.success,
    "invitation_inviter_authority_invalid",
    "Invitation issuer membership is unsupported",
  );

  if (parsed.data.role === "owner") {
    assert(
      invitation.invitedByUserId === family.ownerUserId && parsed.data.status === "active",
      "invitation_inviter_authority_invalid",
      "Invitation issuer is not the active family owner",
    );
    return;
  }

  const assignments = await ctx.db
    .query("familyProfileAssignments")
    .withIndex("by_profile_member", (q) =>
      q.eq("profileId", invitation.profileId).eq("memberId", membership._id),
    )
    .take(2);
  assert(
    assignments.length <= 1,
    "invitation_assignment_conflict",
    "Invitation issuer profile assignment is not canonical",
  );
  const assignment = assignments[0];
  const profileAssigned =
    familyProfileAssignmentMetadataSchema.safeParse(assignment).success &&
    assignment?.status === "active" &&
    assignment.familyId === invitation.familyId &&
    assignment.profileId === invitation.profileId &&
    assignment.memberId === membership._id;

  const decision = authorizeFamilyCapability({
    role: parsed.data.role,
    status: parsed.data.status,
    capability: "invites:create",
    profileAssigned,
    delegatedInvite: parsed.data.canInviteApprovedAdults,
    recentAuthenticationVerified: true,
  });
  assert(
    decision.allowed,
    "invitation_inviter_authority_invalid",
    "Invitation issuer no longer has invitation authority",
  );
}

async function requireInvitationByTokenHash(ctx: MutationCtx, tokenHash: string) {
  const matches = await ctx.db
    .query("invitations")
    .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
    .take(2);
  assert(matches.length === 1, "invitation_token_invalid", "Invitation token is invalid");
  return requireInvitationRecord(matches[0]);
}

async function requireRecipientInvitation(
  ctx: MutationCtx,
  token: string,
  recipientId: Id<"users">,
) {
  const tokenHash = await hashInvitationToken(normalizeInvitationToken(token));
  const invitation = await requireInvitationByTokenHash(ctx, tokenHash);
  assert(
    invitation.invitedUserId === recipientId,
    "invitation_recipient_mismatch",
    "Invitation action is denied",
  );
  return invitation;
}

export async function requireInvitationById(
  ctx: MutationCtx | QueryCtx,
  invitationId: Id<"invitations">,
) {
  const row = await ctx.db.get(invitationId);
  assert(row, "invitation_not_found", "Invitation was not found");
  return requireInvitationRecord(row);
}

async function resolveAcceptanceMembership(
  ctx: MutationCtx,
  invitation: InvitationRecord,
  recipientUserId: Id<"users">,
  nowMs: number,
) {
  const memberships = await ctx.db
    .query("familyMembers")
    .withIndex("by_family_adult", (q) =>
      q.eq("familyId", invitation.familyId).eq("adultUserId", recipientUserId),
    )
    .take(2);
  assert(
    memberships.length <= 1,
    "invitation_membership_conflict",
    "Recipient membership is not canonical",
  );
  const existing = memberships[0];
  const plan = planInvitationAcceptanceMembership(
    existing ? { role: existing.role, status: existing.status } : null,
  );
  if (plan.action === "deny") {
    throw new DomainError(
      plan.reason === "membership_revoked"
        ? "invitation_membership_revoked"
        : "invitation_record_invalid",
      "Recipient membership cannot be created from this invitation",
    );
  }
  if (plan.action === "preserve") {
    const parsed = familyMemberPolicyMetadataSchema.safeParse(existing);
    assert(
      parsed.success && parsed.data.status === "active",
      "invitation_membership_conflict",
      "Recipient membership is not supported",
    );
    return existing._id;
  }

  const membershipId = await ctx.db.insert("familyMembers", {
    familyId: invitation.familyId,
    adultUserId: recipientUserId,
    role: "approved_adult",
    status: "active",
    canInviteApprovedAdults: false,
    schemaVersion: FAMILY_MEMBER_SCHEMA_VERSION,
    policyVersion: FAMILY_ACCESS_POLICY_VERSION,
    migrationVersion: FAMILY_MEMBERSHIP_MIGRATION_VERSION,
    source: "accepted_invitation",
    createdByUserId: invitation.invitedByUserId,
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  return membershipId;
}

async function resolveAcceptanceAssignment(
  ctx: MutationCtx,
  invitation: InvitationRecord,
  memberId: Id<"familyMembers">,
  nowMs: number,
) {
  const assignments = await ctx.db
    .query("familyProfileAssignments")
    .withIndex("by_profile_member", (q) =>
      q.eq("profileId", invitation.profileId).eq("memberId", memberId),
    )
    .take(2);
  assert(
    assignments.length <= 1,
    "invitation_assignment_conflict",
    "Recipient profile assignment is not canonical",
  );
  const existing = assignments[0];
  if (existing) {
    assert(
      familyProfileAssignmentMetadataSchema.safeParse(existing).success &&
        existing.familyId === invitation.familyId &&
        existing.profileId === invitation.profileId &&
        existing.memberId === memberId &&
        existing.status === "active",
      "invitation_assignment_conflict",
      "Recipient profile assignment is not usable",
    );
    return existing._id;
  }
  return await ctx.db.insert("familyProfileAssignments", {
    familyId: invitation.familyId,
    profileId: invitation.profileId,
    memberId,
    status: "active",
    replayPermitted: false,
    schemaVersion: FAMILY_PROFILE_ASSIGNMENT_SCHEMA_VERSION,
    source: "accepted_invitation",
    createdByUserId: invitation.invitedByUserId,
    createdAt: nowMs,
    updatedAt: nowMs,
  });
}

async function requireActiveInvitationRecipient(
  ctx: QueryCtx | MutationCtx,
  invitedUserId: Id<"users">,
) {
  const recipient = await ctx.db.get(invitedUserId);
  assert(recipient, "invitation_recipient_missing", "Invited adult was not found");
  assert(
    typeof recipient.authSubject === "string" && recipient.authSubject.length > 0,
    "invitation_recipient_not_internal",
    "Invited adult is not bound to an internal identity",
  );
  assert(
    recipient.status === "active" &&
      recipient.identityStatus !== "disabled" &&
      recipient.identityStatus !== "deleted",
    "invitation_recipient_inactive",
    "Invited adult is not active",
  );
}

async function readUnrevokedLegacyGrant(
  ctx: MutationCtx,
  profileId: Id<"profiles">,
  invitedUserId: Id<"users">,
) {
  const grants = await ctx.db
    .query("accessGrants")
    .withIndex("by_profile_adult", (q) =>
      q.eq("profileId", profileId).eq("adultUserId", invitedUserId),
    )
    .take(2);
  assert(
    grants.length <= 1,
    "invitation_grant_conflict",
    "Recipient legacy grant is not canonical",
  );
  const grant = grants[0];
  assert(
    grant?.status !== "revoked",
    "invitation_grant_revoked",
    "A revoked legacy grant cannot be resurrected",
  );
  return grant;
}

/**
 * Creates one pending invitation for an active internal adult. A duplicate pending invitation for
 * the same profile/recipient is rejected without a second write (idempotent retries never fan out).
 */
export async function createInvitationForProfile(
  ctx: MutationCtx,
  args: { profileId: Id<"profiles">; invitedUserId: Id<"users"> },
  options: InvitationTransactionOptions = {},
): Promise<CreateInvitationResult> {
  const nowMs = resolveNow(options);
  const { user, profile, family } = await requireProfileCapability(
    ctx,
    args.profileId,
    "invites:create",
    { recentAuthenticationVerified: options.recentAuthenticationVerified === true },
  );

  assert(
    args.invitedUserId !== user._id,
    "invitation_recipient_self",
    "An adult cannot invite themselves",
  );

  await requireActiveInvitationRecipient(ctx, args.invitedUserId);

  const memberships = await ctx.db
    .query("familyMembers")
    .withIndex("by_family_adult", (q) =>
      q.eq("familyId", family._id).eq("adultUserId", args.invitedUserId),
    )
    .take(2);
  assert(
    memberships.length <= 1,
    "invitation_membership_conflict",
    "Recipient membership is not canonical",
  );
  if (memberships[0]) {
    assert(
      memberships[0].status !== "revoked",
      "invitation_membership_revoked",
      "A revoked membership cannot be re-invited",
    );
    throw new DomainError(
      "invitation_recipient_already_member",
      "Invited adult already belongs to the family",
    );
  }

  const legacyGrant = await readUnrevokedLegacyGrant(ctx, args.profileId, args.invitedUserId);
  if (legacyGrant?.status === "active") {
    throw new DomainError(
      "invitation_recipient_already_member",
      "Invited adult already belongs to the profile",
    );
  }
  if (legacyGrant?.status === "invited") {
    throw new DomainError(
      "invitation_already_pending",
      "A legacy pending invitation already exists for this profile",
    );
  }

  const pending = await ctx.db
    .query("invitations")
    .withIndex("by_profile_invited_user_status", (q) =>
      q
        .eq("profileId", args.profileId)
        .eq("invitedUserId", args.invitedUserId)
        .eq("status", "pending"),
    )
    .take(2);
  assert(
    pending.length === 0,
    "invitation_already_pending",
    "A pending invitation already exists for this profile and adult",
  );

  const token = generateInvitationToken();
  const tokenHash = await hashInvitationToken(token);
  const expiresAt = createInvitationExpiry(nowMs, DEFAULT_INVITATION_TTL_MS);
  const environment = invitationEnvironment();
  const invitationId = await ctx.db.insert("invitations", {
    ...(environment === undefined ? {} : { environment }),
    familyId: family._id,
    profileId: profile._id,
    invitedUserId: args.invitedUserId,
    invitedByUserId: user._id,
    role: INVITATION_ROLE,
    status: "pending",
    tokenHash,
    expiresAt,
    schemaVersion: INVITATION_SCHEMA_VERSION,
    policyVersion: INVITATION_POLICY_VERSION,
    version: 1,
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  const invitation = requireInvitationRecord(await ctx.db.get(invitationId));
  await writeInvitationAudit(ctx, invitation, "invitation.created", "pending", nowMs, user._id);
  return { invitationId, status: "pending", expiresAt, token };
}

/**
 * Redeems one pending invitation for the authenticated recipient. The inviter's authority,
 * family/profile tenancy, membership state, and profile assignment are re-checked before exactly
 * one canonical membership and one canonical profile assignment are committed.
 */
export async function acceptInvitationByToken(
  ctx: MutationCtx,
  args: { token: string },
  options: InvitationTransactionOptions = {},
): Promise<AcceptInvitationResult> {
  const nowMs = resolveNow(options);
  const recipient = await requireAuthenticatedUser(ctx);
  const invitation = await requireRecipientInvitation(ctx, args.token, recipient._id);

  const { family } = await loadInvitationTenancy(ctx, invitation);
  const decision = decideInvitationAction({
    status: invitation.status,
    expiresAt: invitation.expiresAt,
    now: nowMs,
    action: "accept",
    invitedUserId: invitation.invitedUserId,
    authenticatedUserId: recipient._id,
  });
  if (!decision.ok) throwInvitationDenial(decision);

  await requireInviterAuthority(ctx, invitation, family);
  await readUnrevokedLegacyGrant(ctx, invitation.profileId, recipient._id);

  const membershipId = await resolveAcceptanceMembership(ctx, invitation, recipient._id, nowMs);
  const assignmentId = await resolveAcceptanceAssignment(ctx, invitation, membershipId, nowMs);
  await applyInvitationTransition(ctx, invitation, "pending", {
    status: decision.to,
    acceptedAt: nowMs,
    acceptedMembershipId: membershipId,
    acceptedAssignmentId: assignmentId,
    updatedAt: nowMs,
  });
  await writeInvitationAudit(
    ctx,
    invitation,
    "invitation.accepted",
    "accepted",
    nowMs,
    recipient._id,
  );
  return {
    invitationId: invitation._id,
    status: "accepted",
    membershipId,
    assignmentId,
  };
}

export async function declineInvitationByToken(
  ctx: MutationCtx,
  args: { token: string },
  options: InvitationTransactionOptions = {},
): Promise<DeclineInvitationResult> {
  const nowMs = resolveNow(options);
  const recipient = await requireAuthenticatedUser(ctx);
  const invitation = await requireRecipientInvitation(ctx, args.token, recipient._id);

  const { family } = await loadInvitationTenancy(ctx, invitation);
  const decision = decideInvitationAction({
    status: invitation.status,
    expiresAt: invitation.expiresAt,
    now: nowMs,
    action: "decline",
    invitedUserId: invitation.invitedUserId,
    authenticatedUserId: recipient._id,
  });
  if (!decision.ok) throwInvitationDenial(decision);

  await requireInviterAuthority(ctx, invitation, family);
  await applyInvitationTransition(ctx, invitation, "pending", {
    status: decision.to,
    declinedAt: nowMs,
    updatedAt: nowMs,
  });
  await writeInvitationAudit(
    ctx,
    invitation,
    "invitation.declined",
    "declined",
    nowMs,
    recipient._id,
  );
  return { invitationId: invitation._id, status: "declined" };
}

export async function requireInvitationManager(
  ctx: MutationCtx | QueryCtx,
  invitation: InvitationRecord,
  options: InvitationTransactionOptions,
) {
  const { user, family, member } = await requireProfileCapability(
    ctx,
    invitation.profileId,
    "invites:create",
    { recentAuthenticationVerified: options.recentAuthenticationVerified === true },
  );
  assert(
    invitation.familyId === family._id,
    "invitation_tenancy_invalid",
    "Invitation does not belong to the authorized family",
  );
  assert(
    member.role === "owner" || invitation.invitedByUserId === user._id,
    "invitation_manage_denied",
    "A guardian can manage only their own invitations",
  );
  return { user, family };
}

/**
 * Revokes a pending invitation only. Accepted membership revocation is a separate cascade and is
 * never triggered by this command.
 */
export async function revokeInvitationById(
  ctx: MutationCtx,
  args: { invitationId: Id<"invitations"> },
  options: InvitationTransactionOptions = {},
): Promise<RevokeInvitationResult> {
  const nowMs = resolveNow(options);
  const invitation = await requireInvitationById(ctx, args.invitationId);
  const { user } = await requireInvitationManager(ctx, invitation, options);

  const decision = decideInvitationAction({
    status: invitation.status,
    expiresAt: invitation.expiresAt,
    now: nowMs,
    action: "revoke",
    invitedUserId: invitation.invitedUserId,
  });
  if (!decision.ok) throwInvitationDenial(decision);

  await applyInvitationTransition(ctx, invitation, "pending", {
    status: decision.to,
    revokedAt: nowMs,
    revokedByUserId: user._id,
    updatedAt: nowMs,
  });
  await writeInvitationAudit(ctx, invitation, "invitation.revoked", "revoked", nowMs, user._id);
  return { invitationId: invitation._id, status: "revoked" };
}

/**
 * Rotates a pending invitation. The old record becomes terminal `superseded` and a brand-new
 * record with a fresh token hash and expiry is inserted; the old token becomes unusable.
 */
export async function resendInvitationById(
  ctx: MutationCtx,
  args: { invitationId: Id<"invitations"> },
  options: InvitationTransactionOptions = {},
): Promise<ResendInvitationResult> {
  const nowMs = resolveNow(options);
  const invitation = await requireInvitationById(ctx, args.invitationId);
  const { user } = await requireInvitationManager(ctx, invitation, options);

  const decision = decideInvitationAction({
    status: invitation.status,
    expiresAt: invitation.expiresAt,
    now: nowMs,
    action: "resend",
    invitedUserId: invitation.invitedUserId,
  });
  if (!decision.ok) throwInvitationDenial(decision);

  const environment = invitationEnvironment();
  assert(
    invitation.environment === undefined || invitation.environment === environment,
    "invitation_record_invalid",
    "Invitation belongs to a different deployment scope",
  );
  await requireActiveInvitationRecipient(ctx, invitation.invitedUserId);
  await readUnrevokedLegacyGrant(ctx, invitation.profileId, invitation.invitedUserId);

  const token = generateInvitationToken();
  const tokenHash = await hashInvitationToken(token);
  const expiresAt = createInvitationExpiry(nowMs, DEFAULT_INVITATION_TTL_MS);
  const replacementId = await ctx.db.insert("invitations", {
    ...(environment === undefined ? {} : { environment }),
    familyId: invitation.familyId,
    profileId: invitation.profileId,
    invitedUserId: invitation.invitedUserId,
    invitedByUserId: user._id,
    role: INVITATION_ROLE,
    status: "pending",
    tokenHash,
    expiresAt,
    schemaVersion: INVITATION_SCHEMA_VERSION,
    policyVersion: INVITATION_POLICY_VERSION,
    version: 1,
    replacedInvitationId: invitation._id,
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  const replacement = requireInvitationRecord(await ctx.db.get(replacementId));

  await applyInvitationTransition(ctx, invitation, "pending", {
    status: "superseded",
    supersededAt: nowMs,
    replacementInvitationId: replacement._id,
    updatedAt: nowMs,
  });
  await writeInvitationAudit(
    ctx,
    invitation,
    "invitation.superseded",
    "superseded",
    nowMs,
    user._id,
  );
  await writeInvitationAudit(ctx, replacement, "invitation.resent", "pending", nowMs, user._id);
  return {
    invitationId: replacement._id,
    replacedInvitationId: invitation._id,
    status: "pending",
    expiresAt,
    token,
  };
}

/**
 * Safe pending-invitation read. The owner can see invitations from any current issuer; a
 * delegated guardian can see their own. Both participants must still be active.
 */
export async function listPendingInvitationsForProfile(
  ctx: QueryCtx,
  args: { profileId: Id<"profiles"> },
): Promise<PendingInvitationProjection[]> {
  const { user, member, family } = await requireProfileCapability(
    ctx,
    args.profileId,
    "profiles:view",
  );
  if (member.role !== "owner") {
    assert(
      member.role === "guardian",
      "capability_denied",
      "Only the owner or a delegated guardian can list pending invitations",
    );
    assert(
      member.canInviteApprovedAdults,
      "invite_delegation_required",
      "Guardian invitation delegation is required",
    );
  }

  const rows = await ctx.db
    .query("invitations")
    .withIndex("by_profile_status", (q) =>
      q.eq("profileId", args.profileId).eq("status", "pending"),
    )
    .take(pendingInvitationScanLimit);
  const nowMs = serverNow();
  const visible =
    member.role === "owner" ? rows : rows.filter((row) => row.invitedByUserId === user._id);

  const projections = await Promise.all(
    visible.map(async (row): Promise<PendingInvitationProjection | null> => {
      const invitation = requireInvitationRecord(row);
      if (invitation.familyId !== family._id || invitation.expiresAt <= nowMs) return null;
      try {
        await requireActiveInvitationRecipient(ctx, invitation.invitedUserId);
        await requireInviterAuthority(ctx, invitation, family);
      } catch (error) {
        if (error instanceof DomainError) return null;
        throw error;
      }
      return {
        invitationId: invitation._id,
        profileId: invitation.profileId,
        invitedUserId: invitation.invitedUserId,
        invitedByUserId: invitation.invitedByUserId,
        role: INVITATION_ROLE,
        status: "pending",
        expiresAt: invitation.expiresAt,
        createdAt: invitation.createdAt,
        updatedAt: invitation.updatedAt,
        version: invitation.version,
      };
    }),
  );
  return projections.filter((projection) => projection !== null);
}

/**
 * Bounded server-time reconciliation for pending invitations. Invoked by the cron worker; never
 * trusted from a client clock. Records that already moved on are skipped rather than overwritten.
 */
export async function reconcileExpiredInvitations(
  ctx: MutationCtx,
  batchSize: number = INVITATION_EXPIRY_BATCH_SIZE,
): Promise<ReconcileExpiredResult> {
  const nowMs = serverNow();
  const boundedSize = Number.isSafeInteger(batchSize)
    ? Math.min(Math.max(batchSize, 1), INVITATION_EXPIRY_BATCH_SIZE)
    : INVITATION_EXPIRY_BATCH_SIZE;
  const rows = await ctx.db
    .query("invitations")
    .withIndex("by_status_expires", (q) => q.eq("status", "pending").lte("expiresAt", nowMs))
    .take(boundedSize);

  let expiredCount = 0;
  for (const row of rows) {
    const invitation = parseInvitationRecord(row);
    if (!invitation) continue;
    const decision = decideInvitationAction({
      status: invitation.status,
      expiresAt: invitation.expiresAt,
      now: nowMs,
      action: "expire",
      invitedUserId: invitation.invitedUserId,
    });
    if (!decision.ok || decision.to !== "expired") continue;
    const currentRow = await ctx.db.get(invitation._id);
    const current = parseInvitationRecord(currentRow);
    if (!current || current.status !== "pending" || current.version !== invitation.version) {
      continue;
    }
    await ctx.db.patch(invitation._id, {
      status: "expired",
      expiredAt: nowMs,
      updatedAt: nowMs,
      version: current.version + 1,
    });
    await writeInvitationAudit(ctx, invitation, "invitation.expired", "expired", nowMs);
    expiredCount += 1;
  }
  return { expiredCount };
}
