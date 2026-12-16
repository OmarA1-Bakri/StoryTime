import type { ChapterEntryRole } from "./chapterEntry";
import { callErrorCode, createCallRequestId, type CallId } from "./foregroundCalls";

/**
 * Mobile chapter story-setup client (setup68).
 *
 * After the chapter call is ACTIVE, this phone has four provider-confirmed media streams and this
 * exact LiveKit participant SID is still the server-bound connection, the two grown-ups choose the
 * five story ingredients together. The child chooses first, then the roles alternate; after the
 * fifth choice the remote grown-up confirms the lock and holds the first open baton (version 1,
 * version 0 before the lock).
 *
 * The server is authoritative for whose turn it is, which approved catalogue options exist, every
 * recorded choice and both versions. This module only validates that projection, sends bounded
 * commands and never derives a choice from local state. No free text, chat, AI prompt or turn
 * capture crosses this boundary.
 */

export const chapterSetupCategoryOrder = [
  "character",
  "setting",
  "problem",
  "tone",
  "visualFormat",
] as const;

export type ChapterSetupCategory = (typeof chapterSetupCategoryOrder)[number];
export type ChapterSetupRole = ChapterEntryRole;
export type ChapterSetupPhase = "choosing" | "confirming" | "locked";

export type ChapterSetupOption = {
  id: string;
  label: string;
};

export type ChapterSetupChoice = {
  category: ChapterSetupCategory;
  optionId: string;
  label: string;
  role: ChapterSetupRole;
};

export type ChapterSetupView = {
  callId: CallId;
  /** Current call version from the server, never a local copy. */
  version: number;
  authorityRevision: number;
  /** Current chapter setup version; supplied back to the command exactly as returned. */
  chapterVersion: number;
  role: ChapterSetupRole;
  phase: ChapterSetupPhase;
  actor: ChapterSetupRole;
  category: ChapterSetupCategory | null;
  options: ChapterSetupOption[];
  choices: ChapterSetupChoice[];
  /** 0 before the lock, 1 for the first open baton held by the remote grown-up. */
  batonVersion: number;
  /** Server-approved recap shown during a continuation's fresh setup. */
  continuation?: {
    chapterNumber: number;
    title: string;
    summary: string;
  };
};

export type ChapterSetupReadPayload =
  { kind: "available"; view: ChapterSetupView } | { kind: "unavailable" } | { kind: "invalid" };

export type ChapterSetupCommand = "choose" | "lock";

export type ChapterSetupCommandRequest =
  | {
      callId: CallId;
      participantSid: string;
      expectedCallVersion: number;
      expectedAuthorityRevision: number;
      expectedChapterVersion: number;
      requestId: string;
      command: "choose";
      optionId: string;
    }
  | {
      callId: CallId;
      participantSid: string;
      expectedCallVersion: number;
      expectedAuthorityRevision: number;
      expectedChapterVersion: number;
      requestId: string;
      command: "lock";
    };

export type ChapterSetupTransport = {
  read(args: { callId: CallId; participantSid: string }): Promise<unknown>;
  command(request: ChapterSetupCommandRequest): Promise<unknown>;
};

export type ChapterSetupAccessState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "available"; view: ChapterSetupView }
  | { kind: "unavailable" }
  | { kind: "denied"; message: string; code: string | null }
  | { kind: "error"; message: string; code: string | null };

export type ChapterSetupFailure = {
  kind: "denied" | "error";
  message: string;
  code: string | null;
};

export type ChapterSetupNotice = {
  kind: "info" | "warning" | "error";
  message: string;
};

export type ChapterSetupState = {
  enabled: boolean;
  foreground: boolean;
  callId: CallId | null;
  participantSid: string | null;
  role: ChapterSetupRole | null;
  expectedAuthorityRevision: number | null;
  access: ChapterSetupAccessState;
  pending: ChapterSetupCommand | null;
  failure: ChapterSetupFailure | null;
  notice: ChapterSetupNotice | null;
  /** A fresh server read backs every command. A lapsed lease only permits display. */
  fresh: boolean;
  expiresAt: number | null;
};

export type ChapterSetupReadOutcome =
  | { kind: "applied"; view: ChapterSetupView | null }
  | { kind: "stale" }
  | { kind: "failed"; message: string; code: string | null };

export type ChapterSetupCommandOutcome =
  | { kind: "applied"; view: ChapterSetupView }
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

export type ChapterSetupCoordinatorOptions = {
  transport: ChapterSetupTransport;
  newId?: () => string;
  now?: () => number;
  /** Test-only bound; never longer than the visible read lease. */
  leaseMs?: number;
};

export const chapterSetupLeaseMs = 6_000;
const maxIdentifierLength = 256;
const maxOptions = 12;
const maxLabelLength = 80;
const maxOptionIdLength = 128;
const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,253}$/;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const optionIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

const chapterSetupKeys = [
  "callId",
  "version",
  "authorityRevision",
  "chapterVersion",
  "role",
  "phase",
  "actor",
  "category",
  "options",
  "choices",
  "batonVersion",
] as const;
const chapterSetupContinuationKeys = [...chapterSetupKeys, "continuation"] as const;
const continuationKeys = ["chapterNumber", "title", "summary"] as const;
const optionKeys = ["id", "label"] as const;
const choiceKeys = ["category", "optionId", "label", "role"] as const;

const categorySet: ReadonlySet<string> = new Set(chapterSetupCategoryOrder);
const phaseSet: ReadonlySet<string> = new Set(["choosing", "confirming", "locked"]);

const phaseRank: Record<ChapterSetupPhase, number> = {
  choosing: 0,
  confirming: 1,
  locked: 2,
};

/** Visible, age-appropriate prompt for each of the five story ingredients. */
export const chapterSetupCategoryPrompts: Record<ChapterSetupCategory, string> = {
  character: "Who is this story about?",
  setting: "Where does the story happen?",
  problem: "What goes wrong in the story?",
  tone: "How should the story feel?",
  visualFormat: "How should the pictures look?",
};

export const chapterSetupCategoryLabels: Record<ChapterSetupCategory, string> = {
  character: "Character",
  setting: "Setting",
  problem: "Problem",
  tone: "Feeling",
  visualFormat: "Pictures",
};

export const chapterSetupUnavailableMessage =
  "Story choices are not available on this phone. Check the chapter again.";
export const chapterSetupUnverifiedMessage =
  "StoryTime received story choices it could not verify. Check again.";
export const chapterSetupChangedMessage =
  "These story choices changed. Check the latest choices before continuing.";
export const chapterSetupExpiredMessage =
  "These story choices need a fresh check before anyone can choose. Check again.";

const deniedSetupCodes = new Set([
  "authentication_required",
  "adult_not_registered",
  "call_access_denied",
  "call_device_unavailable",
  "chapter_access_denied",
  "chapter_setup_denied",
  "device_revoked",
  "device_unavailable",
  "participant_mismatch",
  "participant_not_present",
]);

const conflictSetupCodes = new Set([
  "call_authority_changed",
  "call_version_conflict",
  "chapter_setup_conflict",
  "chapter_setup_expired",
  "chapter_setup_stale",
  "chapter_version_conflict",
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

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isBatonVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isOptionId(value: unknown): value is string {
  return typeof value === "string" && optionIdPattern.test(value);
}

function isRequestId(value: unknown): value is string {
  return typeof value === "string" && requestIdPattern.test(value);
}

function isRole(value: unknown): value is ChapterSetupRole {
  return value === "remote" || value === "child";
}

function isCategory(value: unknown): value is ChapterSetupCategory {
  return typeof value === "string" && categorySet.has(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Rejects invisible/control characters and bidi overrides before any label reaches the screen. */
function safeLabel(value: unknown, maxLength = maxLabelLength): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  if (!label || label.length > maxLength) return null;
  for (const character of label) {
    const code = character.codePointAt(0) ?? 0;
    if (
      code <= 0x1f ||
      code === 0x7f ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return null;
    }
  }
  return label;
}

function parseContinuation(value: unknown): ChapterSetupView["continuation"] {
  if (!isRecord(value) || !hasExactKeys(value, continuationKeys)) return undefined;
  const { chapterNumber, title, summary } = value;
  if (!isPositiveInteger(chapterNumber) || chapterNumber < 2) return undefined;
  const safeTitle = typeof title === "string" && title.length <= 64 && safeLabel(title, 64);
  const safeSummary =
    typeof summary === "string" && summary.length <= 240 && safeLabel(summary, 240);
  if (!safeTitle || !safeSummary) return undefined;
  return { chapterNumber, title: safeTitle, summary: safeSummary };
}

/** The child chooses first; after each choice the role alternates. */
export function chapterSetupTurnRole(chosenCount: number): ChapterSetupRole {
  return chosenCount % 2 === 0 ? "child" : "remote";
}

/**
 * The server returns `null` when this participant may not see setup, or the exact setup projection
 * with an optional continuation recap before lock. A malformed projection uses setup's existing
 * validation failure and recovery path.
 */
export function parseChapterSetupView(value: unknown): ChapterSetupView | null {
  if (!isRecord(value)) return null;
  const hasContinuation = Object.hasOwn(value, "continuation");
  if (!hasExactKeys(value, hasContinuation ? chapterSetupContinuationKeys : chapterSetupKeys)) {
    return null;
  }
  const {
    callId,
    version,
    authorityRevision,
    chapterVersion,
    role,
    phase,
    actor,
    category,
    options,
    choices,
    batonVersion,
  } = value;
  if (!isOpaqueIdentifier(callId)) return null;
  if (
    !isPositiveInteger(version) ||
    !isPositiveInteger(authorityRevision) ||
    !isPositiveInteger(chapterVersion)
  ) {
    return null;
  }
  if (!isRole(role) || !isRole(actor)) return null;
  if (typeof phase !== "string" || !phaseSet.has(phase)) return null;
  if (category !== null && !isCategory(category)) return null;
  if (!isBatonVersion(batonVersion)) return null;
  if (!Array.isArray(options) || options.length > maxOptions) return null;
  if (!Array.isArray(choices) || choices.length > chapterSetupCategoryOrder.length) return null;

  const parsedOptions: ChapterSetupOption[] = [];
  const optionIds = new Set<string>();
  for (const option of options) {
    if (!isRecord(option) || !hasExactKeys(option, optionKeys)) return null;
    const label = safeLabel(option.label);
    if (!isOptionId(option.id) || option.id.length > maxOptionIdLength || !label) return null;
    if (optionIds.has(option.id)) return null;
    optionIds.add(option.id);
    parsedOptions.push({ id: option.id, label });
  }

  const parsedChoices: ChapterSetupChoice[] = [];
  for (const [index, choice] of choices.entries()) {
    if (!isRecord(choice) || !hasExactKeys(choice, choiceKeys)) return null;
    if (!isCategory(choice.category) || !isOptionId(choice.optionId)) return null;
    if (choice.optionId.length > maxOptionIdLength) return null;
    const label = safeLabel(choice.label);
    if (!label || !isRole(choice.role)) return null;
    if (choice.category !== chapterSetupCategoryOrder[index]) return null;
    if (choice.role !== chapterSetupTurnRole(index)) return null;
    parsedChoices.push({
      category: choice.category,
      optionId: choice.optionId,
      label,
      role: choice.role,
    });
  }

  const typedPhase = phase as ChapterSetupPhase;
  const continuation = hasContinuation ? parseContinuation(value.continuation) : undefined;
  if (hasContinuation && (!continuation || typedPhase === "locked")) return null;
  if (typedPhase === "choosing") {
    if (parsedChoices.length >= chapterSetupCategoryOrder.length) return null;
    if (category !== chapterSetupCategoryOrder[parsedChoices.length]) return null;
    if (actor !== chapterSetupTurnRole(parsedChoices.length)) return null;
    if (batonVersion !== 0) return null;
  } else if (typedPhase === "confirming") {
    if (parsedChoices.length !== chapterSetupCategoryOrder.length) return null;
    if (category !== null || actor !== "remote") return null;
    if (batonVersion !== 0) return null;
    if (parsedOptions.length !== 0) return null;
  } else {
    if (parsedChoices.length !== chapterSetupCategoryOrder.length) return null;
    if (category !== null || parsedOptions.length !== 0) return null;
    if (batonVersion < 1) return null;
  }
  // Options exist only for the one open category. Outside the choosing phase the catalogue is
  // empty, so no control can be rendered from a stale turn.
  if (typedPhase !== "choosing" && parsedOptions.length !== 0) return null;

  return {
    callId: callId as CallId,
    version,
    authorityRevision,
    chapterVersion,
    role,
    phase: typedPhase,
    actor,
    category: category as ChapterSetupCategory | null,
    options: parsedOptions,
    choices: parsedChoices,
    batonVersion,
    ...(continuation ? { continuation } : {}),
  };
}

export function parseChapterSetupRead(value: unknown): ChapterSetupReadPayload {
  if (value === null) return { kind: "unavailable" };
  const view = parseChapterSetupView(value);
  return view ? { kind: "available", view } : { kind: "invalid" };
}

export function chapterSetupChoice(
  view: ChapterSetupView,
  category: ChapterSetupCategory,
): ChapterSetupChoice | null {
  return view.choices.find((choice) => choice.category === category) ?? null;
}

/** The role that holds the first open baton, only once the story is locked. */
export function chapterSetupFirstBatonRole(view: ChapterSetupView): ChapterSetupRole | null {
  return view.phase === "locked" && view.batonVersion >= 1 ? "remote" : null;
}

export function chapterSetupPendingChoice(
  view: ChapterSetupView,
  role: ChapterSetupRole,
): ChapterSetupCategory | null {
  return view.phase === "choosing" && view.actor === role ? view.category : null;
}

export function chapterSetupFailure(error: unknown): ChapterSetupFailure {
  const code = callErrorCode(error);
  const denied = code !== null && deniedSetupCodes.has(code);
  return {
    kind: denied ? "denied" : "error",
    message: chapterSetupErrorMessage(code),
    code,
  };
}

function chapterSetupErrorMessage(code: string | null): string {
  if (code === null) {
    return "StoryTime could not check the story choices. Check your connection and try again.";
  }
  if (deniedSetupCodes.has(code)) {
    return "This phone cannot see the story choices for this chapter. Rejoin the chapter.";
  }
  if (conflictSetupCodes.has(code)) return chapterSetupChangedMessage;
  switch (code) {
    case "chapter_setup_unavailable":
    case "chapter_access_unavailable":
    case "calls_unavailable":
      return chapterSetupUnavailableMessage;
    case "chapter_setup_version_invalid":
      return "StoryTime could not read the story choices. Check again.";
    default:
      return "StoryTime could not finish that story choice. Check your connection and try again.";
  }
}

export function initialChapterSetupState(): ChapterSetupState {
  return {
    enabled: false,
    foreground: true,
    callId: null,
    participantSid: null,
    role: null,
    expectedAuthorityRevision: null,
    access: { kind: "idle" },
    pending: null,
    failure: null,
    notice: null,
    fresh: false,
    expiresAt: null,
  };
}

function availableView(state: ChapterSetupState): ChapterSetupView | null {
  return state.access.kind === "available" ? state.access.view : null;
}

function commonGuard(state: ChapterSetupState): ChapterSetupCommandOutcome | null {
  if (!state.enabled) return { kind: "blocked", reason: "not_enabled" };
  if (!state.foreground) return { kind: "blocked", reason: "not_foreground" };
  if (state.callId === null || state.participantSid === null || state.role === null) {
    return { kind: "blocked", reason: "not_connected" };
  }
  return null;
}

export function chapterSetupCanChoose(
  state: ChapterSetupState,
  optionId?: string,
  now = Date.now(),
): boolean {
  if (commonGuard(state) !== null || state.pending !== null || !state.fresh) return false;
  if (state.expiresAt === null || now >= state.expiresAt) return false;
  const view = availableView(state);
  if (!view || view.phase !== "choosing" || view.actor !== view.role) return false;
  if (optionId !== undefined && !view.options.some((option) => option.id === optionId))
    return false;
  return true;
}

export function chapterSetupCanLock(state: ChapterSetupState, now = Date.now()): boolean {
  if (commonGuard(state) !== null || state.pending !== null || !state.fresh) return false;
  if (state.expiresAt === null || now >= state.expiresAt) return false;
  const view = availableView(state);
  return view !== null && view.phase === "confirming" && view.role === "remote";
}

type ViewApplication = { ok: true } | { ok: false; message: string };

function sameChoice(left: ChapterSetupChoice, right: ChapterSetupChoice): boolean {
  return (
    left.category === right.category &&
    left.optionId === right.optionId &&
    left.label === right.label &&
    left.role === right.role
  );
}

/**
 * Owns one story-setup coordinator. Every read and command is invalidated by an account, call,
 * participant, foreground, enabled or authority change. A choice is never rendered optimistically:
 * only the server response or a fresh read can advance the five-choice journey.
 */
export function createChapterSetupCoordinator(options: ChapterSetupCoordinatorOptions) {
  const { transport } = options;
  const newId = options.newId ?? createCallRequestId;
  const now = options.now ?? (() => Date.now());
  const leaseMs =
    typeof options.leaseMs === "number" &&
    Number.isSafeInteger(options.leaseMs) &&
    options.leaseMs >= 1 &&
    options.leaseMs <= chapterSetupLeaseMs
      ? options.leaseMs
      : chapterSetupLeaseMs;
  let state = initialChapterSetupState();
  let disposed = false;
  let epoch = 0;
  let sequence = 0;
  let lease: ReturnType<typeof setTimeout> | undefined;
  let leaseToken = 0;
  let pendingRequest: {
    command: ChapterSetupCommand;
    fingerprint: string;
    requestId: string;
  } | null = null;
  const operations = new Map<string, number>();
  const listeners = new Set<(next: ChapterSetupState) => void>();

  function emit() {
    if (disposed) return;
    for (const listener of listeners) listener(state);
  }

  function update(patch: Partial<ChapterSetupState>) {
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

  function clearLease() {
    clearTimeout(lease);
    lease = undefined;
    leaseToken += 1;
  }

  function halt() {
    epoch += 1;
    sequence += 1;
    operations.clear();
    pendingRequest = null;
    clearLease();
  }

  function armLease(expiresAt: number) {
    clearLease();
    const token = leaseToken;
    lease = setTimeout(
      () => {
        if (disposed || token !== leaseToken) return;
        if (state.expiresAt !== expiresAt) return;
        update({ fresh: false });
      },
      Math.max(0, expiresAt - now()),
    );
  }

  function invalidView(message: string): ChapterSetupReadOutcome {
    halt();
    update({
      access: { kind: "error", message, code: null },
      pending: null,
      failure: null,
      notice: { kind: "error", message },
      fresh: false,
      expiresAt: null,
    });
    return { kind: "failed", message, code: null };
  }

  function applyView(view: ChapterSetupView): ViewApplication {
    if (state.callId !== view.callId || state.role !== view.role) {
      return { ok: false, message: chapterSetupUnverifiedMessage };
    }
    if (state.expectedAuthorityRevision !== view.authorityRevision) {
      return { ok: false, message: chapterSetupChangedMessage };
    }
    const previous = availableView(state);
    if (previous) {
      const regressed =
        view.version < previous.version ||
        view.chapterVersion < previous.chapterVersion ||
        view.batonVersion < previous.batonVersion ||
        phaseRank[view.phase] < phaseRank[previous.phase] ||
        view.choices.length < previous.choices.length;
      if (regressed) return { ok: false, message: chapterSetupUnverifiedMessage };
      for (const [index, choice] of previous.choices.entries()) {
        const next = view.choices[index];
        if (!next || !sameChoice(choice, next)) {
          return { ok: false, message: chapterSetupUnverifiedMessage };
        }
      }
    }
    const expiresAt = now() + leaseMs;
    update({
      access: { kind: "available", view },
      pending: null,
      failure: null,
      notice: null,
      fresh: true,
      expiresAt,
    });
    armLease(expiresAt);
    return { ok: true };
  }

  function refresh(): Promise<ChapterSetupReadOutcome> {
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
    return (async (): Promise<ChapterSetupReadOutcome> => {
      try {
        const raw = await transport.read({ callId, participantSid });
        if (!op.current()) return { kind: "stale" };
        const payload = parseChapterSetupRead(raw);
        if (payload.kind === "invalid") return invalidView(chapterSetupUnverifiedMessage);
        if (payload.kind === "unavailable") {
          halt();
          update({
            access: { kind: "unavailable" },
            pending: null,
            failure: null,
            notice: null,
            fresh: false,
            expiresAt: null,
          });
          return { kind: "applied", view: null };
        }
        const applied = applyView(payload.view);
        if (!applied.ok) return invalidView(applied.message);
        return { kind: "applied", view: payload.view };
      } catch (error) {
        if (!op.current()) return { kind: "stale" };
        const failure = chapterSetupFailure(error);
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
            fresh: false,
            expiresAt: null,
          });
        } else {
          update({
            failure,
            notice: { kind: "warning", message: failure.message },
          });
        }
        return { kind: "failed", message: failure.message, code: failure.code };
      }
    })();
  }

  function blocked(
    reason: Extract<ChapterSetupCommandOutcome, { kind: "blocked" }>["reason"],
  ): ChapterSetupCommandOutcome {
    return { kind: "blocked", reason };
  }

  function commandFingerprint(
    command: ChapterSetupCommand,
    view: ChapterSetupView,
    optionId?: string,
  ): string {
    return JSON.stringify([
      command,
      view.callId,
      view.version,
      view.authorityRevision,
      view.chapterVersion,
      optionId ?? null,
    ]);
  }

  async function send(
    command: ChapterSetupCommand,
    optionId?: string,
  ): Promise<ChapterSetupCommandOutcome> {
    if (disposed) return { kind: "stale" };
    const guard = commonGuard(state);
    if (guard !== null) return guard;
    if (state.pending !== null) return blocked("busy");
    const view = availableView(state);
    if (!view) return blocked("not_ready");
    const currentNow = now();
    if (!state.fresh || state.expiresAt === null || currentNow >= state.expiresAt) {
      update({ notice: { kind: "warning", message: chapterSetupExpiredMessage } });
      void refresh();
      return blocked("expired");
    }

    if (command === "choose") {
      if (view.phase !== "choosing" || view.actor !== view.role) {
        return blocked("not_permitted");
      }
      if (
        !optionId ||
        !isOptionId(optionId) ||
        !view.options.some((item) => item.id === optionId)
      ) {
        return blocked("not_permitted");
      }
    } else if (view.phase !== "confirming" || view.role !== "remote") {
      return blocked("not_permitted");
    }

    const fingerprint = commandFingerprint(command, view, optionId);
    let requestId: string;
    if (pendingRequest !== null && pendingRequest.fingerprint === fingerprint) {
      requestId = pendingRequest.requestId;
    } else {
      requestId = newId();
      if (!isRequestId(requestId)) {
        const message = "StoryTime could not prepare that story choice. Check again.";
        update({ failure: { kind: "error", message, code: null }, notice: null });
        return { kind: "failed", message, code: null };
      }
      pendingRequest = { command, fingerprint, requestId };
    }

    // A read already in flight carries an older chapter version. Invalidate it before the command
    // so a delayed read cannot overwrite the committed result.
    operations.set("read", ++sequence);
    const op = operation("command");
    const request: ChapterSetupCommandRequest =
      command === "choose"
        ? {
            callId: view.callId,
            participantSid: state.participantSid as string,
            expectedCallVersion: view.version,
            expectedAuthorityRevision: view.authorityRevision,
            expectedChapterVersion: view.chapterVersion,
            requestId,
            command: "choose",
            optionId: optionId as string,
          }
        : {
            callId: view.callId,
            participantSid: state.participantSid as string,
            expectedCallVersion: view.version,
            expectedAuthorityRevision: view.authorityRevision,
            expectedChapterVersion: view.chapterVersion,
            requestId,
            command: "lock",
          };
    update({ pending: command, failure: null, notice: null });
    try {
      const raw = await transport.command(request);
      if (!op.current()) return { kind: "stale" };
      const payload = parseChapterSetupRead(raw);
      if (payload.kind === "invalid") {
        pendingRequest = null;
        const message = chapterSetupUnverifiedMessage;
        update({
          pending: null,
          failure: { kind: "error", message, code: null },
          notice: { kind: "error", message },
          fresh: false,
        });
        return { kind: "failed", message, code: null };
      }
      if (payload.kind === "unavailable") {
        pendingRequest = null;
        update({ pending: null });
        await refresh();
        if (state.access.kind === "available") {
          update({
            notice: {
              kind: "warning",
              message: "That story choice was not accepted. Check the latest choices.",
            },
          });
        }
        return blocked("not_permitted");
      }
      const applied = applyView(payload.view);
      if (!applied.ok) {
        pendingRequest = null;
        invalidView(applied.message);
        return { kind: "failed", message: applied.message, code: null };
      }
      pendingRequest = null;
      const messages: Record<ChapterSetupPhase, string> = {
        choosing: "Choice saved. Waiting for the other grown-up.",
        confirming: "All five choices are in. The remote grown-up can lock the story.",
        locked: "The story is locked in. The remote grown-up has the first storytelling turn.",
      };
      update({
        pending: null,
        failure: null,
        notice: { kind: "info", message: messages[payload.view.phase] },
      });
      return { kind: "applied", view: payload.view };
    } catch (error) {
      if (!op.current()) return { kind: "stale" };
      const failure = chapterSetupFailure(error);
      if (failure.kind === "denied") {
        pendingRequest = null;
        halt();
        update({
          access: { kind: "denied", message: failure.message, code: failure.code },
          pending: null,
          failure: null,
          notice: null,
          fresh: false,
          expiresAt: null,
        });
      } else {
        if (failure.code !== null) pendingRequest = null;
        update({
          pending: null,
          failure,
          notice: { kind: "error", message: failure.message },
          ...(conflictSetupCodes.has(failure.code ?? "") ? { fresh: false } : {}),
        });
        if (conflictSetupCodes.has(failure.code ?? "")) void refresh();
      }
      return { kind: "failed", message: failure.message, code: failure.code };
    }
  }

  function pause(patch: Partial<ChapterSetupState>, notice: ChapterSetupNotice | null) {
    halt();
    update({
      ...patch,
      access: { kind: "idle" },
      pending: null,
      failure: null,
      notice,
      fresh: false,
      expiresAt: null,
    });
  }

  return {
    getState(): ChapterSetupState {
      return state;
    },
    subscribe(listener: (next: ChapterSetupState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open(input: {
      callId: CallId;
      participantSid: string;
      role: ChapterSetupRole;
      expectedAuthorityRevision: number;
    }): Promise<ChapterSetupReadOutcome> {
      if (disposed) return Promise.resolve({ kind: "stale" as const });
      halt();
      state = {
        ...initialChapterSetupState(),
        foreground: state.foreground,
        enabled: state.enabled,
        callId: input.callId,
        participantSid: input.participantSid,
        role: input.role,
        expectedAuthorityRevision: input.expectedAuthorityRevision,
      };
      emit();
      if (
        !isOpaqueIdentifier(input.callId) ||
        !isParticipantSid(input.participantSid) ||
        !isPositiveInteger(input.expectedAuthorityRevision) ||
        !isRole(input.role)
      ) {
        const message = chapterSetupUnverifiedMessage;
        update({
          access: { kind: "error", message, code: null },
          notice: { kind: "error", message },
        });
        return Promise.resolve({ kind: "failed" as const, message, code: null });
      }
      return refresh();
    },
    setEnabled(enabled: boolean): Promise<ChapterSetupReadOutcome> | void {
      if (disposed || state.enabled === enabled) return;
      if (!enabled) {
        pause(
          { enabled: false },
          { kind: "info", message: "Story choices are closed on this phone." },
        );
        return;
      }
      update({
        enabled: true,
        access: { kind: "idle" },
        pending: null,
        failure: null,
        notice: null,
        fresh: false,
        expiresAt: null,
      });
      if (state.foreground && state.callId !== null && state.participantSid !== null) {
        return refresh();
      }
    },
    setForeground(foreground: boolean): Promise<ChapterSetupReadOutcome> | void {
      if (disposed || state.foreground === foreground) return;
      if (!foreground) {
        pause(
          { foreground: false },
          {
            kind: "warning",
            message: "Story choices are paused while StoryTime is in the background.",
          },
        );
        return;
      }
      update({
        foreground: true,
        notice: state.notice?.kind === "warning" ? null : state.notice,
      });
      if (state.enabled && state.callId !== null && state.participantSid !== null) {
        return refresh();
      }
    },
    setAuthorityRevision(authorityRevision: number): Promise<ChapterSetupReadOutcome> | void {
      if (disposed || state.expectedAuthorityRevision === authorityRevision) return;
      halt();
      update({
        expectedAuthorityRevision: authorityRevision,
        access: { kind: "idle" },
        pending: null,
        failure: null,
        notice: { kind: "warning", message: chapterSetupChangedMessage },
        fresh: false,
        expiresAt: null,
      });
      if (
        state.enabled &&
        state.foreground &&
        state.callId !== null &&
        state.participantSid !== null
      ) {
        return refresh();
      }
    },
    refresh,
    choose(optionId: string): Promise<ChapterSetupCommandOutcome> {
      return send("choose", optionId);
    },
    lock(): Promise<ChapterSetupCommandOutcome> {
      return send("lock");
    },
    dispose() {
      if (disposed) return;
      halt();
      disposed = true;
      listeners.clear();
    },
  };
}

export type ChapterSetupCoordinator = ReturnType<typeof createChapterSetupCoordinator>;
