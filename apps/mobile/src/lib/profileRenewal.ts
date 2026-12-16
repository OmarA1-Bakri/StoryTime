import { ConvexError } from "convex/values";
import {
  currentGrant,
  supportsSetupNotices,
  type Consent,
  type FamilyId,
  type NoticeVersions,
  type ProfileId,
} from "./profileSetup";

export const profileMediaPermissions = [
  { scope: "chapter_capture", label: "Record story chapters" },
  { scope: "submitted_turn_processing", label: "Process submitted story turns with AI" },
  { scope: "private_replay", label: "Save recordings for private family replay" },
] as const;

export type ProfileMediaScope = (typeof profileMediaPermissions)[number]["scope"];
export type RenewalScope = "child_session" | ProfileMediaScope;

const scopeLabels: Record<RenewalScope, string> = {
  child_session: "Join a StoryTime session",
  chapter_capture: "Record story chapters",
  submitted_turn_processing: "Process submitted story turns with AI",
  private_replay: "Save recordings for private family replay",
};

export function renewalScopeLabel(scope: RenewalScope) {
  return scopeLabels[scope];
}

export type RenewalStatus =
  | "not_started"
  | "pending"
  | "verified"
  | "rejected"
  | "superseded"
  | "expired"
  | "withdrawn"
  | "unavailable";

const editableStatuses: readonly RenewalStatus[] = [
  "not_started",
  "rejected",
  "superseded",
  "expired",
  "withdrawn",
];

function authorityReason(consent: Consent) {
  const authority = consent.authority as { allowed: boolean; reason?: unknown };
  return typeof authority.reason === "string" ? authority.reason : undefined;
}

export function renewalStatus(consent: Consent, now: number): RenewalStatus {
  switch (consent.status) {
    case "VERIFIED":
      if (consent.expiresAt !== null && consent.expiresAt <= now) return "expired";
      return consent.authority.allowed ? "verified" : "unavailable";
    case "PENDING":
      if (consent.attemptExpiresAt != null && consent.attemptExpiresAt <= now) return "expired";
      return "pending";
    case "NOT_STARTED":
      return "not_started";
    case "REJECTED":
      return "rejected";
    case "SUPERSEDED":
      return "superseded";
    case "EXPIRED":
      return "expired";
    case "REVOKED":
      return "withdrawn";
  }
}

export type PermissionDecision = {
  status: RenewalStatus;
  verified: boolean;
  policyChanged: boolean;
  changed: boolean;
  canEdit: boolean;
  canSubmit: boolean;
  confirm: boolean;
};

/**
 * Mirrors the verified web family setup permission boundary. A live verified grant can only be
 * replaced with a different scope set, and any change to active authority requires explicit
 * confirmation because the old permission ends before the successor is verified.
 */
export function profilePermissions(
  consent: Consent,
  scopes: readonly RenewalScope[],
  now: number,
): PermissionDecision {
  const status = renewalStatus(consent, now);
  const verified = consent.status === "VERIFIED" && status !== "expired";
  const policyChanged =
    verified && !consent.authority.allowed && authorityReason(consent) === "policy_changed";
  const changed =
    scopes.length !== consent.scopes.length ||
    scopes.some((scope) => !consent.scopes.includes(scope));
  const canEdit = editableStatuses.includes(status) || policyChanged || status === "verified";
  return {
    status,
    verified,
    policyChanged,
    changed,
    canEdit,
    canSubmit: canEdit && (!verified || changed || policyChanged),
    confirm: verified && changed,
  };
}

/**
 * Canonicalizes the explicit purpose choices. `child_session` is always required; processing and
 * private replay are unavailable unless recording is also requested.
 */
export function proposeRenewalScopes(selected: readonly string[]): RenewalScope[] | null {
  const purposes = new Set(selected);
  for (const scope of purposes) {
    if (
      scope !== "child_session" &&
      !profileMediaPermissions.some((item) => item.scope === scope)
    ) {
      return null;
    }
  }
  const capture = purposes.has("chapter_capture");
  if (!capture && (purposes.has("submitted_turn_processing") || purposes.has("private_replay"))) {
    return null;
  }
  return [
    "child_session",
    ...profileMediaPermissions.filter(({ scope }) => purposes.has(scope)).map(({ scope }) => scope),
  ];
}

export function selectedMediaScopes(consent: Consent): ProfileMediaScope[] {
  return profileMediaPermissions
    .filter(({ scope }) => consent.scopes.includes(scope))
    .map(({ scope }) => scope);
}

export function togglePermission(
  selected: readonly ProfileMediaScope[],
  scope: ProfileMediaScope,
): ProfileMediaScope[] {
  if (scope === "chapter_capture") {
    return selected.includes(scope) ? [] : ["chapter_capture"];
  }
  if (!selected.includes("chapter_capture")) return [...selected];
  const next = new Set(selected);
  if (next.has(scope)) next.delete(scope);
  else next.add(scope);
  return profileMediaPermissions
    .filter(({ scope: candidate }) => next.has(candidate))
    .map(({ scope: candidate }) => candidate);
}

export type RenewalAvailability = "loading" | "update_required" | "notices_required" | "ready";

export function renewalNoticeKey(notices: NoticeVersions): string | null {
  if (!supportsSetupNotices(notices)) return null;
  return JSON.stringify([
    notices.noticeVersion,
    notices.termsVersion,
    notices.privacyPolicyVersion,
  ]);
}

export function renewalAvailability(
  notices: NoticeVersions | undefined,
  receipt: { acceptedAt: number } | null | undefined,
): RenewalAvailability {
  if (notices === undefined) return "loading";
  if (!supportsSetupNotices(notices)) return "update_required";
  if (receipt === undefined) return "loading";
  if (!receipt) return "notices_required";
  return "ready";
}

export type BeginRenewalArgs = {
  familyId: FamilyId;
  profileId: ProfileId;
  noticeVersion: string;
  termsVersion: string;
  privacyPolicyVersion: string;
  scopes: RenewalScope[];
  requestId: string;
};

export type RenewalArgs = BeginRenewalArgs & {
  grantId: NonNullable<Consent["grantId"]>;
  expectedVersion: number;
  confirmSupersession: boolean;
};

export type RenewalCommand =
  { operation: "begin"; args: BeginRenewalArgs } | { operation: "renew"; args: RenewalArgs };

export type RenewalIntent =
  | {
      operation: "begin";
      familyId: FamilyId;
      profileId: ProfileId;
      notices: NoticeVersions;
      scopes: RenewalScope[];
    }
  | {
      operation: "renew";
      familyId: FamilyId;
      profileId: ProfileId;
      notices: NoticeVersions;
      scopes: RenewalScope[];
      grantId: NonNullable<Consent["grantId"]>;
      expectedVersion: number;
      confirmSupersession: boolean;
    };

export type RenewalFailure =
  "invalid_scopes" | "update_required" | "notices_required" | "stale" | "confirm_supersession";

export type RenewalIntentResult =
  { ok: true; intent: RenewalIntent } | { ok: false; reason: RenewalFailure };

/**
 * Builds the exact command without a request ID so the UI can key its stable retry ID to this
 * intent. `begin` is only for a profile with no predecessor grant; every terminal or expired
 * predecessor uses `renew` so the server can atomically end it and create one successor.
 */
export function renewalIntent(input: {
  familyId: FamilyId;
  profileId: ProfileId;
  notices: NoticeVersions;
  consent: Consent;
  selected: readonly string[];
  noticesAccepted: boolean;
  confirmed: boolean;
  now: number;
}): RenewalIntentResult {
  const scopes = proposeRenewalScopes(input.selected);
  if (!scopes) return { ok: false, reason: "invalid_scopes" };
  if (!supportsSetupNotices(input.notices)) return { ok: false, reason: "update_required" };
  if (!input.noticesAccepted) return { ok: false, reason: "notices_required" };
  const permissions = profilePermissions(input.consent, scopes, input.now);
  if (!permissions.canSubmit) return { ok: false, reason: "stale" };
  if (permissions.confirm && !input.confirmed) {
    return { ok: false, reason: "confirm_supersession" };
  }

  const target = {
    familyId: input.familyId,
    profileId: input.profileId,
    notices: input.notices,
    scopes,
  };
  const reference = currentGrant(input.consent);
  if (reference) {
    return {
      ok: true,
      intent: {
        operation: "renew",
        ...target,
        ...reference,
        confirmSupersession: permissions.confirm && input.confirmed,
      },
    };
  }
  if (
    input.consent.status !== "NOT_STARTED" ||
    input.consent.grantId !== null ||
    input.consent.version !== null
  ) {
    return { ok: false, reason: "stale" };
  }
  return { ok: true, intent: { operation: "begin", ...target } };
}

export function renewalCommand(intent: RenewalIntent, requestId: string): RenewalCommand {
  const args = {
    familyId: intent.familyId,
    profileId: intent.profileId,
    ...intent.notices,
    scopes: [...intent.scopes],
    requestId,
  };
  if (intent.operation === "renew") {
    return {
      operation: "renew",
      args: {
        ...args,
        grantId: intent.grantId,
        expectedVersion: intent.expectedVersion,
        confirmSupersession: intent.confirmSupersession,
      },
    };
  }
  return { operation: "begin", args };
}

export function renewalFingerprint(intent: RenewalIntent) {
  return JSON.stringify({
    operation: intent.operation,
    familyId: intent.familyId,
    profileId: intent.profileId,
    noticeVersion: intent.notices.noticeVersion,
    termsVersion: intent.notices.termsVersion,
    privacyPolicyVersion: intent.notices.privacyPolicyVersion,
    scopes: intent.scopes,
    grantId: intent.operation === "renew" ? intent.grantId : null,
    expectedVersion: intent.operation === "renew" ? intent.expectedVersion : null,
    confirmSupersession: intent.operation === "renew" ? intent.confirmSupersession : false,
  });
}

export type RenewalTicket = { requestId: string; fingerprint: string };

/**
 * Keeps one request ID for an unchanged intent across transport failures and form cancellation so
 * a retry after a lost response cannot create a second verification attempt. A changed intent or a
 * completed command receives a fresh ID. Late completions from a cancelled run are ignored.
 */
export function createRenewalCommand(newId: () => string) {
  let requestId: string | undefined;
  let fingerprint: string | undefined;
  let active: RenewalTicket | undefined;
  return {
    start(nextFingerprint: string): RenewalTicket | undefined {
      if (active) return undefined;
      if (!requestId || fingerprint !== nextFingerprint) {
        requestId = newId();
        fingerprint = nextFingerprint;
      }
      active = { requestId, fingerprint: nextFingerprint };
      return active;
    },
    finish(ticket: RenewalTicket, succeeded: boolean): boolean {
      if (ticket !== active) return false;
      active = undefined;
      if (succeeded) {
        requestId = undefined;
        fingerprint = undefined;
      }
      return true;
    },
    cancel(): void {
      active = undefined;
    },
  };
}

export function renewalFailureMessage(reason: RenewalFailure): string {
  switch (reason) {
    case "invalid_scopes":
      return "Choose a different set of permissions. Processing and private replay require recording permission.";
    case "update_required":
      return "Update StoryTime to review the current notices and change permissions.";
    case "notices_required":
      return "Review and accept the current adult notices before changing permissions.";
    case "stale":
      return "This consent has changed. Review the current status and try again.";
    case "confirm_supersession":
      return "Confirm that current permission ends before starting verification.";
  }
}

function errorCode(error: unknown): string | null {
  if (!(error instanceof ConvexError)) return null;
  const { data } = error;
  if (!data || typeof data !== "object" || !("code" in data)) return null;
  return typeof data.code === "string" ? data.code : null;
}

export function renewalErrorMessage(error: unknown): string {
  switch (errorCode(error)) {
    case "consent_supersession_confirmation_required":
      return renewalFailureMessage("confirm_supersession");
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
    case "consent_request_conflict":
    case "consent_successor_denied":
    case "consent_initial_scope_invalid":
    case "consent_subject_unavailable":
    case "consent_evidence_replayed":
    case "invalid_transition":
    case "stale_version":
      return "This consent has changed. Review its current status and try again.";
    default:
      return "StoryTime could not finish this step. Try again.";
  }
}
