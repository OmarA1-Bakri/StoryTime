import {
  callErrorCode,
  callErrorMessage,
  isCallStatus,
  type CallId,
  type CallStatus,
} from "./foregroundCalls";
import {
  AdultReverificationError,
  normalizeReverificationApiBaseUrl,
  type CallConfirmationPayload,
} from "./adultReverification";

/**
 * Mobile client for the unrecorded adult lobby (ST-205).
 *
 * The server is the only authority for presence, verification, recording decisions and handoff.
 * This module parses every server payload at the boundary, re-reads canonical state after every
 * command, keeps one request ID per unchanged intent, and invalidates any late media authorization
 * that resolves after the account, call authority, foreground state or screen changed.
 */

export const adultLobbyStatuses = ["ACCEPTED", "JOINING", "ADULT_LOBBY", "ADULT_VERIFIED"] as const;

const adultLobbyStatusSet: ReadonlySet<CallStatus> = new Set(adultLobbyStatuses);
const acceptedLobbyStatusSet: ReadonlySet<CallStatus> = new Set([
  "ACCEPTED",
  "JOINING",
  "ADULT_LOBBY",
  "ADULT_VERIFIED",
]);

export function isAdultLobbyStatus(status: CallStatus): boolean {
  return adultLobbyStatusSet.has(status);
}

export type AdultLobbyRole = "remote" | "nearby";

export type AdultLobbyView = {
  callId: CallId;
  status: CallStatus;
  version: number;
  authorityRevision: number;
  role: AdultLobbyRole;
  noticeVersion: string | null;
  remotePresent: boolean;
  nearbyPresent: boolean;
  remoteAccepted: boolean;
  nearbyAccepted: boolean;
  canJoin: boolean;
  canVerify: boolean;
  canAccept: boolean;
  canRefuse: boolean;
  canHandoff: boolean;
  canLeave: boolean;
};

export type LobbyExit = {
  callId: CallId;
  status: CallStatus;
  version: number;
  authorityRevision: number;
};

export type AdultLobbyMediaGrant = {
  token: string;
  serverUrl: string;
  expiresAt: number;
};

export type LobbyReadPayload =
  { kind: "ineligible" } | { kind: "eligible"; view: AdultLobbyView } | { kind: "invalid" };

const maxIdentifierLength = 160;
const maxNoticeVersionLength = 128;
const maxTokenLength = 8_192;
const localLiveKitHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOpaqueIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxIdentifierLength &&
    /^[A-Za-z0-9_:-]+$/.test(value)
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isUtcMillis(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNoticeVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxNoticeVersionLength &&
    value === value.trim()
  );
}

/** `null` is the contract's only ineligible answer; a malformed object is never treated as null. */
export function parseAdultLobbyView(value: unknown): AdultLobbyView | null {
  if (!isRecord(value)) return null;
  const {
    callId,
    status,
    version,
    authorityRevision,
    role,
    noticeVersion,
    remotePresent,
    nearbyPresent,
    remoteAccepted,
    nearbyAccepted,
    canJoin,
    canVerify,
    canAccept,
    canRefuse,
    canHandoff,
    canLeave,
  } = value;
  if (!isOpaqueIdentifier(callId) || !isCallStatus(status)) return null;
  if (!isPositiveInteger(version) || !isPositiveInteger(authorityRevision)) return null;
  if (role !== "remote" && role !== "nearby") return null;
  if (noticeVersion !== null && !isNoticeVersion(noticeVersion)) return null;
  if (
    typeof remotePresent !== "boolean" ||
    typeof nearbyPresent !== "boolean" ||
    typeof remoteAccepted !== "boolean" ||
    typeof nearbyAccepted !== "boolean" ||
    typeof canJoin !== "boolean" ||
    typeof canVerify !== "boolean" ||
    typeof canAccept !== "boolean" ||
    typeof canRefuse !== "boolean" ||
    typeof canHandoff !== "boolean" ||
    typeof canLeave !== "boolean"
  ) {
    return null;
  }
  return {
    callId: callId as CallId,
    status,
    version,
    authorityRevision,
    role,
    noticeVersion,
    remotePresent,
    nearbyPresent,
    remoteAccepted,
    nearbyAccepted,
    canJoin,
    canVerify,
    canAccept,
    canRefuse,
    canHandoff,
    canLeave,
  };
}

export function parseAdultLobbyRead(value: unknown): LobbyReadPayload {
  if (value === null) return { kind: "ineligible" };
  const view = parseAdultLobbyView(value);
  return view ? { kind: "eligible", view } : { kind: "invalid" };
}

export function parseLobbyExit(value: unknown): LobbyExit | null {
  if (!isRecord(value)) return null;
  const { callId, status, version, authorityRevision } = value;
  if (!isOpaqueIdentifier(callId) || !isCallStatus(status)) return null;
  if (!isPositiveInteger(version) || !isPositiveInteger(authorityRevision)) return null;
  return { callId: callId as CallId, status, version, authorityRevision };
}

function isLiveKitServerUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const local = url.protocol === "ws:" && localLiveKitHosts.has(url.hostname);
  if (url.protocol !== "wss:" && !local) return false;
  const noPath = url.pathname === "/" || url.pathname === "";
  return (
    noPath && url.username === "" && url.password === "" && url.search === "" && url.hash === ""
  );
}

export function parseAdultLobbyMediaGrant(value: unknown): AdultLobbyMediaGrant | null {
  if (!isRecord(value)) return null;
  const { token, serverUrl, expiresAt } = value;
  if (!isLiveKitServerUrl(serverUrl)) return null;
  if (typeof token !== "string" || token.length === 0 || token.length > maxTokenLength) return null;
  if (!isUtcMillis(expiresAt)) return null;
  return { token, serverUrl, expiresAt };
}

export type LobbyMediaFailure =
  | "invalid_request"
  | "session_rejected"
  | "denied"
  | "conflict"
  | "not_found"
  | "rate_limited"
  | "unavailable"
  | "network_error"
  | "malformed_response"
  | "configuration_error";

export type LobbyGrantResult =
  | { ok: true; grant: AdultLobbyMediaGrant }
  | { ok: false; failure: LobbyMediaFailure; retryAfterSeconds?: number };

export class LobbyMediaRequestError extends Error {
  readonly failure: LobbyMediaFailure;

  constructor(failure: LobbyMediaFailure, retryAfterSeconds?: number) {
    super(lobbyMediaFailureMessage(failure, retryAfterSeconds));
    this.name = "LobbyMediaRequestError";
    this.failure = failure;
  }
}

const defaultMediaTimeoutMs = 12_000;

function mediaFailureForStatus(status: number): LobbyMediaFailure {
  if (status === 400) return "invalid_request";
  if (status === 401) return "session_rejected";
  if (status === 403) return "denied";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  return "unavailable";
}

function readRetryAfter(response: Response): number {
  const value = Number(response.headers.get("retry-after"));
  return Number.isSafeInteger(value) && value >= 1 && value <= 3_600 ? value : 60;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Bearer-only media authorization for the native adult lobby. The caller's Clerk session token is
 * fresh in memory; no cookie, participant identity, role, room name or provider credential is
 * supplied by the client.
 */
export async function requestLobbyMediaGrant(input: {
  callId: CallId;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  sessionToken: string | null | undefined;
  apiBaseUrl?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<LobbyGrantResult> {
  const token = input.sessionToken?.trim();
  if (!token || token.length > maxTokenLength) return { ok: false, failure: "session_rejected" };
  if (
    !isOpaqueIdentifier(input.callId) ||
    !isPositiveInteger(input.expectedCallVersion) ||
    !isPositiveInteger(input.expectedAuthorityRevision)
  ) {
    return { ok: false, failure: "invalid_request" };
  }
  const baseUrl = normalizeReverificationApiBaseUrl(
    input.apiBaseUrl ?? process.env.EXPO_PUBLIC_STORYTIME_API_URL,
  );
  if (!baseUrl) return { ok: false, failure: "configuration_error" };
  if (input.signal?.aborted) return { ok: false, failure: "network_error" };

  const controller = new AbortController();
  const timeoutMs =
    typeof input.timeoutMs === "number" &&
    Number.isSafeInteger(input.timeoutMs) &&
    input.timeoutMs > 0
      ? input.timeoutMs
      : defaultMediaTimeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort();
  input.signal?.addEventListener("abort", forwardAbort, { once: true });

  let response: Response;
  try {
    response = await (input.fetch ?? fetch)(`${baseUrl}/api/livekit/token`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        callId: input.callId,
        expectedCallVersion: input.expectedCallVersion,
        expectedAuthorityRevision: input.expectedAuthorityRevision,
      }),
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
  } catch {
    return { ok: false, failure: "network_error" };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", forwardAbort);
  }

  if (response.status === 429) {
    return { ok: false, failure: "rate_limited", retryAfterSeconds: readRetryAfter(response) };
  }
  if (response.status !== 200) {
    return { ok: false, failure: mediaFailureForStatus(response.status) };
  }
  const grant = parseAdultLobbyMediaGrant(await readJson(response));
  return grant ? { ok: true, grant } : { ok: false, failure: "malformed_response" };
}

export function lobbyMediaFailureMessage(
  failure: LobbyMediaFailure,
  retryAfterSeconds?: number,
): string {
  switch (failure) {
    case "session_rejected":
      return "Your adult sign-in has expired. Sign in again to join the adult lobby.";
    case "denied":
      return "Camera and microphone access was denied by this phone or by StoryTime. Allow both to join the unrecorded adult lobby.";
    case "conflict":
      return "This adult lobby changed before camera and microphone started. Review the call and try again.";
    case "not_found":
    case "unavailable":
      return "Adult-lobby media is not available in this build.";
    case "rate_limited":
      return retryAfterSeconds === undefined
        ? "Too many adult-lobby attempts. Try again shortly."
        : `Too many adult-lobby attempts. Try again in ${retryAfterSeconds} seconds.`;
    case "invalid_request":
    case "malformed_response":
    case "network_error":
      return "StoryTime could not start camera and microphone. Check your connection and try again.";
    case "configuration_error":
      return "Adult-lobby media is not set up in this build.";
  }
}

export type LobbyTone = "info" | "success" | "warning" | "danger";

export type LobbyPresentation = {
  title: string;
  detail: string;
  tone: LobbyTone;
  mediaAllowed: boolean;
};

const closedLobby: LobbyPresentation = {
  title: "Adult lobby closed",
  detail: "The unrecorded adult lobby is closed for this call.",
  tone: "warning",
  mediaAllowed: false,
};

/** Truthful copy derived only from the canonical server view. */
export function lobbyPresentation(view: AdultLobbyView | null): LobbyPresentation {
  if (!view) {
    return {
      title: "Adult lobby not available",
      detail:
        "No unrecorded adult lobby is open for this adult account on this phone. Nothing is recorded.",
      tone: "warning",
      mediaAllowed: false,
    };
  }
  const make = (
    title: string,
    detail: string,
    tone: LobbyTone,
    mediaAllowed = true,
  ): LobbyPresentation => ({ title, detail, tone, mediaAllowed });
  switch (view.status) {
    case "ACCEPTED":
      return make(
        "Call accepted",
        "Open the unrecorded adult lobby when you are both ready. No child can join and nothing is recorded.",
        "info",
      );
    case "JOINING":
      return make(
        "Joining the adult lobby",
        "Both adults join the unrecorded lobby before any verification or recording decision. This lobby is never recorded.",
        "info",
      );
    case "ADULT_LOBBY":
      return make(
        "Both adults are here",
        "The lobby is unrecorded. Confirm this is the adult you expected before any recording decision.",
        "success",
      );
    case "ADULT_VERIFIED":
      return make(
        "Adults verified",
        "The lobby is still unrecorded. Each adult separately decides whether this chapter may be recorded.",
        "success",
      );
    case "HANDOFF_CONFIRMED":
      return make(
        "Handoff confirmed",
        "The server confirmed the handoff. The unrecorded lobby closed and camera and microphone stop; recording is a separate server-authoritative step.",
        "success",
        false,
      );
    case "ACTIVE":
      return make(
        "Chapter active",
        "The unrecorded adult lobby is closed. Recording state is shown in the chapter, never here.",
        "success",
        false,
      );
    case "RECONNECTING":
      return make(
        "Call reconnecting",
        "The adult lobby is paused in this view. Camera and microphone stay off until the call is restored.",
        "warning",
        false,
      );
    case "ENDING":
      return make(
        "Call ending",
        "The adult lobby is closing. Camera and microphone are turned off.",
        "warning",
        false,
      );
    case "ENDED":
      return make(
        "Call ended",
        "The adult lobby is closed. Nothing in this lobby was recorded.",
        "info",
        false,
      );
    case "DECLINED":
      return make("Call declined", "Neither adult joined the unrecorded lobby.", "info", false);
    case "MISSED":
    case "EXPIRED":
    case "CANCELLED":
    case "FAILED":
      return closedLobby;
    case "CREATED":
    case "NOTIFYING":
    case "RINGING":
      return {
        title: "Adult lobby not open yet",
        detail: "The call must be answered before the unrecorded adult lobby can open.",
        tone: "info",
        mediaAllowed: false,
      };
  }
}

export function lobbyErrorMessage(error: unknown): string {
  if (error == null) return "Your adult sign-in has expired. Sign in again to continue.";
  if (error instanceof AdultReverificationError) return error.message;
  if (error instanceof LobbyMediaRequestError) return error.message;
  if (error instanceof Error && error.name === "InvalidLobbyPayload") {
    return "StoryTime received an adult lobby update it could not verify. Try again.";
  }
  switch (callErrorCode(error)) {
    case "call_lobby_closed":
      return "This adult lobby is closed. Nothing was recorded; camera and microphone are off.";
    case "call_lobby_exit_forbidden":
      return "Only the two adults on this call can leave this adult lobby.";
    case "call_unavailable":
      return "This call is no longer available.";
    case "call_version_invalid":
      return "StoryTime could not read this call version. Review the call and try again.";
    case "call_authority_changed":
      return "This call's adult authority changed. Camera and microphone are off; start again from the call.";
    case "call_version_conflict":
    case "call_lobby_conflict":
      return "This adult lobby changed. Review the latest state and try again.";
    case "call_lobby_incomplete":
      return "Both adults must be connected in the lobby before this check.";
    case "call_lobby_verifier_invalid":
      return "Only the nearby adult who answered this call can verify it.";
    case "call_lobby_confirmation_required":
      return "Confirm this is the adult you expected before continuing.";
    case "call_lobby_evidence_invalid":
      return "StoryTime could not verify this lobby update. Try again.";
    case "call_transport_denied":
    case "call_access_denied":
      return "Your family access does not allow this adult lobby.";
    case "call_device_unavailable":
    case "device_unavailable":
      return "Set up family calls on this phone before joining the adult lobby.";
    case "recording_notice_stale":
      return "The recording notice changed. Review the current notice before deciding.";
    case "recording_request_conflict":
    case "recording_request_invalid":
    case "recording_version_invalid":
      return "This recording decision changed. Review the latest state and try again.";
    case "recording_authority_changed":
      return "The call's recording authority changed. Camera and microphone are off.";
    case "recording_handoff_committed":
      return "The handoff was already confirmed by the server.";
    case "recording_caller_unverified":
      return "The caller could not be confirmed. Verify the adult in the lobby first.";
    case "recording_handoff_actor_invalid":
      return "Only the nearby adult who answered this call can confirm the handoff.";
    case "recording_device_unavailable":
      return "This phone is not the device that answered the call. Use that phone for the adult lobby.";
    case "recording_unavailable":
      return "Recording choices are not available for this chapter.";
    case "recent_authentication_required":
      return "Confirm your own adult sign-in again to continue.";
    default:
      return callErrorMessage(error);
  }
}

export type LobbyStopReason =
  | "left"
  | "authority"
  | "handoff"
  | "ended"
  | "account"
  | "background"
  | "denied"
  | "error"
  | "unmount";

export function lobbyStopMessage(reason: LobbyStopReason): string {
  switch (reason) {
    case "left":
      return "You left the unrecorded adult lobby. The family call was cancelled and camera and microphone are off.";
    case "authority":
      return "The call's adult authority changed. Camera and microphone are off.";
    case "handoff":
      return "The handoff is confirmed. Camera and microphone are off and the lobby is closed.";
    case "ended":
      return "The adult lobby closed. Camera and microphone are off.";
    case "account":
      return "The adult account changed. Camera and microphone are off.";
    case "background":
      return "StoryTime paused camera and microphone while the app is in the background.";
    case "denied":
      return "Camera or microphone access was denied. Allow both in this phone's settings, then try again.";
    case "unmount":
      return "The adult lobby closed on this screen. Camera and microphone are off.";
    case "error":
      return "Camera and microphone stopped. Check your connection and try again.";
  }
}

export type LobbyTracks = { microphone: boolean; camera: boolean };

export type LobbyConnection = "connecting" | "connected" | "reconnecting";

export type LobbyMediaState =
  | { kind: "idle" }
  | { kind: "authorizing" }
  | {
      kind: "live";
      grant: AdultLobbyMediaGrant;
      connection: LobbyConnection;
      tracks: LobbyTracks;
    }
  | { kind: "stopped"; reason: LobbyStopReason; message: string };

export type LobbyReadState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; view: AdultLobbyView | null }
  | { kind: "error"; message: string; code: string | null };

export type LobbyCommandKind = "verify" | "accept" | "refuse" | "handoff" | "leave";

export type LobbyCommandState =
  | { kind: "idle" }
  | { kind: "running"; action: LobbyCommandKind }
  | { kind: "error"; action: LobbyCommandKind; message: string; code: string | null };

export type LobbyNotice = { kind: "info" | "success" | "warning" | "error"; message: string };

export type AdultLobbyState = {
  account: string | null;
  foreground: boolean;
  callId: CallId | null;
  read: LobbyReadState;
  command: LobbyCommandState;
  media: LobbyMediaState;
  notice: LobbyNotice | null;
};

export function initialAdultLobbyState(account: string | null = null): AdultLobbyState {
  return {
    account,
    foreground: true,
    callId: null,
    read: { kind: "idle" },
    command: { kind: "idle" },
    media: { kind: "idle" },
    notice: null,
  };
}

export type LobbyCommandArgs = {
  callId: CallId;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
};

export type LobbyDecisionArgs = LobbyCommandArgs & { noticeVersion: string };

export type LobbyProofCommand =
  | { action: "adultLobby:verify"; payload: CallConfirmationPayload }
  | { action: "recordingOps:confirmHandoff"; payload: CallConfirmationPayload };

export type AdultLobbyTransport = {
  read(args: { callId: CallId }): Promise<unknown>;
  leave(args: LobbyCommandArgs): Promise<unknown>;
  verify(
    args: LobbyCommandArgs & { callerConfirmed: true; recentAuthProof: string },
  ): Promise<unknown>;
  accept(args: LobbyDecisionArgs): Promise<unknown>;
  refuse(args: LobbyDecisionArgs): Promise<unknown>;
  confirmHandoff(
    args: LobbyCommandArgs & { callerConfirmed: true; recentAuthProof: string },
  ): Promise<unknown>;
};

export type AdultLobbyMediaAuthorization = {
  fetchGrant(
    args: { callId: CallId; expectedCallVersion: number; expectedAuthorityRevision: number },
    signal: AbortSignal,
  ): Promise<unknown>;
};

export type LobbyOutcome =
  | { kind: "applied" }
  | { kind: "stale" }
  | {
      kind: "blocked";
      reason: "signed_out" | "not_foreground" | "not_eligible" | "not_allowed" | "busy";
    }
  | { kind: "failed"; message: string; code: string | null };

export type LobbyReadOutcome =
  | { kind: "applied"; view: AdultLobbyView | null }
  | { kind: "stale" }
  | { kind: "failed"; message: string; code: string | null };

type LobbyTicket = {
  requestId: string;
  fingerprint: string;
};

/**
 * One stable request ID per unchanged intent. A failed transport keeps the ID so a retry reuses the
 * server receipt; a changed binding or a successful command releases it.
 */
export function createLobbyCommand(newId: () => string) {
  let requestId: string | undefined;
  let fingerprint: string | undefined;
  let active: LobbyTicket | undefined;
  return {
    start(nextFingerprint: string): LobbyTicket | null {
      if (active) return null;
      if (!requestId || fingerprint !== nextFingerprint) {
        requestId = newId();
        fingerprint = nextFingerprint;
      }
      active = { requestId, fingerprint: nextFingerprint };
      return active;
    },
    finish(ticket: LobbyTicket, succeeded: boolean): boolean {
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
  };
}

class InvalidLobbyPayload extends Error {
  constructor() {
    super("invalid_lobby_payload");
    this.name = "InvalidLobbyPayload";
  }
}

function commandFingerprint(view: AdultLobbyView, extra = ""): string {
  return `${view.callId}:${view.version}:${view.authorityRevision}:${extra}`;
}

function stopReasonForStatus(status: CallStatus): LobbyStopReason {
  if (status === "HANDOFF_CONFIRMED" || status === "ACTIVE") return "handoff";
  return "ended";
}

export function mediaAllowsStatus(status: CallStatus): boolean {
  return acceptedLobbyStatusSet.has(status);
}

export function createAdultLobbyCoordinator(options: {
  transport: AdultLobbyTransport;
  media: AdultLobbyMediaAuthorization;
  prove: (command: LobbyProofCommand) => Promise<string>;
  newId: () => string;
  now?: () => number;
}) {
  const { transport, media } = options;
  const now = options.now ?? (() => Date.now());
  let state = initialAdultLobbyState();
  let epoch = 0;
  let disposed = false;
  let tokenSequence = 0;
  const tokens = new Map<string, number>();
  const listeners = new Set<(next: AdultLobbyState) => void>();
  const tickets = {
    verify: createLobbyCommand(options.newId),
    accept: createLobbyCommand(options.newId),
    refuse: createLobbyCommand(options.newId),
    handoff: createLobbyCommand(options.newId),
    leave: createLobbyCommand(options.newId),
  };
  let joinController: AbortController | null = null;
  let mediaBinding: { callId: CallId; authorityRevision: number; account: string } | null = null;

  function emit() {
    if (disposed) return;
    for (const listener of listeners) listener(state);
  }

  function update(patch: Partial<AdultLobbyState>) {
    state = { ...state, ...patch };
    emit();
  }

  function operation(key: "read" | "join" | "command") {
    const startedEpoch = epoch;
    const token = ++tokenSequence;
    tokens.set(key, token);
    return {
      current() {
        return !disposed && startedEpoch === epoch && tokens.get(key) === token;
      },
    };
  }

  function currentView(): AdultLobbyView | null {
    return state.read.kind === "ready" ? state.read.view : null;
  }

  function stopMedia(reason: LobbyStopReason, message = lobbyStopMessage(reason)) {
    joinController?.abort();
    joinController = null;
    mediaBinding = null;
    if (state.media.kind === "idle" && reason === "unmount") return;
    if (state.media.kind === "stopped" && state.media.reason === reason) return;
    update({ media: { kind: "stopped", reason, message } });
  }

  function reconcileMedia(view: AdultLobbyView | null) {
    if (!mediaBinding) return;
    if (state.media.kind !== "live" && state.media.kind !== "authorizing") {
      mediaBinding = null;
      return;
    }
    if (!view) {
      stopMedia("ended");
      return;
    }
    if (!mediaAllowsStatus(view.status)) {
      stopMedia(stopReasonForStatus(view.status));
      return;
    }
    if (
      view.callId !== mediaBinding.callId ||
      view.authorityRevision !== mediaBinding.authorityRevision
    ) {
      stopMedia("authority");
    }
  }

  function applyRead(view: AdultLobbyView | null) {
    update({ read: { kind: "ready", view } });
    reconcileMedia(view);
  }

  async function readNow(): Promise<LobbyReadOutcome> {
    const callId = state.callId;
    if (!callId || !state.account) {
      return { kind: "failed", message: lobbyErrorMessage(null), code: null };
    }
    const op = operation("read");
    if (state.read.kind !== "ready") update({ read: { kind: "loading" } });
    try {
      const raw = await transport.read({ callId });
      if (!op.current()) return { kind: "stale" };
      const parsed = parseAdultLobbyRead(raw);
      if (parsed.kind === "invalid") throw new InvalidLobbyPayload();
      const view = parsed.kind === "eligible" ? parsed.view : null;
      if (view && view.callId !== callId) throw new InvalidLobbyPayload();
      applyRead(view);
      return { kind: "applied", view };
    } catch (error) {
      if (!op.current()) return { kind: "stale" };
      const message = lobbyErrorMessage(error);
      const code = callErrorCode(error);
      const lastView = currentView();
      if (lastView) {
        update({
          notice:
            state.notice ??
            ({
              kind: "warning",
              message: `Could not refresh the adult lobby. ${message}`,
            } as const),
        });
      } else {
        update({ read: { kind: "error", message, code } });
      }
      return { kind: "failed", message, code };
    }
  }

  function commandError(
    action: LobbyCommandKind,
    error: unknown,
  ): Extract<LobbyCommandState, { kind: "error" }> {
    return {
      kind: "error",
      action,
      message: lobbyErrorMessage(error),
      code: callErrorCode(error),
    };
  }

  async function runGuarded(
    action: LobbyCommandKind,
    ticket: LobbyTicket,
    run: () => Promise<void>,
  ): Promise<LobbyOutcome> {
    const op = operation("command");
    update({ command: { kind: "running", action }, notice: null });
    try {
      await run();
      if (!op.current()) return { kind: "stale" };
      return { kind: "applied" };
    } catch (error) {
      if (!op.current()) return { kind: "stale" };
      const next = commandError(action, error);
      update({ command: next });
      tickets[action].finish(ticket, false);
      return { kind: "failed", message: next.message, code: next.code };
    }
  }

  return {
    getState(): AdultLobbyState {
      return state;
    },
    subscribe(listener: (next: AdultLobbyState) => void) {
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
      joinController?.abort();
      joinController = null;
      mediaBinding = null;
      for (const ticket of Object.values(tickets)) ticket.cancel();
      state = initialAdultLobbyState(account);
      emit();
    },
    setForeground(active: boolean) {
      if (state.foreground === active) return;
      epoch += 1;
      tokenSequence += 1;
      tokens.clear();
      joinController?.abort();
      joinController = null;
      const patch: Partial<AdultLobbyState> = { foreground: active };
      if (!active) {
        if (state.media.kind === "live" || state.media.kind === "authorizing") {
          mediaBinding = null;
          patch.media = {
            kind: "stopped",
            reason: "background",
            message: lobbyStopMessage("background"),
          };
        }
        if (state.command.kind === "running") patch.command = { kind: "idle" };
        if (state.read.kind === "loading") patch.read = { kind: "idle" };
        patch.notice = null;
      }
      update(patch);
    },
    clearNotice() {
      if (state.notice) update({ notice: null });
    },
    async open(callId: CallId): Promise<LobbyReadOutcome> {
      if (disposed || !state.account) {
        return { kind: "failed", message: lobbyErrorMessage(null), code: null };
      }
      if (state.callId !== callId) {
        epoch += 1;
        tokenSequence += 1;
        tokens.clear();
        joinController?.abort();
        joinController = null;
        mediaBinding = null;
        for (const ticket of Object.values(tickets)) ticket.cancel();
        state = {
          ...initialAdultLobbyState(state.account),
          foreground: state.foreground,
          callId,
        };
        emit();
      }
      return readNow();
    },
    close() {
      if (state.callId === null && state.media.kind === "idle") return;
      joinController?.abort();
      joinController = null;
      mediaBinding = null;
      epoch += 1;
      tokenSequence += 1;
      tokens.clear();
      for (const ticket of Object.values(tickets)) ticket.cancel();
      state = {
        ...initialAdultLobbyState(state.account),
        foreground: state.foreground,
        media: { kind: "stopped", reason: "ended", message: lobbyStopMessage("ended") },
      };
      emit();
    },
    dispose() {
      if (disposed) return;
      joinController?.abort();
      joinController = null;
      mediaBinding = null;
      epoch += 1;
      tokenSequence += 1;
      tokens.clear();
      for (const ticket of Object.values(tickets)) ticket.cancel();
      if (state.media.kind === "live" || state.media.kind === "authorizing") {
        state = {
          ...state,
          media: { kind: "stopped", reason: "unmount", message: lobbyStopMessage("unmount") },
        };
      }
      disposed = true;
      listeners.clear();
    },
    refresh(): Promise<LobbyReadOutcome> {
      if (disposed) return Promise.resolve({ kind: "stale" as const });
      if (state.command.kind === "running") return Promise.resolve({ kind: "stale" as const });
      return readNow();
    },
    async join(): Promise<LobbyOutcome> {
      if (disposed) return { kind: "stale" };
      if (!state.account) return { kind: "blocked", reason: "signed_out" };
      if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
      const view = currentView();
      if (!view) return { kind: "blocked", reason: "not_eligible" };
      if (!view.canJoin) return { kind: "blocked", reason: "not_allowed" };
      if (state.command.kind === "running") return { kind: "blocked", reason: "busy" };
      if (state.media.kind === "live" || state.media.kind === "authorizing") {
        return { kind: "blocked", reason: "busy" };
      }
      const op = operation("join");
      const controller = new AbortController();
      joinController?.abort();
      joinController = controller;
      const binding = {
        callId: view.callId,
        authorityRevision: view.authorityRevision,
        account: state.account,
      };
      mediaBinding = binding;
      update({ media: { kind: "authorizing" }, notice: null });
      try {
        const raw = await media.fetchGrant(
          {
            callId: view.callId,
            expectedCallVersion: view.version,
            expectedAuthorityRevision: view.authorityRevision,
          },
          controller.signal,
        );
        if (!op.current() || controller.signal.aborted) return { kind: "stale" };
        const grant = parseAdultLobbyMediaGrant(raw);
        if (!grant || grant.expiresAt <= now()) throw new InvalidLobbyPayload();
        const latest = currentView();
        if (
          !latest ||
          latest.callId !== binding.callId ||
          latest.authorityRevision !== binding.authorityRevision ||
          !latest.canJoin
        ) {
          stopMedia(latest ? "authority" : "ended");
          return { kind: "stale" };
        }
        joinController = null;
        update({
          media: {
            kind: "live",
            grant,
            connection: "connecting",
            tracks: { microphone: false, camera: false },
          },
          notice: null,
        });
        return { kind: "applied" };
      } catch (error) {
        if (!op.current()) return { kind: "stale" };
        joinController = null;
        mediaBinding = null;
        // A grant failure is an authorization or connectivity failure, never proof that this phone
        // denied camera or microphone access. Only the LiveKit room reports a device denial.
        const message = lobbyErrorMessage(error);
        update({
          media: { kind: "stopped", reason: "error", message },
          notice: { kind: "error", message },
        });
        return { kind: "failed", message, code: callErrorCode(error) };
      }
    },
    reportConnection(connection: LobbyConnection) {
      if (state.media.kind !== "live") return;
      if (state.media.connection === connection) return;
      update({ media: { ...state.media, connection } });
    },
    reportTracks(tracks: LobbyTracks) {
      if (state.media.kind !== "live") return;
      const current = state.media.tracks;
      if (current.microphone === tracks.microphone && current.camera === tracks.camera) return;
      update({ media: { ...state.media, tracks: { ...tracks } } });
    },
    reportMediaFailure(reason: "denied" | "error", detail?: string) {
      if (state.media.kind !== "live" && state.media.kind !== "authorizing") return;
      const message = detail ?? lobbyStopMessage(reason);
      update({ media: { kind: "stopped", reason, message }, notice: { kind: "error", message } });
    },
    async leave(): Promise<LobbyOutcome> {
      if (disposed) return { kind: "stale" };
      if (!state.account) return { kind: "blocked", reason: "signed_out" };
      const view = currentView();
      if (!view) {
        stopMedia("left");
        update({ read: { kind: "ready", view: null } });
        return { kind: "applied" };
      }
      if (state.command.kind === "running") return { kind: "blocked", reason: "busy" };
      const ticket = tickets.leave.start(commandFingerprint(view, "leave"));
      if (!ticket) return { kind: "blocked", reason: "busy" };
      // Leaving is a safety action: local capture stops immediately even if the server response is
      // lost. Rejoining requires a fresh server-granted token.
      stopMedia("left");
      const outcome = await runGuarded("leave", ticket, async () => {
        const raw = await transport.leave({
          callId: view.callId,
          expectedCallVersion: view.version,
          expectedAuthorityRevision: view.authorityRevision,
          requestId: ticket.requestId,
        });
        const exit = parseLobbyExit(raw);
        if (!exit || exit.callId !== view.callId) throw new InvalidLobbyPayload();
        tickets.leave.finish(ticket, true);
        update({
          command: { kind: "idle" },
          read: { kind: "ready", view: null },
          notice: { kind: "info", message: lobbyStopMessage("left") },
        });
      });
      if (outcome.kind === "failed") {
        const read = await readNow();
        if (read.kind === "applied" && read.view === null) {
          tickets.leave.cancel();
          update({ command: { kind: "idle" } });
          return { kind: "applied" };
        }
      }
      return outcome;
    },
    async verify(): Promise<LobbyOutcome> {
      if (disposed) return { kind: "stale" };
      if (!state.account) return { kind: "blocked", reason: "signed_out" };
      if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
      const view = currentView();
      if (!view) return { kind: "blocked", reason: "not_eligible" };
      if (!view.canVerify) return { kind: "blocked", reason: "not_allowed" };
      if (state.command.kind === "running") return { kind: "blocked", reason: "busy" };
      const ticket = tickets.verify.start(commandFingerprint(view, "verify"));
      if (!ticket) return { kind: "blocked", reason: "busy" };
      const op = operation("command");
      update({ command: { kind: "running", action: "verify" }, notice: null });
      try {
        const proof = await options.prove({
          action: "adultLobby:verify",
          payload: {
            callId: view.callId,
            expectedCallVersion: view.version,
            expectedAuthorityRevision: view.authorityRevision,
            requestId: ticket.requestId,
            callerConfirmed: true,
          },
        });
        if (!op.current()) return { kind: "stale" };
        await transport.verify({
          callId: view.callId,
          expectedCallVersion: view.version,
          expectedAuthorityRevision: view.authorityRevision,
          requestId: ticket.requestId,
          callerConfirmed: true,
          recentAuthProof: proof,
        });
        if (!op.current()) return { kind: "stale" };
        tickets.verify.finish(ticket, true);
        update({ command: { kind: "idle" } });
        await readNow();
        return { kind: "applied" };
      } catch (error) {
        if (!op.current()) return { kind: "stale" };
        const next = commandError("verify", error);
        update({ command: next });
        // A reverification failure happens before the mutation, so there is nothing to recover.
        // Any other failure may hide a committed verification, so read the authoritative view.
        if (!(error instanceof AdultReverificationError)) {
          const read = await readNow();
          if (
            read.kind === "applied" &&
            read.view?.status === "ADULT_VERIFIED" &&
            read.view.authorityRevision === view.authorityRevision
          ) {
            tickets.verify.cancel();
            update({ command: { kind: "idle" } });
            return { kind: "applied" };
          }
        }
        tickets.verify.finish(ticket, false);
        return { kind: "failed", message: next.message, code: next.code };
      }
    },
    async accept(): Promise<LobbyOutcome> {
      return decide("accept");
    },
    async refuse(): Promise<LobbyOutcome> {
      return decide("refuse");
    },
    async confirmHandoff(): Promise<LobbyOutcome> {
      if (disposed) return { kind: "stale" };
      if (!state.account) return { kind: "blocked", reason: "signed_out" };
      if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
      const view = currentView();
      if (!view) return { kind: "blocked", reason: "not_eligible" };
      if (!view.canHandoff) return { kind: "blocked", reason: "not_allowed" };
      if (state.command.kind === "running") return { kind: "blocked", reason: "busy" };
      const ticket = tickets.handoff.start(commandFingerprint(view, "handoff"));
      if (!ticket) return { kind: "blocked", reason: "busy" };
      const op = operation("command");
      update({ command: { kind: "running", action: "handoff" }, notice: null });
      try {
        const proof = await options.prove({
          action: "recordingOps:confirmHandoff",
          payload: {
            callId: view.callId,
            expectedCallVersion: view.version,
            expectedAuthorityRevision: view.authorityRevision,
            requestId: ticket.requestId,
            callerConfirmed: true,
          },
        });
        if (!op.current()) return { kind: "stale" };
        await transport.confirmHandoff({
          callId: view.callId,
          expectedCallVersion: view.version,
          expectedAuthorityRevision: view.authorityRevision,
          requestId: ticket.requestId,
          callerConfirmed: true,
          recentAuthProof: proof,
        });
        if (!op.current()) return { kind: "stale" };
        tickets.handoff.finish(ticket, true);
        stopMedia("handoff");
        update({
          command: { kind: "idle" },
          notice: {
            kind: "success",
            message: "The server confirmed the handoff. Camera and microphone are off.",
          },
        });
        await readNow();
        return { kind: "applied" };
      } catch (error) {
        if (!op.current()) return { kind: "stale" };
        const next = commandError("handoff", error);
        update({ command: next });
        // A lost response may hide a committed handoff. Only a fresh server read can prove it, so
        // the client never stops media or claims success from its own request state.
        const read = await readNow();
        if (
          read.kind === "applied" &&
          read.view &&
          (read.view.status === "HANDOFF_CONFIRMED" ||
            read.view.authorityRevision !== view.authorityRevision)
        ) {
          tickets.handoff.cancel();
          stopMedia("handoff");
          update({
            command: { kind: "idle" },
            notice: {
              kind: "success",
              message: "The server confirmed the handoff. Camera and microphone are off.",
            },
          });
          return { kind: "applied" };
        }
        tickets.handoff.finish(ticket, false);
        return { kind: "failed", message: next.message, code: next.code };
      }
    },
  };

  async function decide(action: "accept" | "refuse"): Promise<LobbyOutcome> {
    if (disposed) return { kind: "stale" };
    if (!state.account) return { kind: "blocked", reason: "signed_out" };
    if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
    const view = currentView();
    if (!view) return { kind: "blocked", reason: "not_eligible" };
    if (action === "accept" ? !view.canAccept : !view.canRefuse) {
      return { kind: "blocked", reason: "not_allowed" };
    }
    if (!isNoticeVersion(view.noticeVersion)) return { kind: "blocked", reason: "not_allowed" };
    if (state.command.kind === "running") return { kind: "blocked", reason: "busy" };
    const ticket = tickets[action].start(
      commandFingerprint(view, `${action}:${view.noticeVersion}`),
    );
    if (!ticket) return { kind: "blocked", reason: "busy" };
    const outcome = await runGuarded(action, ticket, async () => {
      await (action === "accept" ? transport.accept : transport.refuse)({
        callId: view.callId,
        expectedCallVersion: view.version,
        expectedAuthorityRevision: view.authorityRevision,
        requestId: ticket.requestId,
        noticeVersion: view.noticeVersion as string,
      });
      tickets[action].finish(ticket, true);
      update({ command: { kind: "idle" } });
      await readNow();
    });
    if (outcome.kind === "failed") {
      const read = await readNow();
      const current = read.kind === "applied" ? read.view : null;
      // A lost response may hide a committed decision. Only fresh server state proves it, and a
      // refusal is proven by the lobby being closed rather than by the client's own request state.
      const mine =
        current && (current.role === "remote" ? current.remoteAccepted : current.nearbyAccepted);
      const committed =
        action === "accept"
          ? Boolean(mine) && current !== null && current.version !== view.version
          : current === null || !mediaAllowsStatus(current.status);
      if (committed) {
        tickets[action].cancel();
        update({ command: { kind: "idle" } });
        return { kind: "applied" };
      }
    }
    return outcome;
  }
}

export type AdultLobbyCoordinator = ReturnType<typeof createAdultLobbyCoordinator>;
