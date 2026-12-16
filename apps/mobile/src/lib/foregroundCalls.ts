import { ConvexError, type GenericId } from "convex/values";
import type { FamilyId, ProfileId } from "./profileSetup";

/**
 * Canonical foreground-call client for the native adult app. Every server payload crosses the
 * boundary through the parsers below before it can be rendered, every command re-reads
 * server-authoritative state, and one request ID survives retries of the same intent.
 */

export type AdultId = GenericId<"users">;
export type CallId = GenericId<"callSessions">;

export const callStatuses = [
  "CREATED",
  "NOTIFYING",
  "RINGING",
  "ACCEPTED",
  "JOINING",
  "ADULT_LOBBY",
  "ADULT_VERIFIED",
  "HANDOFF_CONFIRMED",
  "ACTIVE",
  "RECONNECTING",
  "ENDING",
  "ENDED",
  "DECLINED",
  "MISSED",
  "CANCELLED",
  "EXPIRED",
  "FAILED",
] as const;

export type CallStatus = (typeof callStatuses)[number];

const statusValues: ReadonlySet<string> = new Set(callStatuses);
const awaitingAnswerStatuses: ReadonlySet<CallStatus> = new Set([
  "CREATED",
  "NOTIFYING",
  "RINGING",
]);
const acceptedStatuses: ReadonlySet<CallStatus> = new Set([
  "ACCEPTED",
  "JOINING",
  "ADULT_LOBBY",
  "ADULT_VERIFIED",
  "HANDOFF_CONFIRMED",
  "ACTIVE",
  "RECONNECTING",
  "ENDING",
]);
const terminalStatuses: ReadonlySet<CallStatus> = new Set([
  "ENDED",
  "DECLINED",
  "MISSED",
  "CANCELLED",
  "EXPIRED",
  "FAILED",
]);

export function isCallStatus(value: unknown): value is CallStatus {
  return typeof value === "string" && statusValues.has(value);
}

export function isAwaitingAnswer(status: CallStatus) {
  return awaitingAnswerStatuses.has(status);
}

export function isTerminalStatus(status: CallStatus) {
  return terminalStatuses.has(status);
}

export function isAcceptedStatus(status: CallStatus) {
  return acceptedStatuses.has(status);
}

export type CallView = {
  callId: CallId;
  status: CallStatus;
  version: number;
  authorityRevision: number;
  expiresAt: number;
  role: "caller" | "recipient";
  canAcknowledge: boolean;
  canAccept: boolean;
  canDecline: boolean;
  canCancel: boolean;
  childSafetyRequested?: true;
};

export type CallRecipient = {
  adultId: AdultId;
  label: string;
};

export type CallEnvironment = "development" | "test" | "preview" | "production";
export type CallPlatform = "ios" | "android";
export type CallDevicePlatform = CallPlatform | "web";

export type RegisteredDevice = {
  deviceId: string;
  platform: CallDevicePlatform;
  status: "active" | "revoked";
  version: number;
};

export type CallSummary = { callId: CallId };

export type CallCommandArgs = {
  callId: CallId;
  expectedVersion: number;
  requestId: string;
};

export type CreateCallArgs = {
  familyId: FamilyId;
  profileId: ProfileId;
  recipientAdultId: AdultId;
  requestId: string;
};

/**
 * The Convex adapter is deliberately unparseable here: reads return `unknown` so this module
 * validates them, while mutations return whatever the deployment returns because the coordinator
 * always re-reads canonical state afterwards.
 */
export type ForegroundCallsTransport = {
  registerDevice(args: { environment: CallEnvironment; platform: CallPlatform }): Promise<unknown>;
  recipients(args: { familyId: FamilyId; profileId: ProfileId }): Promise<unknown>;
  list(args: Record<string, never>): Promise<unknown>;
  detail(args: { callId: CallId }): Promise<unknown>;
  acknowledge(args: CallCommandArgs): Promise<unknown>;
  create(args: CreateCallArgs): Promise<unknown>;
  accept(args: CallCommandArgs): Promise<unknown>;
  decline(args: CallCommandArgs): Promise<unknown>;
  cancel(args: CallCommandArgs): Promise<unknown>;
};

const maxIdentifierLength = 128;
const maxViews = 50;
const maxRecipients = 50;
const maxLabelLength = 80;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOpaqueIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxIdentifierLength &&
    /^[A-Za-z0-9_-]+$/.test(value)
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isUtcMillis(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function safeLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  if (!label || label.length > maxLabelLength) return null;
  for (const character of label) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) return null;
  }
  return label;
}

export function parseCallView(value: unknown): CallView | null {
  if (!isRecord(value)) return null;
  const {
    callId,
    status,
    version,
    authorityRevision,
    expiresAt,
    role,
    canAcknowledge,
    canAccept,
    canDecline,
    canCancel,
    childSafetyRequested,
  } = value;
  if (!isOpaqueIdentifier(callId) || !isCallStatus(status)) return null;
  if (!isPositiveInteger(version) || !isPositiveInteger(authorityRevision)) return null;
  if (!isUtcMillis(expiresAt)) return null;
  if (role !== "caller" && role !== "recipient") return null;
  if (childSafetyRequested !== undefined && childSafetyRequested !== true) return null;
  if (
    typeof canAcknowledge !== "boolean" ||
    typeof canAccept !== "boolean" ||
    typeof canDecline !== "boolean" ||
    typeof canCancel !== "boolean"
  ) {
    return null;
  }
  return {
    callId: callId as CallId,
    status,
    version,
    authorityRevision,
    expiresAt,
    role,
    canAcknowledge,
    canAccept,
    canDecline,
    canCancel,
    ...(childSafetyRequested ? { childSafetyRequested } : {}),
  };
}

export function parseCallViews(value: unknown): CallView[] | null {
  if (!Array.isArray(value) || value.length > maxViews) return null;
  const views: CallView[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const view = parseCallView(item);
    if (!view || seen.has(view.callId)) return null;
    seen.add(view.callId);
    views.push(view);
  }
  return views;
}

export function parseCallRecipients(value: unknown): CallRecipient[] | null {
  if (!Array.isArray(value) || value.length > maxRecipients) return null;
  const recipients: CallRecipient[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) return null;
    const { adultId, label } = item;
    const safe = safeLabel(label);
    if (!isOpaqueIdentifier(adultId) || !safe || seen.has(adultId)) return null;
    seen.add(adultId);
    recipients.push({ adultId: adultId as AdultId, label: safe });
  }
  return recipients;
}

export function parseRegisteredDevice(value: unknown): RegisteredDevice | null {
  if (!isRecord(value)) return null;
  const { deviceId, platform, status, version } = value;
  if (!isOpaqueIdentifier(deviceId)) return null;
  if (platform !== "ios" && platform !== "android" && platform !== "web") return null;
  if (status !== "active" && status !== "revoked") return null;
  if (!isPositiveInteger(version)) return null;
  return { deviceId, platform, status, version };
}

export function parseCallSummary(value: unknown): CallSummary | null {
  if (!isRecord(value)) return null;
  if (!isOpaqueIdentifier(value.callId)) return null;
  return { callId: value.callId as CallId };
}

/** Only the candidate call key is ever taken from a deep link. Status, role and labels do not exist there. */
export function incomingCallKey(params: { callId?: string | string[] } | undefined): CallId | null {
  const value = params?.callId;
  if (!isOpaqueIdentifier(value)) return null;
  return value as CallId;
}

export function resolveCallEnvironment(value: string | undefined): CallEnvironment {
  switch (value) {
    case "development":
    case "test":
    case "preview":
    case "production":
      return value;
    default:
      return "development";
  }
}

export function nativeCallPlatform(value: string): CallPlatform | null {
  return value === "ios" || value === "android" ? value : null;
}

export type AdultAccess =
  { kind: "checking" } | { kind: "signed_out" } | { kind: "unverified" } | { kind: "ready" };

export function adultAccess(input: {
  authLoaded: boolean;
  signedIn: boolean | undefined;
  sessionId: string | null | undefined;
  convexLoading: boolean;
  convexAuthenticated: boolean;
}): AdultAccess {
  if (!input.authLoaded || input.convexLoading) return { kind: "checking" };
  if (!input.signedIn || !input.sessionId) return { kind: "signed_out" };
  if (!input.convexAuthenticated) return { kind: "unverified" };
  return { kind: "ready" };
}

export type CallActions = {
  acknowledge: boolean;
  accept: boolean;
  decline: boolean;
  cancel: boolean;
};

export function callActions(view: CallView, now: number): CallActions {
  const awaiting = isAwaitingAnswer(view.status);
  const expired = awaiting && view.expiresAt <= now;
  const incoming = view.role === "recipient" && isAwaitingAnswer(view.status);
  return {
    acknowledge: incoming && view.canAcknowledge && !expired,
    accept: incoming && view.status === "RINGING" && view.canAccept && !expired,
    decline: incoming && view.status === "RINGING" && view.canDecline && !expired,
    cancel:
      view.role === "caller" &&
      view.canCancel &&
      !isTerminalStatus(view.status) &&
      !(awaiting && expired),
  };
}

export type CallPresentation = {
  title: string;
  detail: string;
  tone: "info" | "success" | "warning" | "danger";
  terminal: boolean;
  accepted: boolean;
  expired: boolean;
};

export function callPresentation(view: CallView, now: number): CallPresentation {
  const caller = view.role === "caller";
  const expired = isAwaitingAnswer(view.status) && view.expiresAt <= now;
  if (expired) {
    return {
      title: "This call expired",
      detail: caller
        ? "The ringing window ended before the other adult answered."
        : "This incoming call expired before it could be answered.",
      tone: "warning",
      terminal: true,
      accepted: false,
      expired: true,
    };
  }

  const make = (
    title: string,
    detail: string,
    tone: CallPresentation["tone"],
  ): CallPresentation => ({
    title,
    detail,
    tone,
    terminal: isTerminalStatus(view.status),
    accepted: isAcceptedStatus(view.status),
    expired: false,
  });

  if (view.childSafetyRequested) {
    return make(
      "Child safety request",
      "A child asked for help or to stop during this family call.",
      "warning",
    );
  }

  switch (view.status) {
    case "CREATED":
      return make(
        caller ? "Starting the call" : "Incoming family call",
        "StoryTime is creating a private family call.",
        "info",
      );
    case "NOTIFYING":
      return make(
        caller ? "Calling…" : "Incoming family call",
        caller
          ? "StoryTime is sending this call to the other adult's registered phone."
          : "StoryTime is confirming this call with the server.",
        "info",
      );
    case "RINGING":
      return make(
        caller ? "Ringing" : "Incoming family call",
        caller
          ? "Waiting for the other adult to answer."
          : "Answer to let StoryTime verify this call before anything else happens.",
        "info",
      );
    case "ACCEPTED":
      return make(
        caller ? "Call accepted" : "You accepted this call",
        caller
          ? "The other adult accepted. Audio and video are not part of this step yet."
          : "Your answer is recorded on StoryTime. Audio and video are not part of this step yet.",
        "success",
      );
    case "JOINING":
      return make(
        "Joining the call",
        "Both adults are moving to the private adult lobby.",
        "success",
      );
    case "ADULT_LOBBY":
      return make(
        "Checking adults",
        "Both adults are in the private adult lobby. No child mode exists yet.",
        "success",
      );
    case "ADULT_VERIFIED":
      return make("Adults verified", "The adults passed the private lobby check.", "success");
    case "HANDOFF_CONFIRMED":
      return make(
        "Getting the story ready",
        "The handoff is confirmed. Both sides can enter the chapter waiting room.",
        "success",
      );
    case "ACTIVE":
      return make(
        "Family call active",
        "The chapter shows the current recording status.",
        "success",
      );
    case "RECONNECTING":
      return make("Reconnecting", "StoryTime is restoring this call.", "warning");
    case "ENDING":
      return make("Ending the call", "The call is closing.", "warning");
    case "ENDED":
      return make("Call ended", "This family call has ended.", "info");
    case "DECLINED":
      return make(
        caller ? "Call declined" : "You declined this call",
        caller ? "The other adult declined this call." : "You declined this family call.",
        "warning",
      );
    case "MISSED":
      return make(
        "No answer",
        "The other adult did not answer before the call expired.",
        "warning",
      );
    case "CANCELLED":
      return make(
        "Call cancelled",
        caller ? "You cancelled this call." : "The other adult cancelled this call.",
        "warning",
      );
    case "EXPIRED":
      return make("Call expired", "The call expired before it was answered.", "warning");
    case "FAILED":
      return make(
        "Call could not connect",
        "StoryTime could not carry this call forward. Start a new call to try again.",
        "danger",
      );
  }
}

export type CallsEntryStep =
  | { kind: "checking_auth" }
  | { kind: "signed_out" }
  | { kind: "unverified" }
  | { kind: "unsupported" }
  | { kind: "offline" }
  | { kind: "register" }
  | { kind: "registering" }
  | { kind: "device_error"; message: string; code: string | null }
  | { kind: "choose_profile" }
  | { kind: "loading_recipients" }
  | { kind: "recipients_error"; message: string }
  | { kind: "no_recipients" }
  | { kind: "ready" };

export type CallsEntryInput = {
  access: AdultAccess;
  platform: CallPlatform | null;
  online: boolean | null;
  device: DeviceState;
  recipients: RecipientsState;
  hasProfile: boolean;
};

export function callsEntryStep(input: CallsEntryInput): CallsEntryStep {
  switch (input.access.kind) {
    case "checking":
      return { kind: "checking_auth" };
    case "signed_out":
      return { kind: "signed_out" };
    case "unverified":
      return { kind: "unverified" };
    case "ready":
      break;
  }
  if (!input.platform) return { kind: "unsupported" };
  if (input.online === false) return { kind: "offline" };
  switch (input.device.kind) {
    case "idle":
      return { kind: "register" };
    case "registering":
      return { kind: "registering" };
    case "error":
      return { kind: "device_error", message: input.device.message, code: input.device.code };
    case "ready":
      break;
  }
  if (!input.hasProfile) return { kind: "choose_profile" };
  switch (input.recipients.kind) {
    case "idle":
    case "loading":
      return { kind: "loading_recipients" };
    case "error":
      return { kind: "recipients_error", message: input.recipients.message };
    case "ready":
      return input.recipients.items.length === 0 ? { kind: "no_recipients" } : { kind: "ready" };
  }
}

export type IncomingStep =
  | { kind: "checking_auth" }
  | { kind: "signed_out" }
  | { kind: "unverified" }
  | { kind: "invalid_link" }
  | { kind: "checking_call" }
  | { kind: "unavailable"; message: string }
  | { kind: "error"; message: string }
  | {
      kind: "incoming";
      view: CallView;
      presentation: CallPresentation;
      actions: CallActions;
      ready: boolean;
    }
  | { kind: "accepted"; view: CallView; presentation: CallPresentation }
  | { kind: "terminal"; view: CallView; presentation: CallPresentation };

export function incomingStep(input: {
  access: AdultAccess;
  callId: CallId | null;
  call: CallState;
  now: number;
}): IncomingStep {
  switch (input.access.kind) {
    case "checking":
      return { kind: "checking_auth" };
    case "signed_out":
      return { kind: "signed_out" };
    case "unverified":
      return { kind: "unverified" };
    case "ready":
      break;
  }
  if (!input.callId) return { kind: "invalid_link" };
  if (input.call.kind === "idle" || input.call.kind === "loading") return { kind: "checking_call" };
  if (input.call.kind === "error") return { kind: "error", message: input.call.message };
  const view = input.call.view;
  if (!view || view.callId !== input.callId || view.role !== "recipient") {
    return { kind: "unavailable", message: "This call is not available for this adult account." };
  }
  const presentation = callPresentation(view, input.now);
  if (presentation.expired || presentation.terminal) {
    return { kind: "terminal", view, presentation };
  }
  if (presentation.accepted) return { kind: "accepted", view, presentation };
  const actions = callActions(view, input.now);
  return {
    kind: "incoming",
    view,
    presentation,
    actions,
    ready: actions.accept || actions.decline,
  };
}

function isOfflineError(error: unknown) {
  return !(error instanceof ConvexError) && callErrorCode(error) === null;
}

function errorCode(error: unknown): string | null {
  if (error instanceof ConvexError) {
    const { data } = error;
    if (data && typeof data === "object" && "code" in data && typeof data.code === "string") {
      return data.code;
    }
    return null;
  }
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return null;
}

export function callErrorCode(error: unknown): string | null {
  return errorCode(error);
}

/**
 * Stable, redacted messages for every call failure. Provider or transport text is never shown.
 * Unknown codes fall back to a generic retry message so a new server code cannot leak detail.
 */
export function callErrorMessage(error: unknown): string {
  if (error instanceof Error && error.name === "InvalidCallPayload") {
    return "StoryTime received a call update it could not verify. Try again.";
  }
  switch (errorCode(error)) {
    case "device_environment_mismatch":
      return "This StoryTime build is set up for a different call environment.";
    case "device_session_required":
    case "authentication_required":
    case "adult_not_registered":
      return "Sign in again with an active adult account to use family calls.";
    case "device_binding_conflict":
      return "This phone is linked to another adult sign-in. Sign out and sign in again.";
    case "device_unavailable":
    case "call_device_unavailable":
      return "Set up family calls on this phone before continuing.";
    case "device_revoked":
      return "Calls were turned off for this phone. Set them up again.";
    case "call_access_denied":
      return "Your family access does not allow this call.";
    case "call_consent_unavailable":
      return "Parental consent for this child profile must be verified before a call.";
    case "call_entitlement_unavailable":
      return "This family has no adventure credit available for a call.";
    case "call_recipient_invalid":
      return "Choose another adult in your family.";
    case "call_recipient_device_unavailable":
      return "That adult has not set up family calls on their phone yet.";
    case "call_claimed":
      return "This call was answered on another device.";
    case "call_expired":
    case "call_deadline_pending":
      return "This call expired. Start a new call to try again.";
    case "call_version_conflict":
    case "call_request_conflict":
      return "This call changed. Review the latest state and try again.";
    case "call_transition_invalid":
      return "That action is not available for this call anymore.";
    case "call_delivery_unproven":
      return "StoryTime could not confirm that this call was shown on this phone. Wait for the call to appear, then retry.";
    case "call_intent_unavailable":
      return "The incoming call is no longer available. Ask the other adult to start again.";
    case "calls_unavailable":
      return "Family calls are not available in this build.";
    case "call_request_invalid":
      return "StoryTime could not prepare this call request. Try again.";
    case "call_conflict":
      return "Another family call is already active. Finish it before starting a new one.";
    case "call_chapter_unavailable":
      return "The story for this call is no longer available.";
    case "call_unavailable":
      return "This call is no longer available.";
    case "call_version_invalid":
      return "StoryTime could not read this call version. Retry.";
    default:
      return isOfflineError(error)
        ? "StoryTime could not reach the call service. Check your connection and try again."
        : "StoryTime could not finish this call step. Try again.";
  }
}

export function createCallRequestId(): string {
  const cryptoApi = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();
  const digits = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16));
  digits[12] = "4";
  digits[16] = ((Number.parseInt(digits[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  const value = digits.join("");
  return [
    value.slice(0, 8),
    value.slice(8, 12),
    value.slice(12, 16),
    value.slice(16, 20),
    value.slice(20),
  ].join("-");
}

export type CallTicket = {
  action: CallCommandKind;
  requestId: string;
  fingerprint: string;
};

/**
 * One stable request ID per unchanged intent. A transport failure keeps the ID so a retry after a
 * lost response reuses the server receipt; success or an explicit reset releases it.
 */
export function createCallCommand(newId: () => string) {
  let requestId: string | undefined;
  let fingerprint: string | undefined;
  let active: CallTicket | undefined;
  return {
    start(action: CallCommandKind, nextFingerprint: string): CallTicket | undefined {
      if (active) return undefined;
      if (!requestId || fingerprint !== nextFingerprint) {
        requestId = newId();
        fingerprint = nextFingerprint;
      }
      active = { action, requestId, fingerprint: nextFingerprint };
      return active;
    },
    finish(ticket: CallTicket, succeeded: boolean): boolean {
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
      requestId = undefined;
      fingerprint = undefined;
    },
    get pending(): CallTicket | null {
      return active ? { ...active } : null;
    },
  };
}

export type CallCommandKind = "start" | "acknowledge" | "accept" | "decline" | "cancel";

export type DeviceState =
  | { kind: "idle" }
  | { kind: "registering" }
  | { kind: "ready"; deviceId: string; platform: CallPlatform }
  | { kind: "error"; message: string; code: string | null };

export type RecipientsState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; items: CallRecipient[] }
  | { kind: "error"; message: string; code: string | null };

export type CallState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; view: CallView | null }
  | { kind: "error"; message: string; code: string | null };

export type CommandState =
  | { kind: "idle" }
  | { kind: "running"; action: CallCommandKind }
  | { kind: "error"; action: CallCommandKind; message: string; code: string | null };

export type CallsNotice = { kind: "info" | "warning" | "error"; message: string };

export type CallsState = {
  account: string | null;
  foreground: boolean;
  device: DeviceState;
  recipients: RecipientsState;
  call: CallState;
  command: CommandState;
  notice: CallsNotice | null;
};

export function initialCallsState(account: string | null = null): CallsState {
  return {
    account,
    foreground: true,
    device: { kind: "idle" },
    recipients: { kind: "idle" },
    call: { kind: "idle" },
    command: { kind: "idle" },
    notice: null,
  };
}

export type CommandOutcome =
  | { kind: "applied" }
  | { kind: "duplicate" }
  | { kind: "stale" }
  | {
      kind: "blocked";
      reason:
        "signed_out" | "not_foreground" | "not_visible" | "expired" | "not_allowed" | "device";
    }
  | { kind: "failed"; message: string; code: string | null };

export type ReadOutcome =
  | { kind: "applied"; view: CallView | null }
  | { kind: "stale" }
  | { kind: "failed"; message: string; code: string | null };

export type RecipientsOutcome =
  | { kind: "applied"; items: CallRecipient[] }
  | { kind: "stale" }
  | { kind: "failed"; message: string; code: string | null };

export type RegisterOutcome =
  | { kind: "applied" }
  | { kind: "stale" }
  | { kind: "failed"; message: string; code: string | null };

class InvalidCallPayload extends Error {
  constructor() {
    super("invalid_call_payload");
    this.name = "InvalidCallPayload";
  }
}

function chooseActiveView(views: CallView[]) {
  return views.find((view) => !isTerminalStatus(view.status)) ?? null;
}

function commandErrorState(action: CallCommandKind, error: unknown): CommandState {
  return {
    kind: "error",
    action,
    message: callErrorMessage(error),
    code: callErrorCode(error),
  };
}

export function createCallsCoordinator(options: {
  transport: ForegroundCallsTransport;
  newId: () => string;
  now?: () => number;
}) {
  const { transport } = options;
  const now = options.now ?? (() => Date.now());
  let state = initialCallsState();
  let epoch = 0;
  let disposed = false;
  let tokenSequence = 0;
  const tokens = new Map<string, number>();
  const listeners = new Set<(next: CallsState) => void>();
  let visibleIncomingCallId: string | null = null;
  const tickets = {
    start: createCallCommand(options.newId),
    acknowledge: createCallCommand(options.newId),
    accept: createCallCommand(options.newId),
    decline: createCallCommand(options.newId),
    cancel: createCallCommand(options.newId),
  };

  function emit() {
    if (disposed) return;
    for (const listener of listeners) listener(state);
  }

  function update(patch: Partial<CallsState>) {
    state = { ...state, ...patch };
    emit();
  }

  function operation(key?: string) {
    const startedEpoch = epoch;
    let token: number | undefined;
    if (key) {
      token = ++tokenSequence;
      tokens.set(key, token);
    }
    return {
      current() {
        if (disposed || startedEpoch !== epoch) return false;
        return token === undefined || tokens.get(key as string) === token;
      },
    };
  }

  async function readDetail(callId: CallId): Promise<CallView | null> {
    const raw = await transport.detail({ callId });
    if (raw === null) return null;
    const view = parseCallView(raw);
    if (!view || view.callId !== callId) throw new InvalidCallPayload();
    return view;
  }

  function applyRead(view: CallView | null) {
    update({ call: { kind: "ready", view } });
  }

  async function refreshCall(callId?: CallId | null): Promise<ReadOutcome> {
    if (!state.account) {
      return { kind: "failed", message: callErrorMessage(null), code: null };
    }
    // A command owns the fresh read that follows it; a poll started during the command must not
    // race that read with an older server snapshot.
    if (state.command.kind === "running") return { kind: "stale" };
    const op = operation("call");
    if (state.call.kind !== "ready") update({ call: { kind: "loading" } });
    try {
      let view: CallView | null;
      if (callId) {
        view = await readDetail(callId);
      } else {
        const raw = await transport.list({});
        if (!op.current()) return { kind: "stale" };
        const views = parseCallViews(raw);
        if (!views) throw new InvalidCallPayload();
        view = chooseActiveView(views);
      }
      if (!op.current()) return { kind: "stale" };
      applyRead(view);
      return { kind: "applied", view };
    } catch (error) {
      if (!op.current()) return { kind: "stale" };
      const message = callErrorMessage(error);
      const code = callErrorCode(error);
      if (state.call.kind === "ready" && state.call.view) {
        update({
          notice:
            state.notice ??
            ({ kind: "warning", message: `Could not refresh this call. ${message}` } as const),
        });
      } else {
        update({ call: { kind: "error", message, code } });
      }
      return { kind: "failed", message, code };
    }
  }

  const callReadKey = "call";
  function invalidateCallReads() {
    tokens.set(callReadKey, ++tokenSequence);
  }

  function finishCommand(view: CallView | null) {
    update({
      call: { kind: "ready", view },
      command: { kind: "idle" },
    });
  }

  function refreshCodes(code: string | null) {
    return (
      code === "call_claimed" ||
      code === "call_version_conflict" ||
      code === "call_expired" ||
      code === "call_deadline_pending" ||
      code === "call_transition_invalid" ||
      code === "call_delivery_unproven" ||
      code === "call_request_conflict"
    );
  }

  return {
    getState(): CallsState {
      return state;
    },
    subscribe(listener: (next: CallsState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    bindAccount(account: string | null) {
      if (state.account === account) return;
      epoch += 1;
      tokenSequence += 1;
      tokens.clear();
      visibleIncomingCallId = null;
      for (const ticket of Object.values(tickets)) ticket.cancel();
      state = initialCallsState(account);
      emit();
    },
    setForeground(active: boolean) {
      if (state.foreground === active) return;
      epoch += 1;
      tokenSequence += 1;
      tokens.clear();
      if (!active) visibleIncomingCallId = null;
      const patch: Partial<CallsState> = { foreground: active };
      if (state.device.kind === "registering") patch.device = { kind: "idle" };
      if (state.recipients.kind === "loading") patch.recipients = { kind: "idle" };
      if (state.call.kind === "loading") patch.call = { kind: "idle" };
      if (state.command.kind === "running") patch.command = { kind: "idle" };
      if (!active) patch.notice = null;
      update(patch);
    },
    setIncomingVisible(callId: CallId | null) {
      visibleIncomingCallId = callId;
    },
    clearNotice() {
      if (state.notice) update({ notice: null });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      epoch += 1;
      tokenSequence += 1;
      tokens.clear();
      for (const ticket of Object.values(tickets)) ticket.cancel();
      listeners.clear();
    },
    async register(args: {
      environment: CallEnvironment;
      platform: CallPlatform;
    }): Promise<RegisterOutcome> {
      if (!state.account) return { kind: "failed", message: callErrorMessage(null), code: null };
      const op = operation();
      update({ device: { kind: "registering" }, notice: null });
      try {
        const raw = await transport.registerDevice(args);
        if (!op.current()) return { kind: "stale" };
        const device = parseRegisteredDevice(raw);
        if (!device || device.platform !== args.platform) throw new InvalidCallPayload();
        if (device.status !== "active") {
          const message = "Calls were turned off for this phone. Set them up again.";
          update({ device: { kind: "error", message, code: "device_revoked" } });
          return { kind: "failed", message, code: "device_revoked" };
        }
        update({
          device: { kind: "ready", deviceId: device.deviceId, platform: args.platform },
          notice: null,
        });
        return { kind: "applied" };
      } catch (error) {
        if (!op.current()) return { kind: "stale" };
        const message = callErrorMessage(error);
        const code = callErrorCode(error);
        update({ device: { kind: "error", message, code } });
        return { kind: "failed", message, code };
      }
    },
    async loadRecipients(args: {
      familyId: FamilyId;
      profileId: ProfileId;
    }): Promise<RecipientsOutcome> {
      if (!state.account) {
        return { kind: "failed", message: callErrorMessage(null), code: null };
      }
      const op = operation("recipients");
      if (state.recipients.kind !== "ready") update({ recipients: { kind: "loading" } });
      try {
        const raw = await transport.recipients(args);
        if (!op.current()) return { kind: "stale" };
        const items = parseCallRecipients(raw);
        if (!items) throw new InvalidCallPayload();
        update({ recipients: { kind: "ready", items } });
        return { kind: "applied", items };
      } catch (error) {
        if (!op.current()) return { kind: "stale" };
        const message = callErrorMessage(error);
        const code = callErrorCode(error);
        update({ recipients: { kind: "error", message, code } });
        return { kind: "failed", message, code };
      }
    },
    refreshCall,
    async start(args: {
      familyId: FamilyId;
      profileId: ProfileId;
      recipientAdultId: AdultId;
    }): Promise<CommandOutcome> {
      if (!state.account) return { kind: "blocked", reason: "signed_out" };
      if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
      if (state.device.kind !== "ready") return { kind: "blocked", reason: "device" };
      if (state.command.kind === "running") return { kind: "duplicate" };
      const fingerprint = JSON.stringify([
        "start",
        args.familyId,
        args.profileId,
        args.recipientAdultId,
        state.device.deviceId,
      ]);
      const ticket = tickets.start.start("start", fingerprint);
      if (!ticket) return { kind: "duplicate" };
      const op = operation();
      invalidateCallReads();
      update({ command: { kind: "running", action: "start" }, notice: null });
      try {
        const raw = await transport.create({ ...args, requestId: ticket.requestId });
        if (!op.current()) {
          tickets.start.finish(ticket, false);
          return { kind: "stale" };
        }
        const summary = parseCallSummary(raw);
        let view: CallView | null = null;
        if (summary) {
          view = await readDetail(summary.callId);
        } else {
          const listRaw = await transport.list({});
          if (!op.current()) {
            tickets.start.finish(ticket, false);
            return { kind: "stale" };
          }
          const views = parseCallViews(listRaw);
          if (!views) throw new InvalidCallPayload();
          view = chooseActiveView(views);
        }
        if (!op.current()) {
          tickets.start.finish(ticket, false);
          return { kind: "stale" };
        }
        finishCommand(view);
        tickets.start.finish(ticket, true);
        return { kind: "applied" };
      } catch (error) {
        if (!op.current()) {
          tickets.start.finish(ticket, false);
          return { kind: "stale" };
        }
        const message = callErrorMessage(error);
        const code = callErrorCode(error);
        if (code === "call_request_conflict" || code === "call_request_invalid") {
          tickets.start.cancel();
        } else {
          tickets.start.finish(ticket, false);
        }
        update({ command: commandErrorState("start", error) });
        if (refreshCodes(code)) await refreshCall(null);
        return { kind: "failed", message, code };
      }
    },
    async acknowledge(view: CallView): Promise<CommandOutcome> {
      if (!state.account) return { kind: "blocked", reason: "signed_out" };
      if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
      if (state.command.kind === "running") return { kind: "duplicate" };
      if (visibleIncomingCallId !== view.callId) return { kind: "blocked", reason: "not_visible" };
      const actions = callActions(view, now());
      if (!actions.acknowledge) {
        return {
          kind: "blocked",
          reason:
            isAwaitingAnswer(view.status) && view.expiresAt <= now() ? "expired" : "not_allowed",
        };
      }
      const fingerprint = JSON.stringify(["acknowledge", view.callId, view.version]);
      const ticket = tickets.acknowledge.start("acknowledge", fingerprint);
      if (!ticket) return { kind: "duplicate" };
      const op = operation();
      invalidateCallReads();
      update({ command: { kind: "running", action: "acknowledge" }, notice: null });
      try {
        await transport.acknowledge({
          callId: view.callId,
          expectedVersion: view.version,
          requestId: ticket.requestId,
        });
        if (!op.current()) {
          tickets.acknowledge.finish(ticket, false);
          return { kind: "stale" };
        }
        const fresh = await readDetail(view.callId);
        if (!op.current()) {
          tickets.acknowledge.finish(ticket, false);
          return { kind: "stale" };
        }
        finishCommand(fresh);
        tickets.acknowledge.finish(ticket, true);
        return { kind: "applied" };
      } catch (error) {
        if (!op.current()) {
          tickets.acknowledge.finish(ticket, false);
          return { kind: "stale" };
        }
        const message = callErrorMessage(error);
        const code = callErrorCode(error);
        tickets.acknowledge.finish(ticket, false);
        update({ command: commandErrorState("acknowledge", error) });
        if (refreshCodes(code)) await refreshCall(view.callId);
        return { kind: "failed", message, code };
      }
    },
    async answer(view: CallView, choice: "accept" | "decline"): Promise<CommandOutcome> {
      if (!state.account) return { kind: "blocked", reason: "signed_out" };
      if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
      if (state.command.kind === "running") return { kind: "duplicate" };
      const actions = callActions(view, now());
      if (actions[choice] !== true) {
        return {
          kind: "blocked",
          reason:
            isAwaitingAnswer(view.status) && view.expiresAt <= now() ? "expired" : "not_allowed",
        };
      }
      const fingerprint = JSON.stringify([choice, view.callId, view.version]);
      const ticket = tickets[choice].start(choice, fingerprint);
      if (!ticket) return { kind: "duplicate" };
      const op = operation();
      invalidateCallReads();
      update({ command: { kind: "running", action: choice }, notice: null });
      try {
        await transport[choice]({
          callId: view.callId,
          expectedVersion: view.version,
          requestId: ticket.requestId,
        });
        if (!op.current()) {
          tickets[choice].finish(ticket, false);
          return { kind: "stale" };
        }
        // The mutation result is not a UI state. Only the fresh server read may claim acceptance.
        const fresh = await readDetail(view.callId);
        if (!op.current()) {
          tickets[choice].finish(ticket, false);
          return { kind: "stale" };
        }
        finishCommand(fresh);
        tickets[choice].finish(ticket, true);
        return { kind: "applied" };
      } catch (error) {
        if (!op.current()) {
          tickets[choice].finish(ticket, false);
          return { kind: "stale" };
        }
        const message = callErrorMessage(error);
        const code = callErrorCode(error);
        tickets[choice].finish(ticket, false);
        update({ command: commandErrorState(choice, error) });
        if (code === "call_claimed") {
          update({ notice: { kind: "error", message } });
        }
        if (refreshCodes(code)) await refreshCall(view.callId);
        return { kind: "failed", message, code };
      }
    },
    async cancelCall(view: CallView): Promise<CommandOutcome> {
      if (!state.account) return { kind: "blocked", reason: "signed_out" };
      if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
      if (state.command.kind === "running") return { kind: "duplicate" };
      const actions = callActions(view, now());
      if (!actions.cancel) {
        return {
          kind: "blocked",
          reason:
            isAwaitingAnswer(view.status) && view.expiresAt <= now() ? "expired" : "not_allowed",
        };
      }
      const fingerprint = JSON.stringify(["cancel", view.callId, view.version]);
      const ticket = tickets.cancel.start("cancel", fingerprint);
      if (!ticket) return { kind: "duplicate" };
      const op = operation();
      invalidateCallReads();
      update({ command: { kind: "running", action: "cancel" }, notice: null });
      try {
        await transport.cancel({
          callId: view.callId,
          expectedVersion: view.version,
          requestId: ticket.requestId,
        });
        if (!op.current()) {
          tickets.cancel.finish(ticket, false);
          return { kind: "stale" };
        }
        const fresh = await readDetail(view.callId);
        if (!op.current()) {
          tickets.cancel.finish(ticket, false);
          return { kind: "stale" };
        }
        finishCommand(fresh);
        tickets.cancel.finish(ticket, true);
        return { kind: "applied" };
      } catch (error) {
        if (!op.current()) {
          tickets.cancel.finish(ticket, false);
          return { kind: "stale" };
        }
        const message = callErrorMessage(error);
        const code = callErrorCode(error);
        tickets.cancel.finish(ticket, false);
        update({ command: commandErrorState("cancel", error) });
        if (refreshCodes(code)) await refreshCall(view.callId);
        return { kind: "failed", message, code };
      }
    },
    /** A terminal call stays visible until the adult explicitly starts planning another one. */
    startAnother() {
      tickets.start.cancel();
      update({ call: { kind: "idle" }, command: { kind: "idle" }, notice: null });
    },
  };
}

export type CallsCoordinator = ReturnType<typeof createCallsCoordinator>;
