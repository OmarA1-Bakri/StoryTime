"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { changeChapterRecording, loadChapterRecording } from "./actions";
import { chapterRecordingCopy } from "./recording";
import type { ChapterRecordingPhase, ChapterRecordingView } from "./recording";
import { ChapterRecordingController } from "./recording";
import type { ChapterRoom } from "./chapter";
import { unwrap } from "./model";
import type { CallFailure } from "./model";
import type { LobbyTrack } from "./lobby";

const failureCopy: Partial<Record<CallFailure, string>> = {
  account_changed: "Your adult account changed. Reload calls before recording.",
  denied: "This device can’t record this chapter.",
  session: "Your adult session is no longer valid. Reload calls and sign in again.",
  unavailable: "The recording service is unavailable right now. Try again.",
  offline: "This browser is offline. Recording controls are paused.",
  invalid: "That recording request isn’t valid. Check the current status again.",
  stale: "Recording state changed. The latest server status is shown.",
  expired: "This recording has expired.",
  authority: "Recording authority changed, so this browser stopped its camera and microphone.",
  conflict: "Recording state changed at the same time. Check the current status and try again.",
  transition: "That recording action isn’t available now.",
  not_ready: "The recording isn’t ready yet.",
  closed: "This chapter’s recording is closed.",
  media: "Camera or microphone access was denied or unavailable. Both are stopped.",
  recent_auth: "StoryTime needs a recent adult verification before this recording action.",
  rate_limited: "Too many verification attempts. Wait a minute and try again.",
};

const activePhases = new Set<ChapterRecordingPhase>([
  "starting",
  "recording",
  "degraded",
  "recovering",
]);

function RecordingVideoTile({
  track,
  label,
  muted,
}: {
  track: LobbyTrack | null;
  label: string;
  muted?: boolean;
}) {
  const element = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const node = element.current;
    if (!node) return;
    if (!track) {
      node.srcObject = null;
      return;
    }
    track.attach(node);
    return () => track.detach(node);
  }, [track]);
  return (
    <figure className="calls-tile">
      <video ref={element} autoPlay playsInline muted={muted} aria-label={`${label} camera`} />
      <figcaption>{track ? label : `${label} — camera off`}</figcaption>
    </figure>
  );
}

function RecordingAudioTrack({ track }: { track: LobbyTrack | null }) {
  const element = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const node = element.current;
    if (!node) return;
    if (!track) {
      node.srcObject = null;
      return;
    }
    track.attach(node);
    return () => track.detach(node);
  }, [track]);
  return <audio ref={element} autoPlay aria-label="Other side microphone" />;
}

function streamSummary(view: ChapterRecordingView, child: boolean) {
  if (view.activeStreams >= 4) {
    return child ? "Everything is connected." : "All 4 media streams are confirmed.";
  }
  return child
    ? `${view.activeStreams} of 4 picture and sound connections are ready.`
    : `${view.activeStreams} of 4 media streams confirmed.`;
}

/**
 * Persistent, truthful recording status over the already connected chapter room. This surface is
 * age-appropriate but never simplifies away a degraded, stopped or unauthorized state: the phase
 * and stream count come from the server, and media is only rendered while the controller proves
 * the exact connection and permission are current.
 */
export function ChapterRecordingPanel({
  callId,
  participantSid,
  sessionId,
  room,
  isConnectionCurrent,
  onStarted,
  onViewChange,
  callEnding = false,
}: {
  callId: string;
  participantSid: string;
  sessionId: string;
  room: ChapterRoom;
  isConnectionCurrent: () => boolean;
  onStarted?: () => void;
  onViewChange?: (view: ChapterRecordingView | null) => void;
  callEnding?: boolean;
}) {
  const heading = useId();
  const dock = useRef<HTMLDivElement>(null);
  const recordingTitle = useRef<HTMLHeadingElement>(null);
  const indicatorElement = useRef<HTMLSpanElement>(null);
  const focusedAction = useRef<HTMLButtonElement>(null);
  const [controller] = useState(
    () =>
      new ChapterRecordingController({
        callId,
        participantSid,
        room,
        isConnectionCurrent,
        transport: {
          read: async (input) => unwrap(await loadChapterRecording(sessionId, input)),
          command: async (input) => unwrap(await changeChapterRecording(sessionId, input)),
        },
      }),
  );
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    controller.setEnabled(true);
    return () => {
      mounted.current = false;
      controller.setEnabled(false);
      // StrictMode replays setup/cleanup synchronously; dispose only after a real unmount.
      queueMicrotask(() => {
        if (!mounted.current) controller.dispose();
      });
    };
  }, [controller]);

  useEffect(() => {
    const sync = () => controller.setForeground(document.visibilityState === "visible");
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, [controller]);

  useEffect(() => {
    onViewChange?.(state.view);
  }, [onViewChange, state.view]);

  useEffect(() => {
    const online = () => controller.setOnline(true);
    const offline = () => controller.setOnline(false);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    controller.setOnline(navigator.onLine);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }, [controller]);

  useEffect(() => {
    if (!state.foreground || !state.online || state.accountChanged) return;
    const timer = window.setInterval(() => void controller.refresh(), 3_000);
    return () => window.clearInterval(timer);
  }, [controller, state.accountChanged, state.foreground, state.online]);

  const view = state.view;
  const ending = Boolean(callEnding && view && view.phase !== "off" && view.phase !== "stopped");
  const phase = ending ? "stopping" : (view?.phase ?? "off");
  const copy = chapterRecordingCopy(phase);
  const child = view?.role === "child";
  const showDock = Boolean(view && (activePhases.has(view.phase) || phase === "stopping"));
  const canStop = !ending && Boolean(view?.canStop);
  const canAskForHelp = !ending && Boolean(view && activePhases.has(view.phase));

  useLayoutEffect(() => {
    if (!focusedAction.current || focusedAction.current.isConnected) return;
    focusedAction.current = null;
    if (document.activeElement !== document.body) return;
    (showDock ? indicatorElement.current : recordingTitle.current)?.focus();
  }, [canAskForHelp, canStop, showDock]);

  useLayoutEffect(() => {
    const element = dock.current;
    const page = element?.closest<HTMLElement>(".calls-page");
    if (!element || !page) return;

    const reserveSpace = () => {
      page.style.setProperty("--calls-recording-dock-size", `${element.offsetHeight}px`);
    };
    reserveSpace();
    const observer = new ResizeObserver(reserveSpace);
    observer.observe(element);
    return () => {
      observer.disconnect();
      page.style.removeProperty("--calls-recording-dock-size");
    };
  }, [showDock]);

  useEffect(() => {
    if (view && view.phase !== "off") onStarted?.();
  }, [onStarted, view]);

  useEffect(() => {
    if (callEnding) controller.halt();
  }, [callEnding, controller]);
  const mediaLive =
    state.mediaState === "on" ||
    state.media.localVideo !== null ||
    state.media.remoteVideo !== null ||
    state.media.remoteAudio !== null;
  const mediaFailureMessage = state.mediaFailure
    ? state.mediaFailure === "conflict"
      ? "More than one other participant was found in the private chapter room. Media stopped."
      : failureCopy[state.mediaFailure]
    : null;
  const readFailureMessage = state.failure ? failureCopy[state.failure] : null;
  const failureMessage = mediaFailureMessage ?? readFailureMessage;
  const canRetryMedia = Boolean(
    state.mediaFailure && ["media", "denied", "conflict"].includes(state.mediaFailure),
  );
  const pending = state.pending;
  const helpDisabled = pending !== null || !state.online;
  const indicator = (
    <span
      className={`calls-status calls-recording-status${
        phase === "degraded" ? " calls-status--recording-warning" : ""
      }`}
      ref={indicatorElement}
      role="status"
      aria-atomic="true"
      tabIndex={-1}
      data-phase={phase}
    >
      <i aria-hidden="true" />
      {view
        ? copy.label
        : state.status === "error" || state.status === "empty"
          ? "Recording unavailable"
          : "Checking recording"}
    </span>
  );

  return (
    <section
      className="calls-lobby calls-chapter-recording"
      aria-labelledby={heading}
      aria-busy={state.status === "loading" || pending !== null || state.mediaState === "starting"}
      data-recording-call={callId}
      data-recording-phase={phase}
      data-recording-role={view?.role ?? "unknown"}
      data-recording-media={state.mediaState}
      data-recording-streams={view?.activeStreams ?? 0}
      data-recording-pending={pending ?? "none"}
      data-recording-can-publish={view?.canPublish ?? false}
      data-recording-connection={state.media.connection}
    >
      <div className="calls-lobby-heading">
        <div>
          <p className="dashboardEyebrow">Private chapter recording</p>
          <h4 id={heading} ref={recordingTitle} tabIndex={-1}>
            Story recording
          </h4>
        </div>
        {showDock ? null : indicator}
      </div>
      {showDock && view ? (
        <div
          className="calls-recording-dock"
          ref={dock}
          role="group"
          aria-label="Recording controls"
        >
          <div className="calls-recording-dock-inner">
            {indicator}
            {canStop ? (
              <button
                type="button"
                className="calls-recording-stop"
                aria-disabled={pending !== null}
                onFocus={(event) => {
                  focusedAction.current = event.currentTarget;
                }}
                onClick={() => {
                  if (pending === null) void controller.stop();
                }}
              >
                {pending === "stop" ? "Stopping recording…" : "Stop recording"}
              </button>
            ) : null}
            {canAskForHelp ? (
              <button
                type="button"
                className="calls-secondary"
                aria-disabled={helpDisabled}
                onFocus={(event) => {
                  focusedAction.current = event.currentTarget;
                }}
                onClick={() => {
                  if (!helpDisabled) void controller.help();
                }}
              >
                {pending === "help"
                  ? "Sending help request…"
                  : child
                    ? "Ask for help (stops recording)"
                    : "Get help (stops recording)"}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <p className="calls-hint">
        The same private chapter room is used before and during recording. Camera and microphone
        start only after the server allows this exact connected device to record.
      </p>

      {state.accountChanged ? (
        <div>
          <p role="alert">{failureCopy.account_changed}</p>
          <button type="button" onClick={() => window.location.reload()}>
            Reload calls
          </button>
        </div>
      ) : !state.online ? (
        <p role="alert">
          You’re offline. Recording media is stopped and controls resume only after a fresh server
          check.
        </p>
      ) : state.status === "idle" || state.status === "loading" ? (
        <p role="status">Checking the chapter’s recording status…</p>
      ) : state.status === "empty" ? (
        <div>
          <p role="status">
            Recording isn’t available for this device and chapter right now. Camera and microphone
            stay stopped.
          </p>
          <button type="button" onClick={() => void controller.refresh()}>
            Check recording again
          </button>
        </div>
      ) : state.status === "error" && !view ? (
        <div>
          <p role="alert">{failureMessage ?? failureCopy.unavailable}</p>
          <button type="button" onClick={() => void controller.refresh()}>
            Check recording again
          </button>
        </div>
      ) : view ? (
        <>
          <p className="calls-recording-truth" role="status" aria-live="polite" aria-atomic="true">
            {child ? copy.child : copy.adult}{" "}
            {activePhases.has(view.phase) ? streamSummary(view, child) : null}
          </p>

          {phase === "degraded" ? (
            <p role="alert">
              Recording is not fully healthy right now. Don’t count on this replay until StoryTime
              shows “Recording on” again.
            </p>
          ) : null}
          {phase === "stopped" ? (
            <p role="status">This chapter is no longer being recorded.</p>
          ) : null}

          {state.commandFailure ? (
            <div className="calls-lobby-feedback">
              <p role="alert">
                {state.commandFailure === "conflict"
                  ? "Another recording action changed this chapter. Check the current status and try again."
                  : (failureCopy[state.commandFailure] ?? failureCopy.unavailable)}
              </p>
              <button
                type="button"
                className="calls-link-button"
                onClick={() => controller.clearFeedback()}
              >
                Dismiss
              </button>
            </div>
          ) : null}
          {failureMessage ? (
            state.failure === "authority" || state.mediaFailure === "authority" ? (
              <p role="alert">{failureMessage}</p>
            ) : (
              <div className="calls-lobby-feedback">
                <p role="alert">{failureMessage}</p>
                {canRetryMedia ? (
                  <button
                    type="button"
                    className="calls-link-button"
                    onClick={() => controller.retryMedia()}
                  >
                    Retry camera and microphone
                  </button>
                ) : null}
              </div>
            )
          ) : null}

          {state.mediaState === "waiting" && activePhases.has(view.phase) ? (
            <p role="status">
              Waiting for StoryTime to allow camera and microphone for this recording. Nothing is
              captured yet.
            </p>
          ) : null}
          {state.mediaState === "starting" ? (
            <p role="status">Turning on camera and microphone in the private chapter room…</p>
          ) : null}
          {state.mediaState === "off" && activePhases.has(view.phase) && !failureMessage ? (
            <p role="status">Camera and microphone are stopped on this device.</p>
          ) : null}

          {mediaLive ? (
            <div className="calls-lobby-media">
              <div className="calls-tiles">
                <RecordingVideoTile track={state.media.localVideo} label="You" muted />
                <RecordingVideoTile track={state.media.remoteVideo} label="Other side" muted />
                <RecordingAudioTrack track={state.media.remoteAudio} />
              </div>
              <p className="calls-hint">
                {state.media.remoteParticipants === 1
                  ? "Connected to the one other person in this private chapter room."
                  : "Waiting for the other person’s camera and microphone."}
              </p>
            </div>
          ) : null}

          <p className="calls-hint" data-recording-server-phase={view.phase}>
            Server: <strong>{copy.label}</strong> · {view.activeStreams} of 4 streams ·{" "}
            {view.role === "child" ? "child side" : "remote adult"} · call version {view.version} ·
            boundary {view.boundaryVersion}
          </p>

          {ending ? (
            <p role="status">
              The call is ending. Recording is stopping and this device’s camera and microphone are
              off.
            </p>
          ) : (
            <>
              <div className="calls-recording-actions">
                {view.role === "remote" && view.canStart ? (
                  <>
                    <p>
                      Both grown-ups accepted the current recording notice. Start only when you’re
                      ready for this chapter to be recorded.
                    </p>
                    <button
                      type="button"
                      disabled={pending !== null || !state.online}
                      onClick={() => void controller.start()}
                    >
                      {pending === "start" ? "Starting recording…" : "Start chapter recording"}
                    </button>
                  </>
                ) : view.role === "remote" && view.phase === "off" ? (
                  <p className="calls-hint">
                    The start control appears when both grown-ups are in the room and have accepted
                    the current recording notice.
                  </p>
                ) : view.role === "child" && view.phase === "off" ? (
                  <p className="calls-hint">Waiting for your grown-up to start recording.</p>
                ) : null}
              </div>
              {activePhases.has(view.phase) ? (
                <p className="calls-hint">
                  Asking for help stops the recording and ends the call so a grown-up can respond.
                </p>
              ) : null}
            </>
          )}

          {state.lastSuccess === "help" ? (
            <p role="status" aria-live="polite">
              Help was requested. StoryTime is stopping the recording and ending the call.
            </p>
          ) : null}
          {state.lastSuccess === "stop" ? (
            <p role="status" aria-live="polite">
              Recording stopped. Camera and microphone are stopped on this device.
            </p>
          ) : null}
          {state.lastSuccess === "start" ? (
            <p role="status" aria-live="polite">
              Recording was accepted by the server. Follow the status above for the current phase.
            </p>
          ) : null}

          <button
            type="button"
            className="calls-secondary calls-lobby-refresh"
            onClick={() => void controller.refresh()}
          >
            Check recording status again
          </button>
        </>
      ) : (
        <p role="status">Checking the chapter’s recording status…</p>
      )}
    </section>
  );
}
