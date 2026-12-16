"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { loadChapterWaitingRoom } from "./actions";
import { ChapterBoundaryPanel } from "./chapter-boundary-panel";
import {
  ChapterController,
  chapterReconnectPending,
  requestChapterToken,
  requiresChapterRejoin,
} from "./chapter";
import type { ChapterView } from "./chapter";
import { ChapterSetupPanel } from "./chapter-setup-panel";
import { chapterSetupStreamsReady, chapterSetupVisible } from "./chapter-setup";
import { createLiveKitChapterConnector } from "./livekit";
import { unwrap } from "./model";
import type { CallFailure, CallStatus } from "./model";
import { ChapterRecordingPanel } from "./recording-panel";
import type { ChapterRecordingView } from "./recording";

const chapterSurfaceStatuses = new Set<CallStatus>([
  "HANDOFF_CONFIRMED",
  "ACTIVE",
  "RECONNECTING",
  "ENDING",
]);

function accessDenied(reason: CallFailure) {
  return ["account_changed", "authority", "closed", "denied", "session"].includes(reason);
}

function ChapterPresence({ view }: { view: ChapterView }) {
  return (
    <ul className="calls-presence" aria-label="Server-confirmed chapter presence">
      <li data-present={view.remotePresent}>
        Remote adult: {view.remotePresent ? "in the room" : "not in the room"}
      </li>
      <li data-present={view.childPresent}>
        Child side: {view.childPresent ? "in the room" : "not in the room"}
      </li>
    </ul>
  );
}

export function ChapterPanel({
  callId,
  sessionId,
  lobbyClosed,
  cancelling,
  callStatus,
}: {
  callId: string;
  sessionId: string;
  lobbyClosed: boolean;
  cancelling: boolean;
  callStatus: CallStatus;
}) {
  const heading = useId();
  const [availability, setAvailability] = useState<"online" | "offline" | "hidden">("hidden");
  const [controller] = useState(
    () =>
      new ChapterController(
        callId,
        async (id) => unwrap(await loadChapterWaitingRoom(sessionId, id)),
        requestChapterToken,
        createLiveKitChapterConnector(),
      ),
  );
  const { access, connection, failure, participantSid, signedLoss } = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  const enabled = lobbyClosed && !cancelling && availability === "online";
  const view = access.kind === "available" ? access.view : null;
  const room = controller.getRoom();
  const connected =
    enabled && connection === "connected" && participantSid !== null && room !== null;
  const rejoin = requiresChapterRejoin(callStatus);
  const awaitingRejoin = chapterReconnectPending(callStatus, signedLoss);
  const lost = rejoin || awaitingRejoin;
  const waitingForChapter = callStatus === "HANDOFF_CONFIRMED";
  const recordingOnly = chapterSurfaceStatuses.has(callStatus) && !waitingForChapter;
  const [recordingStarted, setRecordingStarted] = useState(false);
  const [recordingView, setRecordingView] = useState<ChapterRecordingView | null>(null);
  const onRecordingStarted = useCallback(() => setRecordingStarted(true), []);
  const onRecordingView = useCallback(
    (next: ChapterRecordingView | null) => setRecordingView(next),
    [],
  );

  useLayoutEffect(() => {
    controller.setEnabled(enabled);
    return () => controller.setEnabled(false);
  }, [controller, enabled]);

  useEffect(() => {
    const hide = () => {
      controller.setEnabled(false);
      setAvailability("hidden");
    };
    const sync = () => {
      const next = !navigator.onLine
        ? "offline"
        : document.visibilityState !== "visible"
          ? "hidden"
          : "online";
      if (next !== "online") controller.setEnabled(false);
      setAvailability(next);
    };
    sync();
    window.addEventListener("offline", sync);
    window.addEventListener("online", sync);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("offline", sync);
      window.removeEventListener("online", sync);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [controller]);

  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => void controller.refresh(), 3_000);
    return () => window.clearInterval(timer);
  }, [controller, enabled]);

  useEffect(() => {
    // A new participant SID is a new connection generation: no setup, recording or media state
    // from the lost connection may survive into it.
    setRecordingView(null);
    setRecordingStarted(false);
  }, [participantSid]);

  useEffect(() => {
    if (!connected) setRecordingView(null);
  }, [connected]);

  const ready = enabled && view?.stage === "ready";
  const setupReady = chapterSetupVisible({
    callStatus,
    connected,
    recording: recordingView,
    role: view?.role,
  });
  const streamsPending = Boolean(
    connected &&
    view &&
    callStatus === "ACTIVE" &&
    recordingView &&
    recordingView.role === view.role &&
    recordingView.phase !== "off" &&
    recordingView.phase !== "stopped" &&
    !chapterSetupStreamsReady(recordingView),
  );
  const peerPresent = view?.role === "child" ? view.remotePresent : view?.childPresent;
  const showRetry =
    enabled &&
    !lost &&
    (access.kind === "empty" ||
      access.kind === "denied" ||
      access.kind === "error" ||
      view?.stage === "failed");

  return (
    <section className="calls-lobby calls-chapter" aria-labelledby={heading}>
      <div className="calls-chapter-art" aria-hidden="true" />
      <div className="calls-lobby-heading">
        <h4 id={heading}>Chapter room</h4>
        <span className="calls-status">
          {connected ? "Private room connected" : "Chapter room not connected"}
        </span>
      </div>
      <p className="calls-hint">
        Camera and microphone stay off until the server accepts a chapter recording start on this
        exact connection.
      </p>
      {cancelling ? (
        <p role="status">Cancelling the call…</p>
      ) : !lobbyClosed ? (
        <p role="status">Handoff confirmed. Closing the adult lobby…</p>
      ) : availability === "offline" ? (
        <p role="alert">You’re offline. Return online to rejoin.</p>
      ) : connected && participantSid && room ? (
        <>
          {view ? <ChapterPresence view={view} /> : null}
          <p role="status">
            {recordingOnly
              ? "This browser is still connected to the same private chapter room used for recording."
              : peerPresent
                ? "This browser is connected and the other side has arrived."
                : "This browser is connected. Waiting for the other side."}
          </p>
          {failure ? (
            <p role="alert">
              {accessDenied(failure)
                ? "This device was denied entry to the chapter room."
                : failure === "stale"
                  ? "Chapter access changed. Rejoin before recording."
                  : "This browser couldn’t confirm the chapter room. Try again."}
            </p>
          ) : null}
          {callStatus === "ENDING" ? (
            <p role="status">
              The call is ending. Story choices are closed and recording is stopping.
            </p>
          ) : null}
          {waitingForChapter && !recordingStarted && ready && view ? (
            <ChapterBoundaryPanel
              key={`${participantSid}:${view.version}:${view.authorityRevision}`}
              chapter={view}
              participantSid={participantSid}
              sessionId={sessionId}
              room={controller}
            />
          ) : null}
          <ChapterRecordingPanel
            key={`recording:${participantSid}`}
            callId={callId}
            participantSid={participantSid}
            sessionId={sessionId}
            room={room}
            onStarted={onRecordingStarted}
            onViewChange={onRecordingView}
            callEnding={callStatus === "ENDING"}
            isConnectionCurrent={() => {
              const current = controller.getState();
              return (
                current.connection === "connected" &&
                current.participantSid === participantSid &&
                controller.getRoom() === room
              );
            }}
          />
          {setupReady && view ? (
            <ChapterSetupPanel
              key={`setup:${participantSid}:${view.authorityRevision}:${view.role}`}
              callId={callId}
              sessionId={sessionId}
              participantSid={participantSid}
              chapter={view}
              callStatus={callStatus}
              room={controller}
            />
          ) : streamsPending ? (
            <p className="calls-hint" role="status">
              Story choices appear when recording is on with all four streams confirmed.
            </p>
          ) : null}
          {waitingForChapter ? (
            <button type="button" className="calls-secondary" onClick={() => controller.leave()}>
              Leave chapter room on this device
            </button>
          ) : null}
        </>
      ) : !connected && enabled && lost ? (
        <div className="calls-chapter-recovery">
          <p role="status" aria-live="polite">
            {awaitingRejoin
              ? "This browser lost the chapter room connection. StoryTime is confirming the fixed reconnect window before a rejoin can be requested."
              : access.kind === "loading"
                ? "Checking the same chapter room before rejoining…"
                : access.kind === "available" && access.view.stage === "ready"
                  ? "The same chapter room is ready. Rejoining asks StoryTime for fresh access before this browser connects."
                  : access.kind === "available"
                    ? "StoryTime is preparing the same chapter room."
                    : access.kind === "empty"
                      ? "This browser can’t find the chapter room yet. Try the rejoin check again."
                      : access.kind === "denied"
                        ? "This browser no longer has access to the chapter room."
                        : "StoryTime couldn’t check the same chapter room. Try again."}
          </p>
          <p className="calls-hint">
            The lost connection’s participant, camera, microphone and story choices were cleared.
            Only a fresh server-authorized connection can restore them.
          </p>
          {failure ? (
            <p role="alert">
              {accessDenied(failure)
                ? "This device was denied entry to the chapter room."
                : failure === "stale"
                  ? "Chapter access changed. Rejoin to request current access."
                  : "This browser couldn’t confirm the chapter room. Try again."}
            </p>
          ) : null}
          {connection === "joining" ? (
            <button type="button" className="calls-secondary" onClick={() => controller.leave()}>
              Cancel rejoining chapter room
            </button>
          ) : rejoin ? (
            <button type="button" onClick={() => void controller.rejoin()}>
              Rejoin chapter room
            </button>
          ) : (
            <button type="button" onClick={() => void controller.refresh()}>
              Check chapter access again
            </button>
          )}
        </div>
      ) : access.kind === "loading" ? (
        <p role="status">Checking chapter access…</p>
      ) : access.kind === "empty" ? (
        <p role="status">There’s no chapter room available for this call on this device.</p>
      ) : access.kind === "denied" ? (
        <p role="alert">This device no longer has access to the chapter room.</p>
      ) : access.kind === "error" ? (
        <p role="alert">
          {accessDenied(access.reason)
            ? "This device no longer has access to the chapter room."
            : "StoryTime couldn’t check access to the chapter room."}
        </p>
      ) : null}
      {!connected && !lost && enabled && view?.stage === "preparing" ? (
        <p role="status">StoryTime is preparing the chapter waiting room.</p>
      ) : null}
      {!connected && !lost && enabled && view?.stage === "failed" ? (
        <p role="alert">StoryTime couldn’t prepare the waiting room. Check again for an update.</p>
      ) : null}
      {!connected && showRetry ? (
        <button type="button" onClick={() => void controller.refresh()}>
          Check chapter access again
        </button>
      ) : null}
      {!connected && !lost && ready && view ? (
        <>
          <p role="status">
            {connection === "joining"
              ? "Joining the chapter room…"
              : connection === "disconnected"
                ? "This browser is disconnected from the chapter room."
                : view.role === "child"
                  ? "Nearby adult, join when you’re ready for the child to enter."
                  : "The chapter room is ready to join."}
          </p>
          {failure ? (
            <p role="alert">
              {accessDenied(failure)
                ? "This device was denied entry to the chapter room."
                : failure === "stale"
                  ? "Chapter access changed. Try joining again."
                  : "This browser couldn’t connect to the chapter room. Try again."}
            </p>
          ) : null}
          {connection === "joining" ? (
            <button type="button" className="calls-secondary" onClick={() => controller.leave()}>
              Cancel joining chapter room
            </button>
          ) : (
            <button type="button" onClick={() => void controller.join()}>
              {connection === "disconnected" ? "Join chapter room again" : "Join chapter room"}
            </button>
          )}
        </>
      ) : null}
    </section>
  );
}
