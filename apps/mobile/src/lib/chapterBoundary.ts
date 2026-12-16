import type { ChapterEntryRole } from "./chapterEntry";
import { callErrorCode, type CallId } from "./foregroundCalls";

/**
 * Mobile chapter recording-notice boundary (ST-206 announcement step).
 *
 * The recording notice is a separate server-authoritative boundary that exists only after this
 * phone is connected to the restricted chapter room. The server query returns the notice phase for
 * this LiveKit participant SID; the mutation begins, acknowledges or cancels one notice round.
 * Both grown-ups acknowledging only means the notice was accepted. It never starts recording,
 * publication, capture or playback, and it never changes the call version.
 *
 * Every read and command is bound to the account, call, local participant SID, foreground state,
 * call version and authority revision that were current when it started. A late response after a
 * background, role change, participant replacement, disconnect, cancel or unmount is ignored so a
 * stale notice can never enable an acknowledgment.
 */

export type ChapterBoundaryRole = ChapterEntryRole;

export type ChapterBoundaryPhase =
  "waiting" | "available" | "announcing" | "acknowledged" | "recovering";

export type ChapterBoundaryView = {
  callId: CallId;
  version: number;
  authorityRevision: number;
  role: ChapterBoundaryRole;
  phase: ChapterBoundaryPhase;
  boundaryVersion: number;
  acknowledgedByMe: boolean;
  acknowledgedByPeer: boolean;
  expiresAt: number | null;
};

export type ChapterBoundaryReadPayload =
  { kind: "available"; view: ChapterBoundaryView } | { kind: "unavailable" } | { kind: "invalid" };

export type ChapterBoundaryCommand = "begin" | "acknowledge" | "cancel";

export type ChapterBoundaryCommandArgs = {
  callId: CallId;
  participantSid: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedBoundaryVersion: number;
  requestId: string;
  command: ChapterBoundaryCommand;
};

export type ChapterBoundaryTransport = {
  read(args: { callId: CallId; participantSid: string }): Promise<unknown>;
  command(args: ChapterBoundaryCommandArgs): Promise<unknown>;
};

export type ChapterBoundaryFailure = {
  kind: "denied" | "error";
  message: string;
  code: string | null;
};

export type ChapterBoundaryAccessState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "available"; view: ChapterBoundaryView }
  | { kind: "unavailable" }
  | { kind: "denied"; message: string; code: string | null }
  | { kind: "error"; message: string; code: string | null };

export type ChapterBoundaryAnnouncement = "idle" | "requesting" | "requested" | "failed";

export type ChapterBoundaryNotice = {
  kind: "info" | "warning" | "error";
  message: string;
};

export type ChapterBoundaryState = {
  foreground: boolean;
  enabled: boolean;
  callId: CallId | null;
  participantSid: string | null;
  role: ChapterBoundaryRole;
  expectedVersion: number | null;
  expectedAuthorityRevision: number | null;
  access: ChapterBoundaryAccessState;
  pending: ChapterBoundaryCommand | null;
  failure: { message: string; code: string | null; denied: boolean } | null;
  notice: ChapterBoundaryNotice | null;
  visibleVersion: number | null;
  announcedVersion: number | null;
  announcement: ChapterBoundaryAnnouncement;
};

export type ChapterBoundaryReadOutcome =
  | { kind: "applied"; view: ChapterBoundaryView | null }
  | { kind: "stale" }
  | { kind: "failed"; message: string; code: string | null };

export type ChapterBoundaryCommandOutcome =
  | { kind: "applied"; view: ChapterBoundaryView | null }
  | { kind: "stale" }
  | {
      kind: "blocked";
      reason:
        | "not_enabled"
        | "not_foreground"
        | "not_connected"
        | "busy"
        | "not_ready"
        | "not_permitted"
        | "expired";
    }
  | { kind: "failed"; message: string; code: string | null };

export type ChapterBoundaryCoordinatorOptions = {
  transport: ChapterBoundaryTransport;
  /** Request a native assistive announcement. A return value is awaited when it is a promise. */
  announce?: (text: string) => void | Promise<void>;
  newId?: () => string;
  now?: () => number;
};

const maxIdentifierLength = 256;
const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,253}$/;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const chapterBoundaryKeys = [
  "callId",
  "version",
  "authorityRevision",
  "role",
  "phase",
  "boundaryVersion",
  "acknowledgedByMe",
  "acknowledgedByPeer",
  "expiresAt",
] as const;

const chapterBoundaryPhases = new Set<ChapterBoundaryPhase>([
  "waiting",
  "available",
  "announcing",
  "acknowledged",
  "recovering",
]);

/** Age-appropriate visible notice. Each sentence is rendered separately on screen. */
export const chapterBoundaryNoticeSentences = [
  "This chapter can be recorded so your family can see it again later.",
  "Recording has not started. It cannot start until both grown-ups accept this notice.",
  "If recording starts, StoryTime keeps the story voices and pictures for your family's private replay. Only your family can open it.",
  "You can say stop at any time. If either grown-up does not accept, nothing is recorded.",
] as const;

export const chapterBoundaryUnavailableMessage =
  "The recording notice is not available on this phone. Recording has not started.";
export const chapterBoundaryUnverifiedMessage =
  "StoryTime received a recording notice it could not verify. Check again.";
export const chapterBoundaryCallChangedMessage =
  "This call changed. Check the chapter again before accepting the recording notice.";
export const chapterBoundaryExpiredMessage =
  "This recording notice expired before both grown-ups accepted it. Recording has not started. Check again.";
export const chapterBoundaryAssistiveFailedMessage =
  "StoryTime could not request the assistive notice. The notice is still shown on this screen.";
export const chapterBoundaryCancelledMessage =
  "The recording notice was stopped. Recording has not started.";
export const chapterBoundaryAcknowledgedMessage =
  "Both grown-ups accepted the recording notice. Recording has not started.";
export const chapterBoundaryWaitingMessage =
  "Both grown-ups must be in the chapter room before the recording notice can start. Recording has not started.";

const deniedBoundaryCodes = new Set([
  "authentication_required",
  "adult_not_registered",
  "call_access_denied",
  "call_device_unavailable",
  "chapter_access_denied",
  "chapter_boundary_denied",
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

function isParticipantSid(value: unknown): value is string {
  return typeof value === "string" && participantSidPattern.test(value);
}

function isRequestId(value: unknown): value is string {
  return typeof value === "string" && requestIdPattern.test(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isBoundaryVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isUtcMillis(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/**
 * The server returns `null` when this phone has no current recording-notice boundary, or exactly
 * the nine documented fields. A malformed object is never treated as an empty notice. A view that
 * claims both grown-ups acknowledged must set both acknowledgment flags.
 */
export function parseChapterBoundaryView(value: unknown): ChapterBoundaryView | null {
  if (!isRecord(value) || !hasExactKeys(value, chapterBoundaryKeys)) return null;
  const {
    callId,
    version,
    authorityRevision,
    role,
    phase,
    boundaryVersion,
    acknowledgedByMe,
    acknowledgedByPeer,
    expiresAt,
  } = value;
  if (!isOpaqueIdentifier(callId)) return null;
  if (!isPositiveInteger(version) || !isPositiveInteger(authorityRevision)) return null;
  if (role !== "remote" && role !== "child") return null;
  if (typeof phase !== "string" || !chapterBoundaryPhases.has(phase as ChapterBoundaryPhase)) {
    return null;
  }
  if (!isBoundaryVersion(boundaryVersion)) return null;
  if (typeof acknowledgedByMe !== "boolean" || typeof acknowledgedByPeer !== "boolean") {
    return null;
  }
  if (phase === "acknowledged" && (!acknowledgedByMe || !acknowledgedByPeer)) return null;
  if (expiresAt !== null && !isUtcMillis(expiresAt)) return null;
  return {
    callId: callId as CallId,
    version,
    authorityRevision,
    role,
    phase: phase as ChapterBoundaryPhase,
    boundaryVersion,
    acknowledgedByMe,
    acknowledgedByPeer,
    expiresAt,
  };
}

export function parseChapterBoundaryRead(value: unknown): ChapterBoundaryReadPayload {
  if (value === null) return { kind: "unavailable" };
  const view = parseChapterBoundaryView(value);
  return view ? { kind: "available", view } : { kind: "invalid" };
}

export function initialChapterBoundaryState(): ChapterBoundaryState {
  return {
    foreground: true,
    enabled: false,
    callId: null,
    participantSid: null,
    role: "remote",
    expectedVersion: null,
    expectedAuthorityRevision: null,
    access: { kind: "idle" },
    pending: null,
    failure: null,
    notice: null,
    visibleVersion: null,
    announcedVersion: null,
    announcement: "idle",
  };
}

export function chapterBoundaryRoleLine(role: ChapterBoundaryRole): string {
  return role === "child"
    ? "The grown-up on the other side can see and hear this notice too."
    : "The nearby grown-up and child can see and hear this notice too.";
}

/** One assistive string. This is requested from the platform, never claimed as spoken. */
export function chapterBoundaryAssistiveText(role: ChapterBoundaryRole): string {
  return [
    "Recording notice.",
    ...chapterBoundaryNoticeSentences,
    chapterBoundaryRoleLine(role),
  ].join(" ");
}

export function chapterBoundaryExpired(view: ChapterBoundaryView, now: number): boolean {
  return view.expiresAt !== null && now >= view.expiresAt;
}

export function chapterBoundaryBothAcknowledged(view: ChapterBoundaryView): boolean {
  return view.phase === "acknowledged" || (view.acknowledgedByMe && view.acknowledgedByPeer);
}

function availableView(state: ChapterBoundaryState): ChapterBoundaryView | null {
  return state.access.kind === "available" ? state.access.view : null;
}

function commonBoundaryGuard(state: ChapterBoundaryState): ChapterBoundaryCommandOutcome | null {
  if (!state.enabled) return { kind: "blocked", reason: "not_enabled" };
  if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
  if (state.callId === null || state.participantSid === null) {
    return { kind: "blocked", reason: "not_connected" };
  }
  return null;
}

/** Remote begins only from available/recovering. A child may never begin. */
export function chapterBoundaryCanBegin(state: ChapterBoundaryState, now = Date.now()): boolean {
  if (commonBoundaryGuard(state) !== null || state.pending !== null) return false;
  const view = availableView(state);
  if (!view || view.role !== "remote") return false;
  if (view.phase !== "available" && view.phase !== "recovering") return false;
  return !chapterBoundaryExpired(view, now);
}

/**
 * An acknowledgment is available only while the notice is visibly rendered in the foreground,
 * announced through the platform accessibility request for this exact round, not expired and not
 * already acknowledged. It never depends on a claim that speech was heard.
 */
export function chapterBoundaryCanAcknowledge(
  state: ChapterBoundaryState,
  now = Date.now(),
): boolean {
  if (commonBoundaryGuard(state) !== null || state.pending !== null) {
    return false;
  }
  const view = availableView(state);
  if (!view || view.phase !== "announcing" || view.acknowledgedByMe) return false;
  if (chapterBoundaryExpired(view, now)) return false;
  if (state.visibleVersion !== view.boundaryVersion) return false;
  return state.announcement === "requested" && state.announcedVersion === view.boundaryVersion;
}

/** Either role can stop an active or acknowledged notice. */
export function chapterBoundaryCanCancel(state: ChapterBoundaryState): boolean {
  if (commonBoundaryGuard(state) !== null || state.pending !== null) return false;
  const view = availableView(state);
  if (!view) return false;
  return view.phase === "announcing" || view.phase === "acknowledged";
}

export function chapterBoundaryFailure(error: unknown): ChapterBoundaryFailure {
  const code = callErrorCode(error);
  const denied = code !== null && deniedBoundaryCodes.has(code);
  return {
    kind: denied ? "denied" : "error",
    message: chapterBoundaryErrorMessage(code),
    code,
  };
}

function chapterBoundaryErrorMessage(code: string | null): string {
  switch (code) {
    case "authentication_required":
    case "adult_not_registered":
      return "Sign in again with an active adult account to accept the recording notice.";
    case "call_access_denied":
    case "chapter_access_denied":
    case "chapter_boundary_denied":
    case "call_device_unavailable":
    case "device_revoked":
    case "device_unavailable":
      return "This phone cannot accept the recording notice for this call.";
    case "chapter_boundary_expired":
      return chapterBoundaryExpiredMessage;
    case "call_version_conflict":
    case "call_authority_changed":
    case "chapter_boundary_conflict":
    case "chapter_boundary_stale":
      return chapterBoundaryCallChangedMessage;
    case "chapter_boundary_unavailable":
    case "chapter_access_unavailable":
    case "calls_unavailable":
      return chapterBoundaryUnavailableMessage;
    case "chapter_room_identity_unavailable":
    case "participant_mismatch":
    case "participant_not_present":
      return "StoryTime could not match this phone to the chapter room. Rejoin the waiting room.";
    default:
      return "StoryTime could not check the recording notice. Check your connection and try again.";
  }
}

let fallbackRequestSequence = 0;

function randomBytes(bytes: Uint8Array) {
  try {
    const cryptoApi = (
      globalThis as {
        crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
      }
    ).crypto;
    if (typeof cryptoApi?.getRandomValues === "function") {
      cryptoApi.getRandomValues(bytes);
      return;
    }
  } catch {
    // Fall through to the best-effort local bytes.
  }
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Math.floor(Math.random() * 256);
  }
}

function fallbackRequestId(): string {
  fallbackRequestSequence += 1;
  const bytes = new Uint8Array(16);
  randomBytes(bytes);
  // Encode the v4 version and RFC 4122 variant expected by the server, and mix in this runtime's
  // command sequence so two fallback ids in the same tick cannot collide.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const sequence = fallbackRequestSequence >>> 0;
  bytes[12] ^= (sequence >>> 24) & 0xff;
  bytes[13] ^= (sequence >>> 16) & 0xff;
  bytes[14] ^= (sequence >>> 8) & 0xff;
  bytes[15] ^= sequence & 0xff;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
}

/**
 * Idempotency key for one logical command. The server accepts exactly a lower-case UUID v4, so the
 * platform UUID is normalized and validated; when the runtime has no crypto UUID a locally
 * generated v4 still satisfies the same contract without touching secrets or user data.
 */
export function createChapterBoundaryRequestId(): string {
  try {
    const uuid = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.();
    if (typeof uuid === "string") {
      const normalized = uuid.toLowerCase();
      if (isRequestId(normalized)) return normalized;
    }
  } catch {
    // Fall through to the local fallback.
  }
  return fallbackRequestId();
}

type ViewApplication = { ok: true } | { ok: false; message: string; code: string | null };

/**
 * Owns one recording-notice coordinator. All reads, announcements and commands are invalidated by
 * an account, foreground, enabled, participant, call or authority change.
 */
export function createChapterBoundaryCoordinator(options: ChapterBoundaryCoordinatorOptions) {
  const { transport } = options;
  const announce = options.announce;
  const newId = options.newId ?? createChapterBoundaryRequestId;
  const now = options.now ?? (() => Date.now());
  let state = initialChapterBoundaryState();
  let disposed = false;
  let epoch = 0;
  let sequence = 0;
  let pendingRequest: {
    command: ChapterBoundaryCommand;
    boundaryVersion: number;
    requestId: string;
  } | null = null;
  const operations = new Map<string, number>();
  const listeners = new Set<(next: ChapterBoundaryState) => void>();

  function emit() {
    if (disposed) return;
    for (const listener of listeners) listener(state);
  }

  function update(patch: Partial<ChapterBoundaryState>) {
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
    pendingRequest = null;
  }

  function resetAnnouncement(): Partial<ChapterBoundaryState> {
    return {
      visibleVersion: null,
      announcedVersion: null,
      announcement: "idle",
    };
  }

  function applyView(view: ChapterBoundaryView): ViewApplication {
    if (state.callId !== view.callId || state.role !== view.role) {
      halt();
      update({
        access: { kind: "error", message: chapterBoundaryUnverifiedMessage, code: null },
        pending: null,
        failure: null,
        notice: { kind: "error", message: chapterBoundaryUnverifiedMessage },
        ...resetAnnouncement(),
      });
      return { ok: false, message: chapterBoundaryUnverifiedMessage, code: null };
    }
    if (
      state.expectedVersion !== view.version ||
      state.expectedAuthorityRevision !== view.authorityRevision
    ) {
      halt();
      update({
        access: { kind: "error", message: chapterBoundaryCallChangedMessage, code: null },
        pending: null,
        failure: null,
        notice: { kind: "warning", message: chapterBoundaryCallChangedMessage },
        ...resetAnnouncement(),
      });
      return { ok: false, message: chapterBoundaryCallChangedMessage, code: null };
    }
    const previous = availableView(state);
    const roundChanged =
      previous === null ||
      previous.boundaryVersion !== view.boundaryVersion ||
      previous.phase !== view.phase;
    const newRound =
      previous !== null &&
      previous.boundaryVersion < view.boundaryVersion &&
      (view.phase === "announcing" || view.phase === "acknowledged");
    const clearTransientNotice = state.failure !== null && state.notice?.kind === "error";
    update({
      access: { kind: "available", view },
      failure: null,
      ...(clearTransientNotice || newRound ? { notice: null } : {}),
      ...(roundChanged ? resetAnnouncement() : {}),
    });
    return { ok: true };
  }

  function refresh(): Promise<ChapterBoundaryReadOutcome> {
    if (disposed) return Promise.resolve({ kind: "stale" as const });
    const callId = state.callId;
    const participantSid = state.participantSid;
    if (!state.enabled || !state.foreground || callId === null || participantSid === null) {
      return Promise.resolve({ kind: "stale" as const });
    }
    if (state.pending !== null) return Promise.resolve({ kind: "stale" as const });
    const op = operation("read");
    if (state.access.kind !== "available") {
      update({ access: { kind: "loading" } });
    }
    return (async (): Promise<ChapterBoundaryReadOutcome> => {
      try {
        const raw = await transport.read({ callId, participantSid });
        if (!op.current()) return { kind: "stale" };
        const payload = parseChapterBoundaryRead(raw);
        if (payload.kind === "invalid") {
          halt();
          update({
            access: { kind: "error", message: chapterBoundaryUnverifiedMessage, code: null },
            pending: null,
            failure: null,
            notice: { kind: "error", message: chapterBoundaryUnverifiedMessage },
            ...resetAnnouncement(),
          });
          return {
            kind: "failed",
            message: chapterBoundaryUnverifiedMessage,
            code: null,
          };
        }
        if (payload.kind === "unavailable") {
          halt();
          update({
            access: { kind: "unavailable" },
            pending: null,
            failure: null,
            notice: null,
            ...resetAnnouncement(),
          });
          return { kind: "applied", view: null };
        }
        const applied = applyView(payload.view);
        if (!applied.ok) {
          return { kind: "failed", message: applied.message, code: applied.code };
        }
        return { kind: "applied", view: payload.view };
      } catch (error) {
        if (!op.current()) return { kind: "stale" };
        const failure = chapterBoundaryFailure(error);
        if (failure.kind === "denied" || state.access.kind !== "available") {
          halt();
          update({
            access:
              failure.kind === "denied"
                ? { kind: "denied", message: failure.message, code: failure.code }
                : { kind: "error", message: failure.message, code: failure.code },
            pending: null,
            failure: null,
            notice: null,
            ...resetAnnouncement(),
          });
        } else {
          update({
            failure: { message: failure.message, code: failure.code, denied: false },
            notice: { kind: "error", message: failure.message },
          });
        }
        return { kind: "failed", message: failure.message, code: failure.code };
      }
    })();
  }

  function requestAnnouncement(): void {
    if (disposed || !state.enabled || !state.foreground) return;
    const view = availableView(state);
    if (!view) return;
    if (view.phase !== "announcing" && view.phase !== "acknowledged") return;
    if (chapterBoundaryExpired(view, now())) return;
    if (state.visibleVersion !== view.boundaryVersion || state.announcement === "requesting")
      return;
    if (!announce) {
      update({ announcement: "failed", announcedVersion: null });
      return;
    }
    const boundaryVersion = view.boundaryVersion;
    const op = operation("announcement");
    update({ announcement: "requesting", announcedVersion: boundaryVersion });
    const settle = (result: "requested" | "failed") => {
      if (!op.current() || state.visibleVersion !== boundaryVersion) return;
      const latest = availableView(state);
      if (latest?.phase !== view.phase || chapterBoundaryExpired(latest, now())) return;
      if (result === "requested") {
        update({ announcement: "requested", announcedVersion: boundaryVersion });
      } else {
        update({
          announcement: "failed",
          announcedVersion: null,
        });
      }
    };
    try {
      const result = announce(chapterBoundaryAssistiveText(view.role));
      if (result && typeof result.then === "function") {
        void Promise.resolve(result).then(
          () => settle("requested"),
          () => settle("failed"),
        );
      } else {
        settle("requested");
      }
    } catch {
      settle("failed");
    }
  }

  /**
   * The component calls this after measuring the notice inside the presented foreground viewport.
   */
  function markNoticeVisible(boundaryVersion: number): void {
    if (disposed || !state.enabled || !state.foreground) return;
    const view = availableView(state);
    if (
      !view ||
      (view.phase !== "announcing" && view.phase !== "acknowledged") ||
      view.boundaryVersion !== boundaryVersion
    )
      return;
    if (chapterBoundaryExpired(view, now())) return;
    if (state.visibleVersion !== boundaryVersion) {
      update({ visibleVersion: boundaryVersion });
    }
    if (view.phase === "announcing" && state.announcement === "idle") {
      requestAnnouncement();
    }
  }

  function clearNoticeVisibility(boundaryVersion: number): void {
    if (disposed || state.visibleVersion !== boundaryVersion) return;
    operations.delete("announcement");
    update(resetAnnouncement());
  }

  function blocked(reason: Extract<ChapterBoundaryCommandOutcome, { kind: "blocked" }>["reason"]) {
    return { kind: "blocked" as const, reason };
  }

  function commandPermitted(
    command: ChapterBoundaryCommand,
    view: ChapterBoundaryView,
    currentNow: number,
  ): boolean {
    if (command === "begin") {
      return (
        view.role === "remote" &&
        (view.phase === "available" || view.phase === "recovering") &&
        !chapterBoundaryExpired(view, currentNow)
      );
    }
    if (command === "acknowledge") {
      return (
        view.phase === "announcing" &&
        !view.acknowledgedByMe &&
        !chapterBoundaryExpired(view, currentNow) &&
        state.visibleVersion === view.boundaryVersion &&
        state.announcement === "requested" &&
        state.announcedVersion === view.boundaryVersion
      );
    }
    return view.phase === "announcing" || view.phase === "acknowledged";
  }

  async function send(command: ChapterBoundaryCommand): Promise<ChapterBoundaryCommandOutcome> {
    if (disposed) return { kind: "stale" };
    const guard = commonBoundaryGuard(state);
    if (guard && guard.kind === "blocked") return guard;
    if (state.pending !== null) return blocked("busy");
    const view = availableView(state);
    if (!view) return blocked("not_ready");
    const currentNow = now();
    if (chapterBoundaryExpired(view, currentNow) && command !== "cancel") {
      update({ notice: { kind: "warning", message: chapterBoundaryExpiredMessage } });
      return blocked("expired");
    }
    if (!commandPermitted(command, view, currentNow)) {
      return blocked(view.role === "child" && command === "begin" ? "not_permitted" : "not_ready");
    }

    let requestId: string;
    if (
      pendingRequest !== null &&
      pendingRequest.command === command &&
      pendingRequest.boundaryVersion === view.boundaryVersion
    ) {
      requestId = pendingRequest.requestId;
    } else {
      requestId = newId();
      if (!isRequestId(requestId)) {
        const message = "StoryTime could not prepare the recording notice. Check again.";
        update({ failure: { message, code: null, denied: false }, notice: null });
        return { kind: "failed", message, code: null };
      }
      pendingRequest = { command, boundaryVersion: view.boundaryVersion, requestId };
    }

    const op = operation("command");
    update({ pending: command, failure: null, notice: null });
    try {
      const raw = await transport.command({
        callId: view.callId,
        participantSid: state.participantSid as string,
        expectedCallVersion: view.version,
        expectedAuthorityRevision: view.authorityRevision,
        expectedBoundaryVersion: view.boundaryVersion,
        requestId,
        command,
      });
      if (!op.current()) return { kind: "stale" };
      const payload = parseChapterBoundaryRead(raw);
      if (payload.kind === "invalid") {
        pendingRequest = null;
        const message = chapterBoundaryUnverifiedMessage;
        update({
          pending: null,
          failure: { message, code: null, denied: false },
          notice: { kind: "error", message },
        });
        return { kind: "failed", message, code: null };
      }
      if (payload.kind === "unavailable") {
        pendingRequest = null;
        halt();
        update({
          access: { kind: "unavailable" },
          pending: null,
          failure: null,
          notice: { kind: "warning", message: chapterBoundaryUnavailableMessage },
          ...resetAnnouncement(),
        });
        return { kind: "applied", view: null };
      }
      const applied = applyView(payload.view);
      if (!applied.ok) {
        pendingRequest = null;
        return { kind: "failed", message: applied.message, code: applied.code };
      }
      pendingRequest = null;
      update({
        pending: null,
        failure: null,
        ...(command === "cancel"
          ? { notice: { kind: "info" as const, message: chapterBoundaryCancelledMessage } }
          : {}),
      });
      return { kind: "applied", view: payload.view };
    } catch (error) {
      if (!op.current()) return { kind: "stale" };
      const failure = chapterBoundaryFailure(error);
      if (failure.kind === "denied") {
        pendingRequest = null;
        halt();
        update({
          access: { kind: "denied", message: failure.message, code: failure.code },
          pending: null,
          failure: null,
          notice: null,
          ...resetAnnouncement(),
        });
      } else {
        if (failure.code !== null) pendingRequest = null;
        update({
          pending: null,
          failure: { message: failure.message, code: failure.code, denied: false },
          notice: { kind: "error", message: failure.message },
        });
      }
      return { kind: "failed", message: failure.message, code: failure.code };
    }
  }

  function pause(
    patch: Partial<Pick<ChapterBoundaryState, "foreground" | "enabled">>,
    notice: ChapterBoundaryNotice,
  ) {
    halt();
    update({
      ...patch,
      access: { kind: "idle" },
      pending: null,
      failure: null,
      notice,
      ...resetAnnouncement(),
    });
  }

  return {
    getState(): ChapterBoundaryState {
      return state;
    },
    subscribe(listener: (next: ChapterBoundaryState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open(input: {
      callId: CallId;
      participantSid: string;
      role: ChapterBoundaryRole;
      expectedVersion: number;
      expectedAuthorityRevision: number;
    }): Promise<ChapterBoundaryReadOutcome> {
      if (disposed) return Promise.resolve({ kind: "stale" as const });
      halt();
      state = {
        ...initialChapterBoundaryState(),
        foreground: state.foreground,
        enabled: state.enabled,
        callId: input.callId,
        participantSid: input.participantSid,
        role: input.role,
        expectedVersion: input.expectedVersion,
        expectedAuthorityRevision: input.expectedAuthorityRevision,
      };
      emit();
      if (
        !isOpaqueIdentifier(input.callId) ||
        !isParticipantSid(input.participantSid) ||
        !isPositiveInteger(input.expectedVersion) ||
        !isPositiveInteger(input.expectedAuthorityRevision)
      ) {
        const message = chapterBoundaryUnverifiedMessage;
        update({
          access: { kind: "error", message, code: null },
          notice: { kind: "error", message },
        });
        return Promise.resolve({ kind: "failed" as const, message, code: null });
      }
      return refresh();
    },
    setEnabled(enabled: boolean): Promise<ChapterBoundaryReadOutcome> | void {
      if (disposed || state.enabled === enabled) return;
      if (!enabled) {
        pause(
          { enabled: false },
          {
            kind: "info",
            message: "The recording notice is closed on this phone. Recording has not started.",
          },
        );
        return;
      }
      update({
        enabled: true,
        access: { kind: "idle" },
        pending: null,
        failure: null,
        notice: null,
        ...resetAnnouncement(),
      });
      if (state.foreground && state.callId && state.participantSid) {
        return refresh();
      }
    },
    setForeground(foreground: boolean): Promise<ChapterBoundaryReadOutcome> | void {
      if (disposed || state.foreground === foreground) return;
      if (!foreground) {
        pause(
          { foreground: false },
          {
            kind: "warning",
            message:
              "The recording notice is paused while StoryTime is in the background. Recording has not started.",
          },
        );
        return;
      }
      update({
        foreground: true,
        notice: state.notice?.kind === "warning" ? null : state.notice,
      });
      if (state.enabled && state.callId && state.participantSid) {
        return refresh();
      }
    },
    refresh,
    markNoticeVisible,
    clearNoticeVisibility,
    requestAnnouncement,
    begin(): Promise<ChapterBoundaryCommandOutcome> {
      return send("begin");
    },
    acknowledge(): Promise<ChapterBoundaryCommandOutcome> {
      return send("acknowledge");
    },
    cancel(): Promise<ChapterBoundaryCommandOutcome> {
      return send("cancel");
    },
    dispose() {
      if (disposed) return;
      halt();
      disposed = true;
      listeners.clear();
    },
  };
}

export type ChapterBoundaryCoordinator = ReturnType<typeof createChapterBoundaryCoordinator>;
