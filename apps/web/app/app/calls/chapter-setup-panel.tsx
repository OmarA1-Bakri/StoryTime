"use client";

import { useAuth } from "@clerk/nextjs";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { changeChapterSetup, loadChapterSetup } from "./actions";
import {
  chapterSetupCanLock,
  chapterSetupCategoryLabel,
  chapterSetupCategories,
  chapterSetupChoice,
  chapterSetupProgress,
  chapterSetupRoleCopy,
  chapterSetupTurnCopy,
  ChapterSetupController,
} from "./chapter-setup";
import type { ChapterSetupState } from "./chapter-setup";
import type { ChapterController, ChapterView } from "./chapter";
import { ChapterTurnsPanel } from "./chapter-turns-panel";
import { unwrap } from "./model";
import type { CallFailure, CallStatus } from "./model";

const failureCopy: Partial<Record<CallFailure, string>> = {
  account_changed: "Your adult account changed. Reload calls before choosing a story.",
  denied: "This device can no longer change the story choices.",
  session: "Your adult session is no longer valid. Reload calls and sign in again.",
  unavailable: "The story choices are unavailable right now. Try again in a moment.",
  offline: "This browser is offline. Story choices pause until it reconnects.",
  invalid: "That choice isn’t part of the current story setup.",
  stale: "The story choices changed. The latest server state is shown.",
  expired: "This story setup has expired.",
  authority: "Story authority changed, so these choices are closed.",
  conflict: "Another choice changed the story at the same time. Check the current state.",
  transition: "That story setup action isn’t available now.",
  not_ready: "The story choices aren’t ready yet.",
  closed: "This story setup is closed.",
  media: "The story choices need all four recording streams confirmed.",
  recent_auth: "StoryTime needs a recent adult verification before this story action.",
  rate_limited: "Too many verification attempts. Wait a minute and try again.",
};

function setupMessage(state: ChapterSetupState) {
  if (state.commandFailure) return failureCopy[state.commandFailure] ?? failureCopy.unavailable;
  if (state.failure) return failureCopy[state.failure] ?? failureCopy.unavailable;
  return null;
}

function OptionList({
  category,
  options,
  pending,
  selection,
  onSelect,
  onChoose,
}: {
  category: string;
  options: { id: string; label: string }[];
  pending: ChapterSetupState["pending"];
  selection: string | null;
  onSelect: (optionId: string) => void;
  onChoose: (optionId: string) => void;
}) {
  return (
    <fieldset className="calls-setup-options">
      <legend className="calls-sr-only">Choose a {category.toLowerCase()}</legend>
      {options.map((option) => (
        <label
          key={option.id}
          className="calls-setup-option"
          data-selected={selection === option.id}
        >
          <input
            type="radio"
            name={`chapter-setup-${category}`}
            value={option.id}
            checked={selection === option.id}
            disabled={pending !== null}
            onChange={() => onSelect(option.id)}
          />
          <span>{option.label}</span>
        </label>
      ))}
      <button
        type="button"
        disabled={selection === null || pending !== null}
        onClick={() => {
          if (selection !== null) onChoose(selection);
        }}
      >
        {pending === "choose" ? "Saving choice…" : `Choose ${category.toLowerCase()}`}
      </button>
    </fieldset>
  );
}

type ChapterSetupPanelProps = {
  callId: string;
  sessionId: string;
  participantSid: string;
  chapter: ChapterView;
  callStatus: CallStatus;
  room: ChapterController;
};

export function ChapterSetupPanel(props: ChapterSetupPanelProps) {
  const { callId, sessionId, participantSid, chapter } = props;
  const binding = JSON.stringify([
    callId,
    sessionId,
    participantSid,
    chapter.role,
    chapter.authorityRevision,
  ]);
  return <BoundChapterSetupPanel key={binding} {...props} />;
}

/**
 * Illustrated, keyboard-operable five-choice setup over the exact private chapter room.
 *
 * The parent mounts this surface only while the call is ACTIVE, the participant's room connection
 * is current and the server reports four active streams. It never renders local options, never
 * captures free text and never calls an AI or provider from the browser.
 */
function BoundChapterSetupPanel({
  callId,
  sessionId,
  participantSid,
  chapter,
  callStatus,
  room,
}: ChapterSetupPanelProps) {
  const heading = useId();
  const recapHeading = useId();
  const { sessionId: currentSession } = useAuth();
  const [controller] = useState(
    () =>
      new ChapterSetupController({
        callId,
        participantSid,
        transport: {
          read: async (input) => unwrap(await loadChapterSetup(sessionId, input)),
          command: async (input) => unwrap(await changeChapterSetup(sessionId, input)),
        },
        role: chapter.role,
        authorityRevision: chapter.authorityRevision,
        isConnectionCurrent: () => {
          const current = room.getState();
          return (
            current.connection === "connected" &&
            current.participantSid === participantSid &&
            room.getRoom() !== null
          );
        },
      }),
  );
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  const [selection, setSelection] = useState<string | null>(null);
  const mounted = useRef(false);
  const view = state.view;
  const locked = view?.phase === "locked";
  const ending = callStatus === "ENDING";
  const enabled = !ending && !state.accountChanged;

  useEffect(() => {
    mounted.current = true;
    void controller.setEnabled(enabled);
    return () => {
      mounted.current = false;
      void controller.setEnabled(false);
      // StrictMode replays setup/cleanup synchronously; dispose only after a real unmount.
      queueMicrotask(() => {
        if (!mounted.current) controller.dispose();
      });
    };
  }, [controller, enabled]);

  useEffect(() => {
    const sync = () => controller.setForeground(document.visibilityState === "visible");
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, [controller]);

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
    if (!currentSession || currentSession === sessionId) return;
    controller.accountChanged();
  }, [controller, currentSession, sessionId]);

  useEffect(() => {
    if (!state.foreground || !state.online || state.accountChanged || ending || locked) return;
    const timer = window.setInterval(() => void controller.refresh(), 3_000);
    return () => window.clearInterval(timer);
  }, [controller, ending, locked, state.accountChanged, state.foreground, state.online]);

  const selectionKey = view
    ? `${view.version}:${view.chapterVersion}:${view.phase}:${view.category ?? ""}`
    : "none";
  useEffect(() => {
    setSelection(null);
  }, [selectionKey]);

  if (view?.phase === "locked") {
    if (currentSession !== sessionId || !enabled || !state.online || !state.foreground) return null;
    return (
      <ChapterTurnsPanel
        locked={view}
        sessionId={sessionId}
        participantSid={participantSid}
        room={room}
        focusOnLock={state.lastSuccess === "lock"}
      />
    );
  }

  const message = setupMessage(state);
  const progress = view ? chapterSetupProgress(view) : null;
  const turn = view ? chapterSetupTurnCopy(view) : null;
  const continuation =
    callStatus === "ACTIVE" && state.foreground && !state.failure && currentSession === sessionId
      ? view?.continuation
      : undefined;
  const canChoose = Boolean(
    view && view.role === view.actor && view.phase === "choosing" && !ending,
  );

  return (
    <section
      className="calls-lobby calls-chapter-setup"
      aria-labelledby={heading}
      aria-busy={state.status === "loading" || state.pending !== null}
      data-setup-call={callId}
      data-setup-phase={view?.phase ?? "none"}
      data-setup-role={view?.role ?? "unknown"}
      data-setup-actor={view?.actor ?? "none"}
      data-setup-category={view?.category ?? "none"}
      data-setup-chapter-version={view?.chapterVersion}
      data-setup-baton={view?.batonVersion ?? 0}
      data-setup-pending={state.pending ?? "none"}
    >
      <div className="calls-setup-art" aria-hidden="true" />
      <div className="calls-lobby-heading">
        <div>
          <p className="dashboardEyebrow">Story setup</p>
          <h4 id={heading}>Choose your chapter</h4>
        </div>
        {progress ? (
          <span className="calls-setup-progress" aria-hidden="true">
            {progress.chosen} of {progress.total}
          </span>
        ) : null}
      </div>
      <p className="calls-lobby-boundary">
        Both grown-ups see the same five approved choices. The child side chooses first; after all
        five, the remote grown-up confirms the lock and holds the first story turn. These choices
        are not story dialogue and never use free text or AI.
      </p>

      {ending ? (
        <p role="status">The call is ending, so the story choices are closed.</p>
      ) : state.accountChanged ? (
        <div>
          <p role="alert">{failureCopy.account_changed}</p>
          <button type="button" onClick={() => window.location.reload()}>
            Reload calls
          </button>
        </div>
      ) : !state.online ? (
        <p role="alert">{failureCopy.offline}</p>
      ) : (
        <>
          {state.status === "loading" ? <p role="status">Checking the story choices…</p> : null}

          {state.status === "empty" && !view ? (
            <div>
              <p role="status">
                Story choices aren’t available for this device right now. They appear only while
                this browser is connected to the room with all four recordings confirmed.
              </p>
              <button type="button" onClick={() => void controller.refresh()}>
                Check story choices again
              </button>
            </div>
          ) : null}

          {state.status === "error" && !view ? (
            <div>
              <p role="alert">{message ?? failureCopy.unavailable}</p>
              <button type="button" onClick={() => void controller.refresh()}>
                Check story choices again
              </button>
            </div>
          ) : null}

          {view && turn ? (
            <>
              {continuation ? (
                <section
                  className="calls-setup-turn"
                  aria-labelledby={recapHeading}
                  style={{ overflowWrap: "anywhere" }}
                >
                  <h5 id={recapHeading} className="calls-setup-turn-title">
                    Chapter {continuation.chapterNumber}
                  </h5>
                  <p>
                    <strong>Previously in {continuation.title}</strong>
                  </p>
                  <p>{continuation.summary}</p>
                </section>
              ) : null}
              <div
                className="calls-setup-turn"
                role="status"
                aria-live="polite"
                aria-atomic="true"
                data-turn={
                  view.phase === "confirming"
                    ? "confirming"
                    : view.actor === view.role
                      ? "mine"
                      : "theirs"
                }
              >
                <p className="calls-setup-turn-title">{turn.title}</p>
                <p>{turn.detail}</p>
                {progress ? (
                  <p className="calls-hint">
                    {view.phase === "confirming"
                      ? "All five choices are in."
                      : `Choice ${progress.current} of ${progress.total}.`}{" "}
                    The other grown-up sees the same board on their device.
                  </p>
                ) : null}
              </div>

              <ul className="calls-setup-grid" aria-label="Five story choices">
                {chapterSetupCategories.map((category) => {
                  const choice = chapterSetupChoice(view, category);
                  const current = view.phase === "choosing" && view.category === category;
                  return (
                    <li
                      key={category}
                      className="calls-setup-card"
                      data-category={category}
                      data-chosen={choice !== null}
                      data-current={current}
                    >
                      <h5>
                        {chapterSetupCategoryLabel[category]}
                        {choice ? (
                          <span>{chapterSetupRoleCopy(choice.role, view.role)} chose one</span>
                        ) : null}
                      </h5>
                      {choice ? (
                        <p className="calls-setup-chosen">{choice.label}</p>
                      ) : (
                        <p className="calls-setup-waiting">
                          {current
                            ? canChoose
                              ? "Your choice now"
                              : "Waiting for the other grown-up"
                            : "Waiting for a choice"}
                        </p>
                      )}
                      {current && view.options.length > 0 ? (
                        canChoose ? (
                          <OptionList
                            category={chapterSetupCategoryLabel[category]}
                            options={view.options}
                            pending={state.pending}
                            selection={selection}
                            onSelect={setSelection}
                            onChoose={(optionId) => void controller.choose(optionId)}
                          />
                        ) : (
                          <p className="calls-hint">
                            The other grown-up can see these choices and is picking one now.
                          </p>
                        )
                      ) : null}
                    </li>
                  );
                })}
              </ul>

              {state.pending !== null ? (
                <p role="status" aria-live="polite">
                  {state.pending === "choose"
                    ? "Saving this choice with both devices…"
                    : "Locking the five story choices…"}
                </p>
              ) : null}

              {message ? (
                <div className="calls-lobby-feedback">
                  <p role="alert">{message}</p>
                  {state.commandFailure ? (
                    <button
                      type="button"
                      className="calls-link-button"
                      onClick={() => controller.clearFeedback()}
                    >
                      Dismiss
                    </button>
                  ) : null}
                </div>
              ) : null}

              {view.phase === "confirming" ? (
                <div className="calls-setup-lock">
                  <h5>Ready to lock</h5>
                  {chapterSetupCanLock(view) ? (
                    <>
                      <p>
                        Locking starts the story for both devices. You will hold the first story
                        turn.
                      </p>
                      <button
                        type="button"
                        disabled={state.pending !== null}
                        onClick={() => void controller.lock()}
                      >
                        {state.pending === "lock" ? "Locking…" : "Lock story choices"}
                      </button>
                    </>
                  ) : (
                    <p role="status">
                      Waiting for the other grown-up to lock the five choices. They will hold the
                      first story turn.
                    </p>
                  )}
                </div>
              ) : null}

              {state.lastSuccess === "choose" ? (
                <p role="status" aria-live="polite">
                  Your choice was saved for both devices.
                </p>
              ) : null}
              <button
                type="button"
                className="calls-secondary calls-lobby-refresh"
                disabled={state.pending !== null}
                onClick={() => void controller.refresh()}
              >
                Check story choices again
              </button>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
