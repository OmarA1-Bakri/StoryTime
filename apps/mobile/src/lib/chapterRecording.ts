import { createChapterBoundaryRequestId } from "./chapterBoundary";
import type { ChapterEntryRole } from "./chapterEntry";
import type { CallId } from "./foregroundCalls";

const phases = [
  "off",
  "starting",
  "recording",
  "degraded",
  "recovering",
  "stopping",
  "stopped",
] as const;
type RecordingPhase = (typeof phases)[number];
export type RecordingCommand = "start" | "stop" | "help";

export type RecordingView = {
  callId: CallId;
  version: number;
  authorityRevision: number;
  boundaryVersion: number;
  role: ChapterEntryRole;
  phase: RecordingPhase;
  canPublish: boolean;
  canStart: boolean;
  canStop: boolean;
  activeStreams: number;
};

type RecordingTarget = { callId: CallId; participantSid: string };
export type RecordingRequest = RecordingTarget & {
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedBoundaryVersion: number;
  requestId: string;
  command: RecordingCommand;
};

export type RecordingTransport = {
  read(target: RecordingTarget, signal: AbortSignal): Promise<unknown>;
  command(request: RecordingRequest, signal: AbortSignal): Promise<unknown>;
};

export type RecordingMedia = {
  setAuthority(current: (() => boolean) | null): void;
  retry(): void;
};

export type ChapterMediaStatus = "off" | "connecting" | "live" | "permission" | "interrupted";

export type RecordingState = {
  view: RecordingView | null;
  read: "idle" | "loading" | "ready" | "denied" | "error";
  pending: RecordingCommand | null;
  commandFailed: boolean;
  canRequestStop: boolean;
};

export const initialRecordingState: RecordingState = {
  view: null,
  read: "idle",
  pending: null,
  commandFailed: false,
  canRequestStop: false,
};

export function parseRecordingView(raw: unknown): RecordingView | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const {
    callId,
    version,
    authorityRevision,
    boundaryVersion,
    role,
    phase,
    canPublish,
    canStart,
    canStop,
    activeStreams,
    ...rest
  } = raw as Record<string, unknown>;
  const counter = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  const mediaPhase =
    phase === "starting" || phase === "recording" || phase === "degraded" || phase === "recovering";
  if (
    Object.keys(rest).length !== 0 ||
    typeof callId !== "string" ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(callId) ||
    !counter(version) ||
    !counter(authorityRevision) ||
    !(
      counter(boundaryVersion) ||
      (boundaryVersion === 0 && phase === "off" && canStart === false)
    ) ||
    (role !== "remote" && role !== "child") ||
    !phases.some((candidate) => candidate === phase) ||
    typeof canPublish !== "boolean" ||
    (canPublish && !mediaPhase) ||
    typeof canStart !== "boolean" ||
    (canStart && (role !== "remote" || phase !== "off")) ||
    typeof canStop !== "boolean" ||
    typeof activeStreams !== "number" ||
    !Number.isInteger(activeStreams) ||
    activeStreams < 0 ||
    activeStreams > 4
  )
    return null;
  return {
    callId: callId as CallId,
    version,
    authorityRevision,
    boundaryVersion,
    role,
    phase: phase as RecordingPhase,
    canPublish,
    canStart,
    canStop,
    activeStreams,
  };
}

type Binding = RecordingTarget &
  Pick<RecordingView, "version" | "authorityRevision" | "role"> & {
    media?: RecordingMedia;
  };

const maxReadAgeMs = 5_000;
const commandTimeoutMs = 10_000;

async function boundedRequest(
  controller: AbortController,
  duration: number,
  send: (signal: AbortSignal) => Promise<unknown>,
) {
  const { signal } = controller;
  let onAbort: () => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("recording_request_cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const timeout = setTimeout(() => controller.abort(), duration);
  try {
    return await Promise.race([cancelled, send(signal)]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}

export function createChapterRecording(
  transport: RecordingTransport,
  publish: (state: RecordingState) => void,
  { now = Date.now, newId = createChapterBoundaryRequestId } = {},
) {
  let state = initialRecordingState;
  let binding: Binding | null = null;
  let revision = 0;
  let lastView: RecordingView | null = null;
  let lease: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
  let suspended = false;
  let readOnly = false;
  let retry: RecordingRequest | null = null;
  let inFlight: Promise<void> | null = null;
  let requestController: AbortController | null = null;

  function update(patch: Partial<RecordingState>) {
    state = { ...state, ...patch };
    publish(state);
  }

  function revoke() {
    clearTimeout(lease);
    deadline = 0;
    binding?.media?.setAuthority(null);
  }

  function invalidate() {
    revision += 1;
    requestController?.abort();
    requestController = null;
    inFlight = null;
    revoke();
  }

  function matched(raw: unknown, target: Binding) {
    const view = parseRecordingView(raw);
    const settled = view?.phase === "stopping" || view?.phase === "stopped";
    if (
      !view ||
      view.callId !== target.callId ||
      view.role !== target.role ||
      (settled
        ? view.authorityRevision < (lastView?.authorityRevision ?? target.authorityRevision) ||
          view.canPublish ||
          view.canStart ||
          view.canStop
        : view.authorityRevision !== target.authorityRevision ||
          readOnly ||
          lastView?.phase === "stopping" ||
          lastView?.phase === "stopped") ||
      view.version < (lastView?.version ?? target.version) ||
      view.boundaryVersion < (lastView?.boundaryVersion ?? 0) ||
      (lastView?.phase !== undefined &&
        lastView.phase !== "off" &&
        (view.boundaryVersion !== lastView.boundaryVersion || view.phase === "off"))
    )
      return null;
    return view;
  }

  function fail(read: "denied" | "error") {
    revoke();
    update({ read, view: null });
  }

  function refresh() {
    if (inFlight) return inFlight;
    const target = binding;
    if (!target || state.pending) return Promise.resolve();
    const operation = revision;
    const expires = now() + maxReadAgeMs;
    const controller = new AbortController();
    requestController = controller;
    if (state.read === "idle") update({ read: "loading" });
    async function read(target: Binding) {
      try {
        const raw = await boundedRequest(controller, maxReadAgeMs, (signal) =>
          transport.read({ callId: target.callId, participantSid: target.participantSid }, signal),
        );
        if (operation !== revision) return;
        const view = matched(raw, target);
        if (!view || now() >= expires) {
          fail(raw === null ? "denied" : "error");
          return;
        }
        lastView = view;
        clearTimeout(lease);
        deadline = expires;
        update({ read: "ready", view, canRequestStop: view.canStop });
        if (operation !== revision) return;
        lease = setTimeout(() => {
          if (operation === revision && deadline === expires) fail("error");
        }, expires - now());
        target.media?.setAuthority(
          view.canPublish && !suspended
            ? () =>
                operation === revision && !suspended && now() < deadline && !!state.view?.canPublish
            : null,
        );
      } catch {
        if (operation === revision) fail("error");
      } finally {
        if (requestController === controller) requestController = null;
      }
    }
    const task = read(target).finally(() => {
      if (inFlight === task) inFlight = null;
    });
    inFlight = task;
    return task;
  }

  return {
    getState: () => state,
    hasActivated: () => lastView !== null && lastView.phase !== "off",
    bind(target: Binding | null) {
      invalidate();
      binding = target;
      lastView = null;
      retry = null;
      suspended = false;
      readOnly = false;
      update(initialRecordingState);
    },
    finish() {
      if (!binding || readOnly) return;
      readOnly = true;
      invalidate();
      const view = state.view;
      update({
        view: view?.phase === "stopping" || view?.phase === "stopped" ? view : null,
        pending: null,
        canRequestStop: false,
      });
      void refresh();
    },
    interrupt() {
      // A provider or connection change invalidates pending reads as well as the current lease.
      invalidate();
      update({ view: null, read: "idle", pending: null });
    },
    refresh,
    async command(command: RecordingCommand, boundaryVersion?: number) {
      const target = binding;
      const view = state.view ?? lastView;
      if (!target || !view || state.pending || readOnly) return;
      if (
        command === "start"
          ? !view.canStart ||
            state.view !== view ||
            now() >= deadline ||
            view.boundaryVersion !== boundaryVersion
          : !view.canStop
      )
        return;
      invalidate();
      const operation = revision;
      if (command !== "start") suspended = true;
      const controller = new AbortController();
      requestController = controller;
      update({ pending: command, commandFailed: false });
      try {
        const request =
          retry?.command === command &&
          retry.expectedCallVersion === view.version &&
          retry.expectedBoundaryVersion === view.boundaryVersion
            ? retry
            : {
                callId: target.callId,
                participantSid: target.participantSid,
                expectedCallVersion: view.version,
                expectedAuthorityRevision: view.authorityRevision,
                expectedBoundaryVersion: view.boundaryVersion,
                requestId: newId(),
                command,
              };
        retry = request;
        const raw = await boundedRequest(controller, commandTimeoutMs, (signal) =>
          transport.command(request, signal),
        );
        if (operation !== revision) return;
        const result = matched(raw, target);
        if (result) {
          lastView = result;
          if (result.phase === "stopping" || result.phase === "stopped") readOnly = true;
          retry = null;
        }
        update({
          view: result?.phase === "stopping" || result?.phase === "stopped" ? result : null,
          read: result ? "loading" : "denied",
          commandFailed: !result,
          canRequestStop: result?.canStop ?? state.canRequestStop,
        });
      } catch {
        if (operation === revision) update({ view: null, read: "error", commandFailed: true });
      } finally {
        if (requestController === controller) requestController = null;
        if (operation === revision) {
          update({ pending: null });
          await refresh();
        }
      }
    },
  };
}

export function recordingStatus(view: RecordingView | null) {
  switch (view?.phase) {
    case "off":
      return "Recording off";
    case "starting":
      return "Recording starting. Waiting for all four streams.";
    case "recording":
      return "Recording in progress";
    case "degraded":
      return "Recording degraded. Part of the chapter may be missing.";
    case "recovering":
      return "Recording recovering. Some streams may be missing.";
    case "stopping":
      return "Recording stopping";
    case "stopped":
      return "Recording stopped";
    default:
      return "Recording status unavailable";
  }
}
