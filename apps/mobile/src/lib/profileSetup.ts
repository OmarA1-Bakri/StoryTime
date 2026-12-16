import { ConvexError, type GenericId } from "convex/values";

export type FamilyId = GenericId<"families">;
export type ProfileId = GenericId<"profiles">;
export type AgeBand = "6-8" | "9-10";
export type NoticeVersions = {
  noticeVersion: string;
  termsVersion: string;
  privacyPolicyVersion: string;
};
export const consentScopes = [
  "child_session",
  "chapter_capture",
  "submitted_turn_processing",
  "private_replay",
] as const;
export type Consent = {
  grantId: GenericId<"consentGrants"> | null;
  version: number | null;
  status:
    "NOT_STARTED" | "PENDING" | "VERIFIED" | "REJECTED" | "EXPIRED" | "REVOKED" | "SUPERSEDED";
  scopes: (typeof consentScopes)[number][];
  expiresAt: number | null;
  attemptExpiresAt?: number | null;
  authority:
    | { allowed: false }
    | { allowed: true; grantId: GenericId<"consentGrants">; grantVersion: number };
};

export const firstProfileScopes = ["child_session"] as const;
export const displayNameMaxLength = 40;

export function normalizeDisplayName(value: string) {
  const name = value.trim();
  if (!name || name.length > displayNameMaxLength) return null;
  for (const character of name) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  return name;
}

type CurrentGrant = { grantId: NonNullable<Consent["grantId"]>; expectedVersion: number };
type SetupStep =
  | { kind: "loading" | "update_required" | "notices_required" }
  | { kind: "eligibility"; expired: boolean }
  | { kind: "start_verification"; status: Consent["status"] | "ATTEMPT_EXPIRED" }
  | { kind: "pending" }
  | { kind: "activate"; grant: CurrentGrant };

const supportedVersion = "2026-07-10";

// A changed key unmounts the old command and discards its retry ID.
export function verificationKey(
  familyId: FamilyId,
  slot: { expiresAt: number },
  notices: NoticeVersions,
  consent: Consent,
  status: Consent["status"] | "ATTEMPT_EXPIRED",
) {
  return JSON.stringify([
    familyId,
    slot.expiresAt,
    notices.noticeVersion,
    notices.termsVersion,
    notices.privacyPolicyVersion,
    consent.grantId,
    consent.version,
    consent.attemptExpiresAt,
    status,
  ]);
}

export function supportsSetupNotices(versions: NoticeVersions) {
  return (
    versions.noticeVersion === supportedVersion &&
    versions.termsVersion === supportedVersion &&
    versions.privacyPolicyVersion === supportedVersion
  );
}

export function currentGrant(consent: Consent): CurrentGrant | null {
  if (
    !consent.grantId ||
    consent.version === null ||
    !Number.isSafeInteger(consent.version) ||
    consent.version < 1
  ) {
    return null;
  }
  return { grantId: consent.grantId, expectedVersion: consent.version };
}

export type SlotWithdrawal =
  | { kind: "loading" }
  | { kind: "hidden" }
  | { kind: "withdrawn" }
  | { kind: "available"; grant: CurrentGrant; hasProfiles: boolean };

/**
 * Withdrawal of a verified provisional-slot grant is independent of the first-profile flow:
 * existing profiles, changed adult notices, an unavailable verification provider or the consent's
 * own expiry must not hide it while the slot that scopes the grant is still open. The server keeps
 * owner-only authority and recent authentication on the command itself; this only decides what the
 * already-authenticated owner may see.
 */
export function slotWithdrawal({
  profileCount,
  slot,
  consent,
  now,
}: {
  profileCount: number;
  slot: { expiresAt: number } | null | undefined;
  consent: Consent | undefined;
  now: number;
}): SlotWithdrawal {
  if (slot === undefined) return { kind: "loading" };
  if (!slot || slot.expiresAt <= now) return { kind: "hidden" };
  if (!consent) return { kind: "loading" };
  // The first-profile flow already explains every status. Only a family that would otherwise lose
  // the unfinished grant needs this standalone panel to confirm its own completed withdrawal.
  if (consent.status === "REVOKED") {
    return profileCount > 0 && consent.grantId ? { kind: "withdrawn" } : { kind: "hidden" };
  }
  if (consent.status !== "VERIFIED") return { kind: "hidden" };
  const grant = currentGrant(consent);
  if (!grant) return { kind: "hidden" };
  return { kind: "available", grant, hasProfiles: profileCount > 0 };
}

// A changed family, grant or version must replace the confirmation so a pending withdrawal press
// cannot outlive the authority it belongs to.
export function withdrawalKey(familyId: FamilyId, grant: CurrentGrant) {
  return JSON.stringify([familyId, grant.grantId, grant.expectedVersion]);
}

export function setupStep({
  notices,
  receipt,
  slot,
  consent,
  now,
}: {
  notices: NoticeVersions | undefined;
  receipt: { acceptedAt: number } | null | undefined;
  slot: { expiresAt: number } | null | undefined;
  consent: Consent | undefined;
  now: number;
}): SetupStep {
  if (notices === undefined) return { kind: "loading" };
  if (!supportsSetupNotices(notices)) return { kind: "update_required" };
  if (receipt === undefined) return { kind: "loading" };
  if (!receipt) return { kind: "notices_required" };
  if (slot === undefined) return { kind: "loading" };
  if (!slot || slot.expiresAt <= now) return { kind: "eligibility", expired: Boolean(slot) };
  if (!consent) return { kind: "loading" };
  if (consent.status === "PENDING") {
    if (consent.attemptExpiresAt != null && consent.attemptExpiresAt <= now) {
      return { kind: "start_verification", status: "ATTEMPT_EXPIRED" };
    }
    return { kind: "pending" };
  }
  const grant = currentGrant(consent);
  if (consent.status === "VERIFIED") {
    if (consent.expiresAt !== null && consent.expiresAt <= now) {
      return { kind: "start_verification", status: "EXPIRED" };
    }
    if (
      grant &&
      consent.authority.allowed === true &&
      consent.authority.grantId === grant.grantId &&
      consent.authority.grantVersion === grant.expectedVersion &&
      consent.scopes.includes("child_session")
    ) {
      return { kind: "activate", grant };
    }
  }
  return { kind: "start_verification", status: consent.status };
}

export function isCurrentSetupAdult(subject: string, adult: { authSubject?: string } | null) {
  return subject.length > 0 && adult?.authSubject === subject;
}

export function createSetupCommand(newId: () => string) {
  let requestId: string | undefined;
  let active: { requestId: string } | undefined;
  return {
    start() {
      if (active) return undefined;
      requestId ??= newId();
      active = { requestId };
      return active;
    },
    finish(ticket: { requestId: string }, succeeded: boolean) {
      if (ticket !== active) return false;
      if (succeeded) requestId = undefined;
      active = undefined;
      return true;
    },
    cancel() {
      active = undefined;
      requestId = undefined;
    },
  };
}

function setupErrorCode(error: unknown): string | null {
  if (error instanceof ConvexError) {
    const { data } = error;
    return data && typeof data === "object" && "code" in data && typeof data.code === "string"
      ? data.code
      : null;
  }
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return null;
}

export function setupErrorMessage(error: unknown) {
  // Local reverification failures already carry a redacted, accessible message. Only recognize
  // this class and its namespaced code; arbitrary error text is never surfaced.
  if (
    error instanceof Error &&
    error.name === "AdultReverificationError" &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.startsWith("reverification_")
  ) {
    return error.message;
  }
  switch (setupErrorCode(error)) {
    case "recent_authentication_required":
      return "Fresh adult verification is required. Try again after verifying your identity.";
    case "consent_provider_unavailable":
    case "provisional_slot_environment_denied":
      return "Parental verification is unavailable right now.";
    case "consent_notice_stale":
      return "The notices have changed. Review the current notices before continuing.";
    case "authentication_required":
    case "adult_not_registered":
      return "Sign in with an active adult account to continue.";
    case "consent_grant_stale":
    case "stale_version":
    case "consent_subject_unavailable":
      return "This consent has changed. Review its current status and try again.";
    default:
      return "StoryTime could not finish this step. Try again.";
  }
}
