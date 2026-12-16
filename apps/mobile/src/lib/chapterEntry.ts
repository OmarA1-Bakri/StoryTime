import { normalizeReverificationApiBaseUrl } from "./adultReverification";
import type { Room } from "livekit-client";
import {
  createChapterRecording,
  initialRecordingState,
  type ChapterMediaStatus,
  type RecordingCommand,
  type RecordingMedia,
  type RecordingState,
  type RecordingTransport,
} from "./chapterRecording";
import { callErrorCode, type CallId } from "./foregroundCalls";

/**
 * Mobile chapter waiting-room entry (ST-206).
 *
 * After the adult handoff is committed, the only way into the chapter room is an explicit adult
 * action on this phone. The server query supplies the current call, role, readiness and
 * provider-backed presence. A separate join-only token request supplies the short-lived room
 * credential. Join starts without subscription or capture. The connected SDK participant SID
 * binds both the recording notice and the subsequent recording authorization on this room.
 */

export type ChapterEntryRole = "remote" | "child";
export type ChapterEntryStage = "preparing" | "ready" | "failed";

export type ChapterEntryView = {
  callId: CallId;
  version: number;
  authorityRevision: number;
  role: ChapterEntryRole;
  stage: ChapterEntryStage;
  remotePresent: boolean;
  childPresent: boolean;
};

export type ChapterReadPayload =
  { kind: "available"; view: ChapterEntryView } | { kind: "unavailable" } | { kind: "invalid" };

export type ChapterJoinGrant = {
  token: string;
  serverUrl: string;
  expiresAt: number;
};

export type ChapterTokenFailure =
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

export type ChapterTokenResult =
  | { ok: true; grant: ChapterJoinGrant }
  | { ok: false; failure: ChapterTokenFailure; retryAfterSeconds?: number };

export type ChapterAccessFailure = {
  kind: "denied" | "error";
  message: string;
  code: string | null;
};

export type ChapterConnection = "idle" | "joining" | "connected" | "reconnecting" | "disconnected";

export type ChapterRoomConnection = "connected" | "reconnecting" | "disconnected";

export type ChapterAccessState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "available"; view: ChapterEntryView }
  | { kind: "unavailable" }
  | { kind: "denied"; message: string; code: string | null }
  | { kind: "error"; message: string; code: string | null };

export type ChapterJoinFailure = {
  message: string;
  code: string | null;
  denied: boolean;
};

export type ChapterNotice = {
  kind: "left" | "paused" | "warning" | "error";
  message: string;
};

export type ChapterEntryState = {
  account: string | null;
  foreground: boolean;
  enabled: boolean;
  callId: CallId | null;
  access: ChapterAccessState;
  connection: ChapterConnection;
  /** The connected LiveKit participant's SID. Only present while this phone's room is connected. */
  localParticipantSid: string | null;
  recording: RecordingState;
  recordingActivated: boolean;
  mediaStatus: ChapterMediaStatus;
  failure: ChapterJoinFailure | null;
  notice: ChapterNotice | null;
};

export type ChapterEntryPhase =
  | "loading"
  | "preparing"
  | "ready"
  | "joining"
  | "waiting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "denied"
  | "unavailable"
  | "failed"
  | "error"
  | "left"
  | "paused";

export type ChapterReadOutcome =
  | { kind: "applied"; view: ChapterEntryView | null }
  | { kind: "stale" }
  | { kind: "failed"; message: string; code: string | null };

export type ChapterJoinOutcome =
  | { kind: "applied" }
  | { kind: "stale" }
  | {
      kind: "blocked";
      reason:
        "signed_out" | "not_enabled" | "not_foreground" | "busy" | "not_ready" | "not_available";
    }
  | { kind: "failed"; message: string; code: string | null };

export type ChapterLeaveOutcome = { kind: "applied" } | { kind: "stale" };

export type ChapterRoomHandle = {
  /** The local LiveKit participant SID, read from the connected SDK room. */
  localParticipantSid: string;
  room?: Room;
  media?: RecordingMedia;
  stop(): Promise<void> | void;
};

export type ChapterRoomInput = {
  callId: CallId;
  serverUrl: string;
  token: string;
  role: ChapterEntryRole;
  /** Join-only. Chapter entry never subscribes to another participant's media. */
  autoSubscribe: false;
  signal: AbortSignal;
  onConnection: (connection: ChapterRoomConnection) => void;
  onMediaBoundaryChanged?: (retry: boolean) => void;
  onMediaStatus?: (status: ChapterMediaStatus) => void;
};

export type ChapterEntryTransport = {
  read(args: { callId: CallId }): Promise<unknown>;
};

export type ChapterTokenSource = {
  fetch(
    args: {
      callId: CallId;
      expectedCallVersion: number;
      expectedAuthorityRevision: number;
    },
    signal: AbortSignal,
  ): Promise<ChapterTokenResult>;
};

export type ChapterRoomTransport = {
  connect(input: ChapterRoomInput): Promise<ChapterRoomHandle>;
};

export type ChapterEntryCoordinatorOptions = {
  transport: ChapterEntryTransport;
  tokens: ChapterTokenSource;
  room: ChapterRoomTransport;
  recording?: RecordingTransport;
  now?: () => number;
};

const maxIdentifierLength = 256;
const maxServerUrlLength = 2_048;
const maxTokenLength = 8_192;
const maxSessionTokenLength = 8_192;
const chapterTokenTimeoutMs = 10_000;
const chapterParticipantSidPattern = /^PA_[A-Za-z0-9_-]{1,253}$/;
export const chapterGrantMaxLifetimeMs = 120_000;

const chapterViewKeys = [
  "callId",
  "version",
  "authorityRevision",
  "role",
  "stage",
  "remotePresent",
  "childPresent",
] as const;

const chapterGrantKeys = ["token", "serverUrl", "expiresAt"] as const;

/**
 * The LiveKit room options required by chapter entry: a join-only room with no automatic
 * subscription, no adaptive stream and no dynacast. The adapter uses these literal values and the
 * coordinator passes the same subscription flag through the room boundary.
 */
export const chapterRoomConnectOptions = { autoSubscribe: false } as const;
export const chapterRoomOptions = { adaptiveStream: false, dynacast: false } as const;

const localLiveKitHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

const deniedChapterCodes = new Set([
  "authentication_required",
  "adult_not_registered",
  "call_access_denied",
  "call_device_unavailable",
  "chapter_access_denied",
  "device_revoked",
  "device_unavailable",
]);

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

function isChapterParticipantSid(value: unknown): value is string {
  return typeof value === "string" && chapterParticipantSidPattern.test(value);
}

function isUtcMillis(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isLiveKitServerUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxServerUrlLength) {
    return false;
  }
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

/**
 * The server returns `null` when this adult device has no current chapter entry, or exactly the
 * seven documented fields. A malformed object is never treated as an empty entry.
 */
export function parseChapterEntryView(value: unknown): ChapterEntryView | null {
  if (!isRecord(value) || !hasExactKeys(value, chapterViewKeys)) return null;
  const { callId, version, authorityRevision, role, stage, remotePresent, childPresent } = value;
  if (!isOpaqueIdentifier(callId)) return null;
  if (!isPositiveInteger(version) || !isPositiveInteger(authorityRevision)) {
    return null;
  }
  if (role !== "remote" && role !== "child") return null;
  if (stage !== "preparing" && stage !== "ready" && stage !== "failed") {
    return null;
  }
  if (typeof remotePresent !== "boolean" || typeof childPresent !== "boolean") {
    return null;
  }
  return {
    callId: callId as CallId,
    version,
    authorityRevision,
    role,
    stage,
    remotePresent,
    childPresent,
  };
}

export function parseChapterRead(value: unknown): ChapterReadPayload {
  if (value === null) return { kind: "unavailable" };
  const view = parseChapterEntryView(value);
  return view ? { kind: "available", view } : { kind: "invalid" };
}

export function parseChapterJoinGrant(value: unknown): ChapterJoinGrant | null {
  if (!isRecord(value) || !hasExactKeys(value, chapterGrantKeys)) return null;
  const { token, serverUrl, expiresAt } = value;
  if (typeof token !== "string" || token.length === 0 || token.length > maxTokenLength) {
    return null;
  }
  if (!isLiveKitServerUrl(serverUrl)) return null;
  if (!isUtcMillis(expiresAt)) return null;
  return { token, serverUrl, expiresAt };
}

export function chapterPresence(view: ChapterEntryView): {
  selfPresent: boolean;
  peerPresent: boolean;
} {
  return view.role === "child"
    ? { selfPresent: view.childPresent, peerPresent: view.remotePresent }
    : { selfPresent: view.remotePresent, peerPresent: view.childPresent };
}

export function initialChapterEntryState(account: string | null = null): ChapterEntryState {
  return {
    account,
    foreground: true,
    enabled: false,
    callId: null,
    access: { kind: "idle" },
    connection: "idle",
    localParticipantSid: null,
    recording: initialRecordingState,
    recordingActivated: false,
    mediaStatus: "off",
    failure: null,
    notice: null,
  };
}

/**
 * One truthful phase for the panel. Presence is never inferred from this phone's socket: a
 * connected room with no provider-backed peer event is `waiting`, not `connected`.
 */
export function chapterEntryPhase(state: ChapterEntryState): ChapterEntryPhase {
  if (state.notice?.kind === "left" && state.connection === "idle") {
    return "left";
  }
  if (!state.foreground || !state.enabled) return "paused";
  const { access } = state;
  if (access.kind === "idle" || access.kind === "loading") return "loading";
  if (access.kind === "unavailable") return "unavailable";
  if (access.kind === "denied") return "denied";
  if (access.kind === "error") return "error";
  if (access.view.stage === "preparing") return "preparing";
  if (access.view.stage === "failed") return "failed";
  switch (state.connection) {
    case "joining":
      return "joining";
    case "connected":
      return chapterPresence(access.view).peerPresent ? "connected" : "waiting";
    case "reconnecting":
      return "reconnecting";
    case "disconnected":
      return "disconnected";
    case "idle":
      return "ready";
  }
}

export function chapterTokenFailureMessage(
  failure: ChapterTokenFailure,
  retryAfterSeconds?: number,
): string {
  switch (failure) {
    case "session_rejected":
      return "Your adult sign-in expired. Sign in again to open the chapter waiting room.";
    case "denied":
      return "This phone does not have access to the chapter waiting room.";
    case "conflict":
      return "This call changed before the chapter waiting room opened. Check the call again.";
    case "not_found":
    case "unavailable":
    case "configuration_error":
      return "The chapter waiting room is not available in this build.";
    case "rate_limited":
      return retryAfterSeconds === undefined
        ? "Too many chapter waiting-room attempts. Try again shortly."
        : `Too many chapter waiting-room attempts. Try again in ${retryAfterSeconds} seconds.`;
    case "invalid_request":
    case "malformed_response":
    case "network_error":
      return "StoryTime could not open the chapter waiting room. Check your connection and try again.";
  }
}

function chapterAccessErrorMessage(code: string | null): string {
  switch (code) {
    case "chapter_access_denied":
    case "call_access_denied":
      return "This phone does not have access to the chapter waiting room.";
    case "authentication_required":
    case "adult_not_registered":
      return "Sign in again with an active adult account to open the chapter waiting room.";
    case "call_device_unavailable":
    case "device_unavailable":
      return "Set up family calls on this phone before opening the chapter waiting room.";
    case "device_revoked":
      return "Calls were turned off for this phone. Set them up again.";
    case "chapter_access_unavailable":
    case "calls_unavailable":
      return "The chapter waiting room is not available in this build.";
    case "chapter_access_provision_pending":
      return "StoryTime is still preparing the chapter waiting room. Check again shortly.";
    case "chapter_access_version_conflict":
    case "chapter_access_authority_changed":
    case "call_version_conflict":
    case "call_authority_changed":
      return "This call changed. Check the chapter waiting room again.";
    default:
      return "StoryTime could not check chapter entry. Check your connection and try again.";
  }
}

/** A read failure is a denial only for explicit authentication/authority/device codes. */
export function chapterAccessFailure(error: unknown): ChapterAccessFailure {
  const code = callErrorCode(error);
  if (code !== null && deniedChapterCodes.has(code)) {
    return {
      kind: "denied",
      message: chapterAccessErrorMessage(code),
      code,
    };
  }
  return {
    kind: "error",
    message:
      code === null
        ? "StoryTime could not check chapter entry. Check your connection and try again."
        : chapterAccessErrorMessage(code),
    code,
  };
}

function tokenFailureState(result: {
  failure: ChapterTokenFailure;
  retryAfterSeconds?: number;
}): ChapterJoinFailure {
  return {
    message: chapterTokenFailureMessage(result.failure, result.retryAfterSeconds),
    code: `chapter_token_${result.failure}`,
    denied: result.failure === "denied",
  };
}

function roomFailureState(error: unknown): ChapterJoinFailure {
  const code =
    error && typeof error === "object" && "code" in error
      ? typeof error.code === "string"
        ? error.code
        : null
      : null;
  return {
    message:
      "StoryTime could not connect the chapter waiting room. Check your connection and try again.",
    code: code ?? "chapter_room_error",
    denied: false,
  };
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

function mediaFailureForStatus(status: number): ChapterTokenFailure {
  if (status === 400 || status === 413 || status === 415) {
    return "invalid_request";
  }
  if (status === 401) return "session_rejected";
  if (status === 403) return "denied";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return "unavailable";
}

/**
 * Bearer-only chapter credential request. The client supplies only the call and the versions it
 * believes are current; a role, identity, room, token purpose override or provider credential is
 * never accepted here. The Clerk session token and the LiveKit join token stay in local variables.
 */
export async function requestChapterToken(input: {
  callId: CallId;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  sessionToken: string | null | undefined;
  apiBaseUrl?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ChapterTokenResult> {
  const sessionToken = input.sessionToken?.trim();
  if (!sessionToken || sessionToken.length > maxSessionTokenLength) {
    return { ok: false, failure: "session_rejected" };
  }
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
      : chapterTokenTimeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort();
  input.signal?.addEventListener("abort", forwardAbort, { once: true });

  let response: Response;
  try {
    response = await (input.fetch ?? fetch)(`${baseUrl}/api/livekit/token`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${sessionToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        purpose: "chapter",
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
    return {
      ok: false,
      failure: "rate_limited",
      retryAfterSeconds: readRetryAfter(response),
    };
  }
  if (response.status !== 200) {
    return { ok: false, failure: mediaFailureForStatus(response.status) };
  }
  const grant = parseChapterJoinGrant(await readJson(response));
  return grant ? { ok: true, grant } : { ok: false, failure: "malformed_response" };
}

type JoinedBinding = {
  callId: CallId;
  version: number;
  authorityRevision: number;
  role: ChapterEntryRole;
};

function stopHandle(handle: ChapterRoomHandle | null) {
  if (!handle) return;
  try {
    void Promise.resolve(handle.stop()).catch(() => undefined);
  } catch {
    // A stop failure cannot restore a room; the coordinator has already released its reference.
  }
}

/**
 * Owns one chapter-entry coordinator for the current adult session. Every read, token request and
 * room connection is invalidated by account, call, foreground, enabled or authority changes.
 */
export function createChapterEntryCoordinator(options: ChapterEntryCoordinatorOptions) {
  const { transport, tokens, room } = options;
  const now = options.now ?? (() => Date.now());
  let state = initialChapterEntryState();
  let disposed = false;
  let epoch = 0;
  let sequence = 0;
  let generation = 0;
  let joinController: AbortController | null = null;
  let handle: ChapterRoomHandle | null = null;
  let binding: JoinedBinding | null = null;
  const operations = new Map<string, number>();
  const listeners = new Set<(next: ChapterEntryState) => void>();
  const recording = options.recording
    ? createChapterRecording(
        options.recording,
        (recordingState) => {
          update({
            recording: recordingState,
            recordingActivated: recording?.hasActivated() ?? false,
          });
        },
        { now },
      )
    : null;

  function emit() {
    if (disposed) return;
    for (const listener of listeners) listener(state);
  }

  function update(patch: Partial<ChapterEntryState>) {
    state = { ...state, ...patch };
    emit();
  }

  function operation(key: string) {
    const startedEpoch = epoch;
    const token = ++sequence;
    operations.set(key, token);
    return {
      current: () => !disposed && startedEpoch === epoch && operations.get(key) === token,
    };
  }

  function halt() {
    epoch += 1;
    sequence += 1;
    operations.clear();
    joinController?.abort();
    joinController = null;
    generation += 1;
    const current = handle;
    handle = null;
    binding = null;
    recording?.bind(null);
    stopHandle(current);
  }

  function applyView(view: ChapterEntryView) {
    const active = binding;
    const authorityChanged =
      active !== null &&
      (active.callId !== view.callId ||
        active.version !== view.version ||
        active.authorityRevision !== view.authorityRevision ||
        active.role !== view.role ||
        view.stage !== "ready");
    if (authorityChanged) {
      halt();
      update({
        access: { kind: "available", view },
        connection: "idle",
        localParticipantSid: null,
        failure: null,
        notice: {
          kind: "warning",
          message:
            "The call changed. This phone is no longer in the chapter waiting room; join again with the current call.",
        },
      });
      return;
    }
    update({ access: { kind: "available", view } });
  }

  function refresh(): Promise<ChapterReadOutcome> {
    if (disposed) return Promise.resolve({ kind: "stale" as const });
    const callId = state.callId;
    if (!state.account || !state.enabled || !state.foreground || callId === null) {
      return Promise.resolve({ kind: "stale" as const });
    }
    const op = operation("read");
    if (state.access.kind !== "available") {
      update({ access: { kind: "loading" } });
    }
    return (async (): Promise<ChapterReadOutcome> => {
      try {
        if ((handle || recording?.hasActivated()) && recording) {
          if (state.connection === "reconnecting") return { kind: "stale" };
          await recording.refresh();
          if (!op.current()) return { kind: "stale" };
          if (recording.hasActivated()) {
            return { kind: "applied", view: null };
          }
        }
        const raw = await transport.read({ callId });
        if (!op.current()) return { kind: "stale" };
        const payload = parseChapterRead(raw);
        if (payload.kind === "invalid") {
          const message = "StoryTime received chapter entry it could not verify. Check again.";
          halt();
          update({
            access: { kind: "error", message, code: null },
            connection: "idle",
            localParticipantSid: null,
            failure: null,
            notice: null,
          });
          return { kind: "failed", message, code: null };
        }
        if (payload.kind === "unavailable") {
          // Activation can commit between the two reads. The old waiting-room projection
          // intentionally closes at that point; verify recording on this SID before disconnecting.
          if (handle && recording && state.connection === "connected") {
            await recording.refresh();
            if (!op.current()) return { kind: "stale" };
            if (recording.hasActivated() || recording.getState().pending === "start") {
              return { kind: "applied", view: null };
            }
          }
          halt();
          update({
            access: { kind: "unavailable" },
            connection: "idle",
            localParticipantSid: null,
            failure: null,
            notice: null,
          });
          return { kind: "applied", view: null };
        }
        if (payload.view.callId !== callId) {
          const message = "StoryTime received chapter entry it could not verify. Check again.";
          halt();
          update({
            access: { kind: "error", message, code: null },
            connection: "idle",
            localParticipantSid: null,
            failure: null,
            notice: null,
          });
          return { kind: "failed", message, code: null };
        }
        applyView(payload.view);
        return { kind: "applied", view: payload.view };
      } catch (error) {
        if (!op.current()) return { kind: "stale" };
        const failure = chapterAccessFailure(error);
        if (
          failure.kind === "denied" ||
          state.connection === "idle" ||
          state.connection === "disconnected"
        ) {
          halt();
          update({
            access:
              failure.kind === "denied"
                ? { kind: "denied", message: failure.message, code: failure.code }
                : { kind: "error", message: failure.message, code: failure.code },
            connection: "idle",
            localParticipantSid: null,
            failure: null,
            notice: null,
          });
        } else {
          update({
            notice: { kind: "warning", message: failure.message },
          });
        }
        return {
          kind: "failed",
          message: failure.message,
          code: failure.code,
        };
      }
    })();
  }

  function settleJoinFailure(failure: ChapterJoinFailure | null) {
    halt();
    update({
      connection: "idle",
      localParticipantSid: null,
      failure,
      ...(failure ? {} : { notice: null }),
    });
  }

  async function join(): Promise<ChapterJoinOutcome> {
    if (disposed) return { kind: "stale" };
    if (!state.account) return { kind: "blocked", reason: "signed_out" };
    if (!state.enabled) return { kind: "blocked", reason: "not_enabled" };
    if (!state.foreground) {
      return { kind: "blocked", reason: "not_foreground" };
    }
    if (state.connection !== "idle" && state.connection !== "disconnected") {
      return { kind: "blocked", reason: "busy" };
    }
    const callId = state.callId;
    if (callId === null) {
      return { kind: "blocked", reason: "not_ready" };
    }

    halt();
    const op = operation("join");
    const controller = new AbortController();
    joinController = controller;
    const attempt = generation;
    update({ connection: "joining", localParticipantSid: null, failure: null, notice: null });

    try {
      const raw = await transport.read({ callId });
      if (!op.current() || controller.signal.aborted) {
        return { kind: "stale" };
      }
      const payload = parseChapterRead(raw);
      if (payload.kind === "invalid") {
        const message = "StoryTime received chapter entry it could not verify. Check again.";
        settleJoinFailure(null);
        update({ access: { kind: "error", message, code: null } });
        return { kind: "failed", message, code: null };
      }
      if (payload.kind === "unavailable") {
        settleJoinFailure(null);
        update({ access: { kind: "unavailable" } });
        return { kind: "blocked", reason: "not_available" };
      }
      const view = payload.view;
      if (view.callId !== callId) {
        const message = "StoryTime received chapter entry it could not verify. Check again.";
        settleJoinFailure(null);
        update({ access: { kind: "error", message, code: null } });
        return { kind: "failed", message, code: null };
      }
      update({ access: { kind: "available", view } });
      if (view.stage !== "ready") {
        settleJoinFailure(null);
        return { kind: "blocked", reason: "not_ready" };
      }

      binding = {
        callId,
        version: view.version,
        authorityRevision: view.authorityRevision,
        role: view.role,
      };
      const result = await tokens.fetch(
        {
          callId,
          expectedCallVersion: view.version,
          expectedAuthorityRevision: view.authorityRevision,
        },
        controller.signal,
      );
      if (!op.current() || controller.signal.aborted) {
        return { kind: "stale" };
      }
      if (!result.ok) {
        const failure = tokenFailureState(result);
        settleJoinFailure(failure);
        return {
          kind: "failed",
          message: failure.message,
          code: failure.code,
        };
      }

      const currentNow = now();
      if (
        !Number.isSafeInteger(currentNow) ||
        currentNow < 0 ||
        !Number.isSafeInteger(result.grant.expiresAt) ||
        result.grant.expiresAt <= currentNow ||
        result.grant.expiresAt > currentNow + chapterGrantMaxLifetimeMs
      ) {
        const failure: ChapterJoinFailure = {
          message: "StoryTime received chapter entry it could not verify. Try again.",
          code: "chapter_token_expired",
          denied: false,
        };
        settleJoinFailure(failure);
        return {
          kind: "failed",
          message: failure.message,
          code: failure.code,
        };
      }

      const roomHandle = await room.connect({
        callId,
        serverUrl: result.grant.serverUrl,
        token: result.grant.token,
        role: view.role,
        autoSubscribe: chapterRoomConnectOptions.autoSubscribe,
        signal: controller.signal,
        onConnection: (connection) => reportConnection(attempt, connection),
        onMediaBoundaryChanged: (retry) => {
          if (attempt !== generation || state.connection !== "connected" || !handle) return;
          if (
            recording?.getState().view?.phase === "stopping" ||
            recording?.getState().view?.phase === "stopped"
          )
            return;
          recording?.interrupt();
          if (retry) void recording?.refresh();
        },
        onMediaStatus: (mediaStatus) => {
          if (attempt === generation && handle) update({ mediaStatus });
        },
      });
      if (!op.current() || controller.signal.aborted) {
        stopHandle(roomHandle);
        return { kind: "stale" };
      }
      const localParticipantSid = roomHandle.localParticipantSid;
      if (!isChapterParticipantSid(localParticipantSid)) {
        stopHandle(roomHandle);
        const failure: ChapterJoinFailure = {
          message:
            "StoryTime could not match this phone to the chapter waiting room. Try joining again.",
          code: "chapter_room_identity_unavailable",
          denied: false,
        };
        settleJoinFailure(failure);
        return {
          kind: "failed",
          message: failure.message,
          code: failure.code,
        };
      }
      handle = roomHandle;
      joinController = null;
      update({
        connection: "connected",
        localParticipantSid,
        failure: null,
        notice: null,
      });
      recording?.bind({ ...binding, participantSid: localParticipantSid, media: roomHandle.media });
      void recording?.refresh();
      return { kind: "applied" };
    } catch (error) {
      if (!op.current()) return { kind: "stale" };
      const failure = roomFailureState(error);
      settleJoinFailure(failure);
      return {
        kind: "failed",
        message: failure.message,
        code: failure.code,
      };
    }
  }

  function reportConnection(attempt: number, connection: ChapterRoomConnection) {
    if (disposed || attempt !== generation || handle === null) return;
    if (connection === "connected") {
      update({ connection: "connected" });
      void recording?.refresh();
      return;
    }
    if (connection === "reconnecting") {
      recording?.interrupt();
      update({ connection: "reconnecting" });
      return;
    }
    const current = handle;
    handle = null;
    binding = null;
    generation += 1;
    if (recording?.hasActivated()) recording.finish();
    else recording?.bind(null);
    stopHandle(current);
    update({
      connection: "disconnected",
      localParticipantSid: null,
      failure: {
        message:
          "This phone disconnected from the chapter waiting room. Rejoin from this phone to continue.",
        code: "chapter_room_disconnected",
        denied: false,
      },
    });
  }

  return {
    getState(): ChapterEntryState {
      return state;
    },
    subscribe(listener: (next: ChapterEntryState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    bindAccount(account: string | null): Promise<ChapterReadOutcome> | void {
      if (state.account === account) return;
      halt();
      const foreground = state.foreground;
      const enabled = state.enabled;
      const callId = account === null ? null : state.callId;
      state = {
        ...initialChapterEntryState(account),
        foreground,
        enabled,
        callId,
      };
      emit();
      if (account && enabled && foreground && callId) {
        return refresh();
      }
    },
    open(callId: CallId): Promise<ChapterReadOutcome> {
      if (disposed) return Promise.resolve({ kind: "stale" as const });
      halt();
      state = {
        ...initialChapterEntryState(state.account),
        foreground: state.foreground,
        enabled: state.enabled,
        callId,
      };
      emit();
      return refresh();
    },
    setForeground(active: boolean): Promise<ChapterReadOutcome> | void {
      if (state.foreground === active) return;
      if (!active) {
        halt();
        update({
          foreground: false,
          connection: "idle",
          localParticipantSid: null,
          access: { kind: "idle" },
          failure: null,
          notice: {
            kind: "paused",
            message:
              "Chapter entry is paused while StoryTime is in the background. The waiting room disconnected.",
          },
        });
        return;
      }
      update({
        foreground: true,
        notice: state.notice?.kind === "paused" ? null : state.notice,
      });
      if (state.enabled && state.account && state.callId) {
        return refresh();
      }
    },
    setEnabled(enabled: boolean): Promise<ChapterReadOutcome> | void {
      if (state.enabled === enabled) return;
      if (!enabled) {
        halt();
        update({
          enabled: false,
          connection: "idle",
          localParticipantSid: null,
          access: { kind: "idle" },
          failure: null,
          notice: null,
        });
        return;
      }
      update({
        enabled: true,
        access: { kind: "idle" },
        connection: "idle",
        localParticipantSid: null,
        failure: null,
        notice: null,
      });
      if (state.foreground && state.account && state.callId) {
        return refresh();
      }
    },
    refresh,
    setCallAuthority(authorityRevision: number | undefined, ending: boolean) {
      if (ending) {
        recording?.finish();
        return;
      }
      if (
        authorityRevision === undefined ||
        !binding ||
        binding.authorityRevision === authorityRevision
      )
        return;
      halt();
      update({
        connection: "idle",
        localParticipantSid: null,
        mediaStatus: "off",
        access: { kind: "idle" },
      });
      void refresh();
    },
    getRoom: () => handle?.room,
    async refreshRecording() {
      if (state.connection !== "connected" || !handle || recording?.getState().pending) return;
      recording?.interrupt();
      handle.media?.retry();
      await recording?.refresh();
    },
    recordingCommand: (command: RecordingCommand, boundaryVersion?: number) =>
      state.connection === "connected" && state.foreground && state.enabled
        ? recording?.command(command, boundaryVersion)
        : undefined,
    /**
     * Explicit recovery after a signed loss. The old SDK room, its pending connect and any local
     * media authority are released before a fresh chapter read and join grant. A reconnecting
     * attempt is abandoned rather than trusted; stale callbacks carry the previous generation and
     * cannot stop or re-authorize the new connection.
     */
    rejoin(): Promise<ChapterJoinOutcome> {
      if (disposed) return Promise.resolve({ kind: "stale" as const });
      if (!state.account || !state.enabled || !state.foreground || state.callId === null) {
        return join();
      }
      halt();
      update({
        connection: "idle",
        localParticipantSid: null,
        mediaStatus: "off",
        failure: null,
        notice: null,
      });
      return join();
    },
    join,
    leave(): ChapterLeaveOutcome {
      if (disposed) return { kind: "stale" };
      halt();
      update({
        connection: "idle",
        localParticipantSid: null,
        failure: null,
        notice: {
          kind: "left",
          message:
            "You left the chapter waiting room on this phone. Camera and microphone are off.",
        },
      });
      return { kind: "applied" };
    },
    dispose() {
      if (disposed) return;
      halt();
      disposed = true;
      listeners.clear();
    },
  };
}

export type ChapterEntryCoordinator = ReturnType<typeof createChapterEntryCoordinator>;
