import { z } from "zod";
import {
  familyMemberStatusSchema,
  familyRoleSchema,
  type FamilyMemberStatus,
  type FamilyRole,
} from "./access";

/**
 * Shared, pure invitation lifecycle policy.
 *
 * Persistence owns token generation, hashing, comparison, and audit writes. This module never
 * accepts, derives, or returns token material. Callers must derive the authenticated adult from
 * trusted server context and enforce issuer authority (owner/guardian plus any recent-auth gate)
 * before applying a decision here.
 */
export const INVITATION_SCHEMA_VERSION = 1 as const;
export const INVITATION_POLICY_VERSION = 1 as const;

/** Initial lifetime is seven days; callers may inject a shorter bounded lifetime in code. */
export const DEFAULT_INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const INVITATION_ROLE = "approved_adult" as const;
export const invitationRoleSchema = z.literal(INVITATION_ROLE);
export type InvitationRole = z.infer<typeof invitationRoleSchema>;

export const invitationStatusSchema = z.enum([
  "pending",
  "accepted",
  "declined",
  "revoked",
  "expired",
  "superseded",
]);
export type InvitationStatus = z.infer<typeof invitationStatusSchema>;
export const INVITATION_STATUSES = invitationStatusSchema.options;

/**
 * Terminal states for that invitation record. Resending creates a replacement record; it never
 * reopens a terminal invitation. Membership revocation is a separate cascade handled by
 * `decideAcceptedInvitationMembershipRevocation`, not by an invitation action.
 */
export const INVITATION_TERMINAL_STATUSES = [
  "accepted",
  "declined",
  "revoked",
  "expired",
  "superseded",
] as const satisfies readonly InvitationStatus[];

const terminalInvitationStatuses: ReadonlySet<InvitationStatus> = new Set(
  INVITATION_TERMINAL_STATUSES,
);

export function isTerminalInvitationStatus(status: InvitationStatus): boolean {
  return terminalInvitationStatuses.has(status);
}

export const invitationActionSchema = z.enum(["accept", "decline", "revoke", "resend", "expire"]);
export type InvitationAction = z.infer<typeof invitationActionSchema>;

export type InvitationTransitionInput = {
  status: InvitationStatus;
  /** UTC epoch milliseconds chosen by the persistence layer when the record was created. */
  expiresAt: number;
  /** Server-supplied UTC epoch milliseconds. No ambient clock is read in this module. */
  now: number;
  action: InvitationAction;
  /** Server-resolved target adult for accept/decline recipient binding. */
  invitedUserId: string;
  /** Server-derived authenticated adult; never a client-supplied assertion. */
  authenticatedUserId?: string;
};

export type InvitationDenialReason =
  | "invalid_action"
  | "invalid_status"
  | "invalid_time"
  | "invitation_terminal"
  | "invitation_expired"
  | "invitation_not_expired"
  | "recipient_required"
  | "recipient_mismatch";

export type InvitationTransitionDecision =
  | {
      ok: true;
      action: InvitationAction;
      from: "pending";
      to: Exclude<InvitationStatus, "pending">;
      /** True only for resend: persist a new record/token hash/expiry and mark this one superseded. */
      createReplacement: boolean;
    }
  | {
      ok: false;
      action: InvitationAction;
      reason: InvitationDenialReason;
      /** Pending records past expiry should be reconciled to this state when observed. */
      reconcileTo?: "expired";
    };

function isEpochMs(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function assertIssuedAt(issuedAt: number): void {
  if (!isEpochMs(issuedAt)) {
    throw new Error("issuedAt must be a non-negative safe integer of epoch milliseconds");
  }
}

function assertTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error("ttlMs must be a positive safe integer");
  }
}

function isNonEmptyId(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Returns the UTC epoch-millisecond deadline for a new invitation. The default is seven days and
 * callers may supply a different lifetime at the call site.
 */
export function createInvitationExpiry(
  issuedAt: number,
  ttlMs: number = DEFAULT_INVITATION_TTL_MS,
): number {
  assertIssuedAt(issuedAt);
  assertTtl(ttlMs);
  const expiresAt = issuedAt + ttlMs;
  if (!Number.isSafeInteger(expiresAt)) {
    throw new Error("invitation_expiry_overflow");
  }
  return expiresAt;
}

/** Expiry is inclusive at the deadline: `now >= expiresAt` is expired. */
export function isInvitationExpired(expiresAt: number, now: number): boolean {
  if (!isEpochMs(expiresAt)) {
    throw new Error("expiresAt must be a non-negative safe integer of epoch milliseconds");
  }
  if (!isEpochMs(now)) {
    throw new Error("now must be a non-negative safe integer of epoch milliseconds");
  }
  return now >= expiresAt;
}

/**
 * Evaluates one invitation action. Invalid input fails closed. Pending records at or after their
 * deadline deny non-expiry actions and signal reconciliation to `expired`. accept/decline require
 * the server-derived authenticated adult to be the invited adult. revoke/resend/expire leave issuer
 * authorization and recent-auth enforcement to the caller.
 */
export function decideInvitationAction(
  input: InvitationTransitionInput,
): InvitationTransitionDecision {
  const { action } = input;

  const parsedStatus = invitationStatusSchema.safeParse(input.status);
  if (!parsedStatus.success) {
    return { ok: false, action, reason: "invalid_status" };
  }
  const status = parsedStatus.data;

  if (!isEpochMs(input.now) || !isEpochMs(input.expiresAt)) {
    return { ok: false, action, reason: "invalid_time" };
  }

  if (isTerminalInvitationStatus(status)) {
    return { ok: false, action, reason: "invitation_terminal" };
  }

  const expired = input.now >= input.expiresAt;

  if (action === "expire") {
    return expired
      ? { ok: true, action, from: "pending", to: "expired", createReplacement: false }
      : { ok: false, action, reason: "invitation_not_expired" };
  }

  if (expired) {
    return {
      ok: false,
      action,
      reason: "invitation_expired",
      reconcileTo: "expired",
    };
  }

  if (action === "accept" || action === "decline") {
    if (!isNonEmptyId(input.invitedUserId) || !isNonEmptyId(input.authenticatedUserId)) {
      return { ok: false, action, reason: "recipient_required" };
    }
    if (input.authenticatedUserId !== input.invitedUserId) {
      return { ok: false, action, reason: "recipient_mismatch" };
    }
  }

  switch (action) {
    case "accept":
      return { ok: true, action, from: "pending", to: "accepted", createReplacement: false };
    case "decline":
      return { ok: true, action, from: "pending", to: "declined", createReplacement: false };
    case "revoke":
      return { ok: true, action, from: "pending", to: "revoked", createReplacement: false };
    case "resend":
      return { ok: true, action, from: "pending", to: "superseded", createReplacement: true };
    default:
      return { ok: false, action, reason: "invalid_action" };
  }
}

export type ExistingInvitationMembership = {
  role: FamilyRole;
  status: FamilyMemberStatus;
};

export type InvitationAcceptanceMembershipDecision =
  | {
      action: "create";
      role: InvitationRole;
      /** Accepted adults never receive invite delegation or replay access implicitly. */
      canInviteApprovedAdults: false;
      replayPermitted: false;
    }
  | {
      action: "preserve";
      role: FamilyRole;
    }
  | {
      action: "deny";
      reason: "membership_revoked" | "membership_unrecognized";
    };

const existingInvitationMembershipSchema = z.object({
  role: familyRoleSchema,
  status: familyMemberStatusSchema,
});

/**
 * Plans the membership effect of accepting an invitation. Existing active membership is preserved
 * without downgrade or permission changes; a revoked membership is not silently reactivated. New
 * membership is the least-privilege approved-adult role only.
 */
export function planInvitationAcceptanceMembership(
  existing: ExistingInvitationMembership | null | undefined,
): InvitationAcceptanceMembershipDecision {
  if (existing == null) {
    return {
      action: "create",
      role: INVITATION_ROLE,
      canInviteApprovedAdults: false,
      replayPermitted: false,
    };
  }

  const parsed = existingInvitationMembershipSchema.safeParse(existing);
  if (!parsed.success) {
    return { action: "deny", reason: "membership_unrecognized" };
  }
  if (parsed.data.status !== "active") {
    return { action: "deny", reason: "membership_revoked" };
  }
  return { action: "preserve", role: parsed.data.role };
}

export type InvitationMembershipRevocationDecision =
  | {
      ok: true;
      from: "accepted";
      to: "revoked";
      cascade: "membership_revocation";
    }
  | {
      ok: false;
      reason: "invitation_not_accepted" | "membership_not_revoked";
    };

/**
 * Accepted invitations stay terminal for invitation actions. Revoking the membership that the
 * acceptance created is a separate cascade command, and only applies when that membership is
 * actually revoked.
 */
export function decideAcceptedInvitationMembershipRevocation(input: {
  status: InvitationStatus;
  membershipRevoked: boolean;
}): InvitationMembershipRevocationDecision {
  if (input.status !== "accepted") {
    return { ok: false, reason: "invitation_not_accepted" };
  }
  if (!input.membershipRevoked) {
    return { ok: false, reason: "membership_not_revoked" };
  }
  return {
    ok: true,
    from: "accepted",
    to: "revoked",
    cascade: "membership_revocation",
  };
}
