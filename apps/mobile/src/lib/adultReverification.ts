import {
  childModeReturnPayloadSchema,
  isRecentAuthProofForAction,
  recentAuthPayloadSchema,
  type RecentAuthCommand,
  type RecentAuthPayload,
} from "@storytime/validators/src/recentAuth";
import { consentScopes, type Consent, type FamilyId, type ProfileId } from "./profileSetup";

/**
 * Mobile side of ADR-031's recent-adult-authentication proof.
 *
 * The client contributes only the exact command it intends to run. It never sends, stores or
 * derives a freshness timestamp, factor age or authority. The server issuer reads freshness and
 * identity from the verified Clerk session token and returns one opaque proof. The proof lives in
 * memory long enough to hand it to the matching Convex mutation and is never persisted or logged.
 */

const familyAccessActions = [
  "invitations:createInvitation",
  "invitations:revokeInvitation",
  "invitations:resendInvitation",
  "profileMembers:removeMember",
] as const;

type FamilyAccessAction = (typeof familyAccessActions)[number];

function isFamilyAccessAction(action: ReverificationAction): action is FamilyAccessAction {
  return familyAccessActions.some((familyAccessAction) => familyAccessAction === action);
}

function requiresMatchingIssuerSession(action: ReverificationAction): boolean {
  return (
    action === "accountDeletion:request" ||
    action === "profileDeletion:request" ||
    isFamilyAccessAction(action)
  );
}

export const reverificationActions = [
  "consentOps:begin",
  "consentOps:renew",
  "consentOps:withdraw",
  "profiles:activateFirst",
  "adultLobby:verify",
  "recordingOps:confirmHandoff",
  "chapterDeletion:requestChapterDeletion",
  "accountDeletion:request",
  "profileDeletion:request",
  "privacyExport:request",
  "privacyExportDelivery:download",
  "childMode:returnToAdult",
  ...familyAccessActions,
] as const;

export type ReverificationAction = (typeof reverificationActions)[number];

export type BeginConsentPayload = {
  familyId: FamilyId;
  profileId?: ProfileId;
  noticeVersion: string;
  privacyPolicyVersion: string;
  termsVersion: string;
  scopes: Consent["scopes"];
  requestId: string;
};

export type RenewConsentPayload = {
  familyId: FamilyId;
  profileId: ProfileId;
  grantId: NonNullable<Consent["grantId"]>;
  expectedVersion: number;
  requestId: string;
  noticeVersion: string;
  privacyPolicyVersion: string;
  termsVersion: string;
  scopes: Consent["scopes"];
  confirmSupersession: boolean;
};

export type WithdrawConsentPayload = {
  familyId: FamilyId;
  profileId?: ProfileId;
  grantId: NonNullable<Consent["grantId"]>;
  expectedVersion: number;
  requestId: string;
};

export type ActivateFirstPayload = {
  familyId: FamilyId;
  grantId: NonNullable<Consent["grantId"]>;
  expectedVersion: number;
  requestId: string;
  displayName: string;
};

export type ActivationStatusArgs = Omit<ActivateFirstPayload, "displayName">;

/**
 * Exact adult-lobby verification and recording-handoff command. Each action is distinct so a proof
 * issued for one can never authorize the other.
 */
export type CallConfirmationPayload = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
  callerConfirmed: true;
};

export type ReverificationCommand =
  | Extract<RecentAuthCommand, { action: FamilyAccessAction }>
  | { action: "consentOps:begin"; payload: BeginConsentPayload }
  | { action: "consentOps:renew"; payload: RenewConsentPayload }
  | { action: "consentOps:withdraw"; payload: WithdrawConsentPayload }
  | { action: "profiles:activateFirst"; payload: ActivateFirstPayload }
  | { action: "adultLobby:verify"; payload: CallConfirmationPayload }
  | { action: "recordingOps:confirmHandoff"; payload: CallConfirmationPayload }
  | {
      action: "childMode:returnToAdult";
      payload: RecentAuthPayload<"childMode:returnToAdult">;
    }
  | {
      action: "chapterDeletion:requestChapterDeletion";
      payload: RecentAuthPayload<"chapterDeletion:requestChapterDeletion">;
    }
  | {
      action: "accountDeletion:request";
      payload: RecentAuthPayload<"accountDeletion:request">;
    }
  | {
      action: "profileDeletion:request";
      payload: RecentAuthPayload<"profileDeletion:request">;
    }
  | {
      action: "privacyExport:request";
      payload: RecentAuthPayload<"privacyExport:request">;
    }
  | {
      action: "privacyExportDelivery:download";
      payload: RecentAuthPayload<"privacyExportDelivery:download">;
    };

type CommandBody = {
  action: ReverificationAction;
  payload: Record<string, unknown>;
};

const payloadShape: Record<
  Exclude<
    ReverificationAction,
    | FamilyAccessAction
    | "chapterDeletion:requestChapterDeletion"
    | "accountDeletion:request"
    | "profileDeletion:request"
    | "privacyExport:request"
    | "privacyExportDelivery:download"
    | "childMode:returnToAdult"
  >,
  { required: readonly string[]; optional: readonly string[] }
> = {
  "consentOps:begin": {
    required: [
      "familyId",
      "noticeVersion",
      "privacyPolicyVersion",
      "termsVersion",
      "scopes",
      "requestId",
    ],
    optional: ["profileId"],
  },
  "consentOps:renew": {
    required: [
      "familyId",
      "profileId",
      "grantId",
      "expectedVersion",
      "requestId",
      "noticeVersion",
      "privacyPolicyVersion",
      "termsVersion",
      "scopes",
      "confirmSupersession",
    ],
    optional: [],
  },
  "consentOps:withdraw": {
    required: ["familyId", "grantId", "expectedVersion", "requestId"],
    optional: ["profileId"],
  },
  "profiles:activateFirst": {
    required: ["familyId", "grantId", "expectedVersion", "requestId", "displayName"],
    optional: [],
  },
  "adultLobby:verify": {
    required: [
      "callId",
      "expectedCallVersion",
      "expectedAuthorityRevision",
      "requestId",
      "callerConfirmed",
    ],
    optional: [],
  },
  "recordingOps:confirmHandoff": {
    required: [
      "callId",
      "expectedCallVersion",
      "expectedAuthorityRevision",
      "requestId",
      "callerConfirmed",
    ],
    optional: [],
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function isNoticeVersion(value: unknown): value is string {
  return (
    typeof value === "string" && value.length >= 1 && value.length <= 128 && value === value.trim()
  );
}

function isScopeList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= consentScopes.length &&
    value.every(
      (scope): scope is string =>
        typeof scope === "string" && (consentScopes as readonly string[]).includes(scope),
    ) &&
    new Set(value).size === value.length
  );
}

function isDisplayName(value: unknown): value is string {
  if (typeof value !== "string" || value !== value.trim()) return false;
  if (value.length < 1 || value.length > 40) return false;
  return Array.from(value).every((character) => character >= " " && character !== "\u007f");
}

/**
 * Builds the exact issuer body from the exact Convex command. Unrecognized, missing or
 * client-freshness fields are refused before a network request so the signed payload cannot drift
 * from what the mutation receives. `undefined` optional fields are dropped exactly as JSON and the
 * issuer's canonicalization would drop them.
 */
export function buildReverificationRequest(command: ReverificationCommand): CommandBody | null {
  if (!isRecord(command)) return null;
  const { action } = command;
  if (!reverificationActions.includes(action)) return null;
  if (!isRecord(command.payload)) return null;

  let normalized: unknown;
  try {
    if (
      isFamilyAccessAction(action) ||
      action === "chapterDeletion:requestChapterDeletion" ||
      action === "accountDeletion:request" ||
      action === "profileDeletion:request" ||
      action === "privacyExport:request" ||
      action === "privacyExportDelivery:download" ||
      action === "childMode:returnToAdult"
    ) {
      const parsed = recentAuthPayloadSchema.safeParse(command);
      return parsed.success ? parsed.data : null;
    }
    normalized = JSON.parse(JSON.stringify(command.payload));
  } catch {
    return null;
  }
  if (!isRecord(normalized)) return null;

  const shape = payloadShape[action];
  const keys = Object.keys(normalized);
  if (
    keys.some((key) => !shape.required.includes(key) && !shape.optional.includes(key)) ||
    shape.required.some((key) => !keys.includes(key))
  ) {
    return null;
  }

  for (const key of keys) {
    const value = normalized[key];
    switch (key) {
      case "familyId":
      case "profileId":
      case "grantId":
      case "requestId":
      case "callId":
        if (!isOpaqueId(value)) return null;
        break;
      case "expectedVersion":
      case "expectedCallVersion":
      case "expectedAuthorityRevision":
        if (
          !Number.isSafeInteger(value) ||
          (value as number) < 1 ||
          (value as number) > Number.MAX_SAFE_INTEGER - 1
        ) {
          return null;
        }
        break;
      case "scopes":
        if (!isScopeList(value)) return null;
        break;
      case "confirmSupersession":
        if (typeof value !== "boolean") return null;
        break;
      case "callerConfirmed":
        if (value !== true) return null;
        break;
      case "displayName":
        if (!isDisplayName(value)) return null;
        break;
      default:
        if (!isNoticeVersion(value)) return null;
    }
  }

  const payload: Record<string, unknown> = {};
  for (const key of [...shape.required, ...shape.optional]) {
    if (key in normalized) payload[key] = normalized[key];
  }
  return { action, payload };
}

export type IssuerFailureCode =
  | "cancelled"
  | "invalid_request"
  | "session_rejected"
  | "disabled"
  | "rate_limited"
  | "unavailable"
  | "network_error"
  | "malformed_response";

export type ReverificationFailureCode =
  | IssuerFailureCode
  | "busy"
  | "session_missing"
  | "session_changed"
  | "factor_unavailable"
  | "challenge_stale"
  | "challenge_expired"
  | "invalid_factor"
  | "verification_failed";

export type IssuerResult =
  | { ok: true; recentAuthProof: string }
  | { ok: false; failure: IssuerFailureCode; retryAfterSeconds?: number };

const maxProofLength = 512;
const maxTokenLength = 8_192;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const defaultTimeoutMs = 8_000;

export function normalizeReverificationApiBaseUrl(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 2_048 ||
    value !== value.trim()
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const loopback = url.protocol === "http:" && loopbackHosts.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path === "/" ? "" : path}`;
}

/** The web API origin shared with the LiveKit credential endpoint. */
export function readReverificationApiBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  return normalizeReverificationApiBaseUrl(env.EXPO_PUBLIC_STORYTIME_API_URL);
}

function readRetryAfter(response: Response): number {
  const value = Number(response.headers.get("retry-after"));
  return Number.isSafeInteger(value) && value >= 1 && value <= 3_600 ? value : 60;
}

function failureForStatus(status: number): IssuerFailureCode {
  if (status === 400 || status === 413 || status === 415) return "invalid_request";
  if (status === 401) return "session_rejected";
  if (status === 404) return "disabled";
  if (status === 429) return "rate_limited";
  return "unavailable";
}

function isJsonResponse(response: Response): boolean {
  const value = response.headers.get("content-type");
  return value !== null && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(value.trim());
}

async function readProof(response: Response, action: ReverificationAction): Promise<IssuerResult> {
  if (!isJsonResponse(response)) return { ok: false, failure: "malformed_response" };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, failure: "malformed_response" };
  }
  if (!isRecord(body) || Object.keys(body).length !== 1) {
    return { ok: false, failure: "malformed_response" };
  }
  const proof = body.recentAuthProof;
  if (
    typeof proof !== "string" ||
    proof.length > maxProofLength ||
    !isRecentAuthProofForAction(proof, action)
  ) {
    return { ok: false, failure: "malformed_response" };
  }
  return { ok: true, recentAuthProof: proof };
}

export type ReverificationFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Requests one opaque proof for the exact command. Returns a typed, redacted failure and never
 * throws provider or transport details to the caller.
 */
export async function requestRecentAuthProof(input: {
  command: ReverificationCommand;
  sessionToken: string | null | undefined;
  apiBaseUrl?: string;
  fetch?: ReverificationFetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<IssuerResult> {
  const token = input.sessionToken?.trim();
  if (!token || token.length > maxTokenLength) {
    return { ok: false, failure: "session_rejected" };
  }
  const command = buildReverificationRequest(input.command);
  if (!command) return { ok: false, failure: "invalid_request" };
  const baseUrl = normalizeReverificationApiBaseUrl(
    input.apiBaseUrl ?? process.env.EXPO_PUBLIC_STORYTIME_API_URL,
  );
  if (!baseUrl) return { ok: false, failure: "unavailable" };

  if (input.signal?.aborted) return { ok: false, failure: "cancelled" };

  const controller = new AbortController();
  const timeoutMs =
    typeof input.timeoutMs === "number" &&
    Number.isSafeInteger(input.timeoutMs) &&
    input.timeoutMs > 0
      ? input.timeoutMs
      : defaultTimeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort();
  input.signal?.addEventListener("abort", forwardAbort, { once: true });

  let response: Response;
  try {
    response = await (input.fetch ?? fetch)(`${baseUrl}/api/adult/reverification`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(command),
      signal: controller.signal,
    });
  } catch {
    return {
      ok: false,
      failure: input.signal?.aborted ? "cancelled" : "network_error",
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", forwardAbort);
  }

  if (response.status === 200) return readProof(response, command.action);
  if (response.status === 429) {
    return { ok: false, failure: "rate_limited", retryAfterSeconds: readRetryAfter(response) };
  }
  return { ok: false, failure: failureForStatus(response.status) };
}

export function reverificationFailureMessage(failure: ReverificationFailureCode): string {
  switch (failure) {
    case "busy":
      return "Another adult verification is already in progress.";
    case "cancelled":
      return "Recent adult verification was cancelled. Nothing was changed.";
    case "session_missing":
    case "session_rejected":
      return "Your adult sign-in has expired. Sign in again to continue.";
    case "session_changed":
      return "The adult account changed. Review the current account and try again.";
    case "factor_unavailable":
      return "No supported adult verification method is available. Sign in again to continue.";
    case "challenge_stale":
      return "That verification step is no longer current. Start again.";
    case "challenge_expired":
      return "The verification code expired. Start verification again.";
    case "invalid_factor":
      return "The verification response was not accepted. Check it and try again.";
    case "verification_failed":
      return "Adult verification could not be completed. Try again.";
    case "invalid_request":
      return "Adult verification could not be started. Update StoryTime and try again.";
    case "disabled":
      return "Recent adult verification is not available in this build.";
    case "rate_limited":
      return "Too many verification attempts. Try again shortly.";
    case "unavailable":
    case "network_error":
    case "malformed_response":
      return "Adult verification is unavailable right now. Try again.";
  }
}

export class AdultReverificationError extends Error {
  readonly code: `reverification_${ReverificationFailureCode}`;
  readonly retryAfterSeconds: number | undefined;

  constructor(failure: ReverificationFailureCode, retryAfterSeconds?: number) {
    const message = reverificationFailureMessage(failure);
    super(
      retryAfterSeconds === undefined
        ? message
        : `${message} Try again in ${retryAfterSeconds} seconds.`,
    );
    this.name = "AdultReverificationError";
    this.code = `reverification_${failure}`;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type ReverificationContext = { userId: string; sessionId: string };

/** JWT claims here only reject switched sessions. Clerk and Convex verify the actual tokens. */
export function tokenMatchesAdultSession(token: string, context: ReverificationContext): boolean {
  if (token.length > maxTokenLength) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return false;
  const payload = parts[1];
  if (!payload) return false;
  try {
    const encoded = payload.replace(/-/g, "+").replace(/_/g, "/");
    const claims: unknown = JSON.parse(
      atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=")),
    );
    return isRecord(claims) && claims.sub === context.userId && claims.sid === context.sessionId;
  } catch {
    return false;
  }
}

export type ClerkSessionFactor = {
  strategy: string;
  emailAddressId?: string;
  phoneNumberId?: string;
  safeIdentifier?: string;
};

export type ClerkSessionVerification = {
  status: string;
  supportedFirstFactors?: readonly ClerkSessionFactor[] | null;
};

/**
 * The supported subset of Clerk's SessionResource. Tests supply a synthetic implementation; the
 * provider passes the current Clerk session. The methods are Clerk's documented session
 * verification API, not a client-generated freshness shortcut.
 */
export type ReverificationClerkSession = {
  id: string;
  startVerification(params: {
    level: "first_factor" | "second_factor" | "multi_factor";
  }): Promise<ClerkSessionVerification>;
  prepareFirstFactorVerification(params: {
    strategy: "email_code" | "phone_code";
    emailAddressId?: string;
    phoneNumberId?: string;
  }): Promise<ClerkSessionVerification>;
  attemptFirstFactorVerification(params: {
    strategy: "email_code" | "phone_code" | "password";
    code?: string;
    password?: string;
  }): Promise<ClerkSessionVerification>;
  getToken(options?: { skipCache?: boolean; template?: string }): Promise<string | null>;
};

export type ReverificationChallenge = {
  kind: "password" | "email_code" | "phone_code";
  identifier?: string;
};

export type ReverificationFactorInput =
  | { kind: "password"; password: string }
  | { kind: "email_code"; code: string }
  | { kind: "phone_code"; code: string };

export type ReverificationStep =
  | { kind: "complete"; recentAuthProof: string }
  | { kind: "challenge"; challenge: ReverificationChallenge }
  | {
      kind: "failed";
      failure: ReverificationFailureCode;
      retryAfterSeconds?: number;
    };

type SelectedFactor =
  | { kind: "password" }
  | { kind: "email_code"; emailAddressId: string; identifier?: string }
  | { kind: "phone_code"; phoneNumberId: string; identifier?: string };

function safeIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : undefined;
}

function selectFactor(
  factors: readonly ClerkSessionFactor[] | null | undefined,
): SelectedFactor | null {
  const list = Array.isArray(factors) ? factors : [];
  const password = list.find((factor) => factor.strategy === "password");
  if (password) return { kind: "password" };

  const email = list.find(
    (factor) =>
      factor.strategy === "email_code" &&
      typeof factor.emailAddressId === "string" &&
      factor.emailAddressId.length > 0,
  );
  if (email?.emailAddressId) {
    return {
      kind: "email_code",
      emailAddressId: email.emailAddressId,
      ...(safeIdentifier(email.safeIdentifier)
        ? { identifier: safeIdentifier(email.safeIdentifier) }
        : {}),
    };
  }

  const phone = list.find(
    (factor) =>
      factor.strategy === "phone_code" &&
      typeof factor.phoneNumberId === "string" &&
      factor.phoneNumberId.length > 0,
  );
  if (phone?.phoneNumberId) {
    return {
      kind: "phone_code",
      phoneNumberId: phone.phoneNumberId,
      ...(safeIdentifier(phone.safeIdentifier)
        ? { identifier: safeIdentifier(phone.safeIdentifier) }
        : {}),
    };
  }

  // Passkeys are not enabled in this Expo build, so a passkey-only session must fail safely.
  return null;
}

function clerkErrorCode(error: unknown): string | null {
  if (!isRecord(error) || !Array.isArray(error.errors)) return null;
  for (const item of error.errors) {
    if (isRecord(item) && typeof item.code === "string") return item.code;
  }
  return null;
}

function clerkFailure(error: unknown): ReverificationFailureCode {
  switch (clerkErrorCode(error)) {
    case "form_password_incorrect":
    case "form_code_incorrect":
    case "form_param_format_invalid":
      return "invalid_factor";
    case "verification_expired":
      return "challenge_expired";
    case "session_reverification_required":
      return "challenge_stale";
    default:
      return "verification_failed";
  }
}

type FactorAttempt = {
  strategy: "email_code" | "phone_code" | "password";
  code?: string;
  password?: string;
};

function attemptFor(input: ReverificationFactorInput): FactorAttempt | null {
  if (input.kind === "password") {
    if (typeof input.password !== "string") return null;
    if (input.password.length < 1 || input.password.length > 1_024) return null;
    return { strategy: "password", password: input.password };
  }
  if (typeof input.code !== "string") return null;
  const code = input.code.trim();
  if (!/^[A-Za-z0-9-]{4,16}$/.test(code)) return null;
  return { strategy: input.kind, code };
}

type FlowRun = {
  command: ReverificationCommand;
  context: ReverificationContext;
  session: ReverificationClerkSession;
  controller: AbortController;
  stage: "starting" | "challenge" | "verifying" | "issuing";
  challenge?: ReverificationChallenge;
};

/**
 * Drives Clerk's supported session verification and the StoryTime issuer as one cancellable,
 * single-flight flow. The adult context is rechecked before proof issuance. Adult return also
 * requires an explicit factor attempt. Sensitive actions recheck the session before handing back
 * the proof.
 */
export function createAdultReverificationFlow(deps: {
  getContext: () => ReverificationContext | null;
  getSession: () => ReverificationClerkSession | null;
  issue: (
    command: ReverificationCommand,
    sessionToken: string,
    signal: AbortSignal,
  ) => Promise<IssuerResult>;
}) {
  let active: FlowRun | undefined;

  function failed(
    run: FlowRun | undefined,
    failure: ReverificationFailureCode,
    retryAfterSeconds?: number,
  ): ReverificationStep {
    if (run && active === run) {
      active = undefined;
      run.controller.abort();
    }
    return {
      kind: "failed",
      failure,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
  }

  function hasSameSession(run: FlowRun): boolean {
    const context = deps.getContext();
    return (
      context !== null &&
      context.userId === run.context.userId &&
      context.sessionId === run.context.sessionId &&
      run.session.id === context.sessionId
    );
  }

  async function finish(run: FlowRun): Promise<ReverificationStep> {
    if (active !== run) return failed(undefined, "cancelled");
    run.stage = "issuing";

    // Convex independently binds the proof to its own verified session.
    if (!hasSameSession(run)) return failed(run, "session_changed");
    const checkIssuerSession = requiresMatchingIssuerSession(run.command.action);

    let token: string | null;
    try {
      token = await run.session.getToken({ skipCache: true });
    } catch {
      return failed(run, "session_missing");
    }
    if (active !== run) return failed(undefined, "cancelled");
    if (!token) return failed(run, "session_missing");
    if (
      checkIssuerSession &&
      (!hasSameSession(run) || !tokenMatchesAdultSession(token, run.context))
    ) {
      return failed(run, "session_changed");
    }

    let issued: IssuerResult;
    try {
      issued = await deps.issue(run.command, token, run.controller.signal);
    } catch {
      return failed(run, run.controller.signal.aborted ? "cancelled" : "unavailable");
    }
    if (active !== run) return failed(undefined, "cancelled");

    if (!issued.ok && issued.failure === "session_rejected") {
      // A 401 may mean the first token predated the completed prompt. A single refreshed token
      // retry is safe and does not create a second proof when the first succeeded.
      let refreshed: string | null = null;
      try {
        refreshed = await run.session.getToken({ skipCache: true });
      } catch {
        refreshed = null;
      }
      if (active !== run) return failed(undefined, "cancelled");
      if (refreshed) {
        if (
          checkIssuerSession &&
          (!hasSameSession(run) || !tokenMatchesAdultSession(refreshed, run.context))
        ) {
          return failed(run, "session_changed");
        }
        try {
          issued = await deps.issue(run.command, refreshed, run.controller.signal);
        } catch {
          return failed(run, run.controller.signal.aborted ? "cancelled" : "unavailable");
        }
        if (active !== run) return failed(undefined, "cancelled");
      }
    }

    if (!issued.ok) return failed(run, issued.failure, issued.retryAfterSeconds);
    if (
      (run.command.action === "childMode:returnToAdult" ||
        checkIssuerSession ||
        run.command.action === "privacyExport:request" ||
        run.command.action === "privacyExportDelivery:download") &&
      !hasSameSession(run)
    ) {
      return failed(run, "session_changed");
    }

    active = undefined;
    run.controller.abort();
    return { kind: "complete", recentAuthProof: issued.recentAuthProof };
  }

  async function respond(
    run: FlowRun,
    verification: ClerkSessionVerification,
    attempted: boolean,
  ): Promise<ReverificationStep> {
    if (active !== run) return failed(undefined, "cancelled");
    if (requiresMatchingIssuerSession(run.command.action) && !hasSameSession(run)) {
      return failed(run, "session_changed");
    }
    if (verification.status === "complete") {
      if (run.command.action === "childMode:returnToAdult" && !attempted) {
        return failed(run, "verification_failed");
      }
      return finish(run);
    }
    if (verification.status === "needs_second_factor") {
      // This build supports first-factor reverification only. Denying is safer than pretending
      // the session is fresh when a second factor is still outstanding.
      return failed(run, "factor_unavailable");
    }
    if (verification.status !== "needs_first_factor") {
      return failed(run, "verification_failed");
    }
    if (attempted) return failed(run, "verification_failed");

    const selected = selectFactor(verification.supportedFirstFactors);
    if (!selected) return failed(run, "factor_unavailable");
    if (selected.kind === "password") {
      run.stage = "challenge";
      run.challenge = { kind: "password" };
      return { kind: "challenge", challenge: run.challenge };
    }

    let prepared: ClerkSessionVerification;
    try {
      prepared =
        selected.kind === "email_code"
          ? await run.session.prepareFirstFactorVerification({
              strategy: "email_code",
              emailAddressId: selected.emailAddressId,
            })
          : await run.session.prepareFirstFactorVerification({
              strategy: "phone_code",
              phoneNumberId: selected.phoneNumberId,
            });
    } catch (error) {
      return failed(run, clerkFailure(error));
    }
    if (active !== run) return failed(undefined, "cancelled");
    if (prepared.status === "complete") return respond(run, prepared, false);
    if (prepared.status === "needs_second_factor") return failed(run, "factor_unavailable");
    if (prepared.status !== "needs_first_factor") {
      return failed(run, "verification_failed");
    }

    run.stage = "challenge";
    run.challenge = {
      kind: selected.kind,
      ...(selected.identifier ? { identifier: selected.identifier } : {}),
    };
    return { kind: "challenge", challenge: run.challenge };
  }

  return {
    async begin(command: ReverificationCommand): Promise<ReverificationStep> {
      if (active) return failed(undefined, "busy");
      if (!isRecord(command) || !reverificationActions.includes(command.action)) {
        return failed(undefined, "invalid_request");
      }

      const context = deps.getContext();
      const session = deps.getSession();
      if (!context || !session || session.id !== context.sessionId) {
        return failed(undefined, "session_missing");
      }
      if (command.action === "childMode:returnToAdult") {
        const payload = childModeReturnPayloadSchema.safeParse(command.payload);
        if (!payload.success) return failed(undefined, "invalid_request");
        command = { action: command.action, payload: payload.data };
      }
      if (
        isFamilyAccessAction(command.action) ||
        command.action === "accountDeletion:request" ||
        command.action === "profileDeletion:request" ||
        command.action === "privacyExport:request" ||
        command.action === "privacyExportDelivery:download"
      ) {
        const parsed = recentAuthPayloadSchema.safeParse(command);
        if (!parsed.success || parsed.data.action !== command.action) {
          return failed(undefined, "invalid_request");
        }
        command = parsed.data;
      }

      const run: FlowRun = {
        command,
        context: { ...context },
        session,
        controller: new AbortController(),
        stage: "starting",
      };
      active = run;

      let verification: ClerkSessionVerification;
      try {
        verification = await session.startVerification({ level: "first_factor" });
      } catch (error) {
        return failed(run, clerkFailure(error));
      }
      if (active !== run) return failed(undefined, "cancelled");
      return respond(run, verification, false);
    },

    async submit(input: ReverificationFactorInput): Promise<ReverificationStep> {
      const run = active;
      if (!run || run.stage !== "challenge" || !run.challenge) {
        return failed(undefined, "challenge_stale");
      }
      if (input.kind !== run.challenge.kind) return failed(run, "challenge_stale");
      if (requiresMatchingIssuerSession(run.command.action) && !hasSameSession(run)) {
        return failed(run, "session_changed");
      }
      const attempt = attemptFor(input);
      if (!attempt) return failed(run, "invalid_factor");

      run.stage = "verifying";
      let verification: ClerkSessionVerification;
      try {
        verification = await run.session.attemptFirstFactorVerification(attempt);
      } catch (error) {
        return failed(run, clerkFailure(error));
      }
      if (active !== run) return failed(undefined, "cancelled");
      return respond(run, verification, true);
    },

    cancel() {
      const run = active;
      active = undefined;
      run?.controller.abort();
    },
  };
}

function readErrorCode(error: unknown): string | null {
  if (!isRecord(error)) return null;
  if (typeof error.code === "string") return error.code;
  if (isRecord(error.data) && typeof error.data.code === "string") return error.data.code;
  return null;
}

/**
 * Domain denials that definitely did not commit the activation. They do not need a recovery read.
 * Any other failure, including a transport failure with no code, is ambiguous and must be resolved
 * through the authorized status query before the name could be sent again.
 */
const definiteActivationDenials = new Set([
  "adult_identity_deleted",
  "adult_identity_inactive",
  "adult_not_registered",
  "authentication_required",
  "consent_grant_stale",
  "consent_guardian_mismatch",
  "family_missing",
  "membership_missing",
  "profile_activation_already_completed",
  "profile_activation_owner_required",
  "profile_activation_request_conflict",
  "profile_activation_request_invalid",
  "profile_display_name_invalid",
  "profile_unavailable",
  "provisional_slot_unavailable",
  "recent_authentication_required",
]);

export function isAmbiguousActivationError(error: unknown): boolean {
  const code = readErrorCode(error);
  return code === null || !definiteActivationDenials.has(code);
}

/** The content-free activation status key. It deliberately has no display name. */
export function activationStatusArgs(command: ActivateFirstPayload): ActivationStatusArgs {
  return {
    familyId: command.familyId,
    grantId: command.grantId,
    expectedVersion: command.expectedVersion,
    requestId: command.requestId,
  };
}

export type ActivationRecoveryResult =
  | { kind: "recovered"; profileId: ProfileId }
  | { kind: "not_committed" }
  | { kind: "unavailable" }
  | { kind: "not_applicable" };

/**
 * After an ambiguous activation response, resolve the original request ID through the existing
 * authorized status query. This path never receives or retransmits the child name.
 */
export async function recoverCommittedActivation(input: {
  error: unknown;
  command: ActivateFirstPayload;
  readStatus: (args: ActivationStatusArgs) => Promise<{ profileId: ProfileId } | null>;
}): Promise<ActivationRecoveryResult> {
  if (!isAmbiguousActivationError(input.error)) return { kind: "not_applicable" };

  let status: { profileId: ProfileId } | null;
  try {
    status = await input.readStatus(activationStatusArgs(input.command));
  } catch {
    return { kind: "unavailable" };
  }
  if (
    status &&
    typeof status.profileId === "string" &&
    status.profileId.length > 0 &&
    status.profileId.length <= 256
  ) {
    return { kind: "recovered", profileId: status.profileId };
  }
  return { kind: "not_committed" };
}
