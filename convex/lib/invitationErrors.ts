import { ConvexError } from "convex/values";
import { DomainError } from "./errors";

type PublicInvitationCode =
  | "recent_authentication_required"
  | "invitation_denied"
  | "invitation_unavailable"
  | "invitation_expired"
  | "invitation_already_pending"
  | "invitation_request_conflict"
  | "invitation_version_invalid";

function publicCode(code: string, operation: "manage" | "respond"): PublicInvitationCode | null {
  switch (code) {
    case "recent_authentication_required":
    case "invitation_already_pending":
    case "invitation_request_conflict":
    case "invitation_version_invalid":
      return code;
    case "invitation_expired":
      // The response handlers check the authenticated recipient before evaluating expiry.
      return operation === "respond" ? "invitation_expired" : "invitation_unavailable";
    case "invitation_token_invalid":
    case "invitation_recipient_mismatch":
    case "invitation_recipient_missing":
    case "invitation_recipient_not_internal":
    case "invitation_recipient_inactive":
    case "invitation_recipient_self":
    case "invitation_recipient_already_member":
    case "invitation_terminal":
    case "invitation_inviter_authority_invalid":
    case "invitation_membership_revoked":
    case "invitation_grant_revoked":
      return "invitation_unavailable";
    case "authentication_required":
    case "adult_not_registered":
    case "child_mode_locked":
    case "child_mode_session_unavailable":
    case "capability_denied":
    case "membership_inactive":
    case "membership_missing":
    case "profile_assignment_required":
    case "invite_delegation_required":
    case "invitation_command_invalid":
    case "invitation_manage_denied":
    case "invitation_not_found":
      return "invitation_denied";
    case "family_missing":
    case "profile_unavailable":
    case "profile_tenant_mismatch":
    case "invitation_tenancy_invalid":
    case "invitation_record_invalid":
      return operation === "respond" ? "invitation_unavailable" : "invitation_denied";
    default:
      return null;
  }
}

export async function atPublicInvitationBoundary<T>(
  operation: "manage" | "respond",
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DomainError) {
      const code = publicCode(error.code, operation);
      if (code) throw new ConvexError({ code });
    }
    // Convex forwards application error data. Keep downstream application errors opaque.
    if (error instanceof ConvexError) throw new Error("Invitation mutation failed");
    throw error;
  }
}
