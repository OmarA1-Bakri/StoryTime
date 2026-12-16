"use client";

import { useEffect, useId, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { changeChapterTurn, loadChapterTurns } from "./actions";
import type { ChapterController } from "./chapter";
import { ChapterIllustration } from "./chapter-illustration";
import { chapterSetupCategoryLabel } from "./chapter-setup";
import type { ChapterSetupView } from "./chapter-setup";
import { ChapterTurnsController, chapterTurnActions, turnSecondsRemaining } from "./chapter-turns";
import type { ChapterTurnAction, ChapterTurnsState, ChapterTurnsView } from "./chapter-turns";
import { unwrap } from "./model";
import "./chapter-turns.css";

const actionLabel = {
  start: "Start speaking",
  pass: "Pass turn",
  submit: "Submit turn",
  cancel: "Cancel turn",
  continue: "Continue story",
  pause: "Pause and save",
  ending: "Create an ending",
  end: "End now",
};
const pendingLabel = {
  start: "Opening your speaking time…",
  pass: "Passing the turn…",
  submit: "Submitting your turn…",
  cancel: "Cancelling your turn…",
  continue: "Checking if the story can continue…",
  pause: "Requesting a pause…",
  ending: "Requesting an ending…",
  end: "Requesting to end the chapter…",
};

function speakingStatus(view: ChapterTurnsView, expired: boolean, sampleOnly: boolean) {
  const mine = view.role === view.holder;
  const peer = view.role === "remote" ? "The child" : "Your grown-up";
  if (expired) {
    return view.phase === "checkpoint" || view.expiresAt === view.hardEndAt
      ? "Time is up. Waiting for StoryTime to close the story turns."
      : view.checkpointAt !== null && view.expiresAt === view.checkpointAt
        ? "Time is up. Waiting for a story break."
        : "Time is up. Waiting for the next turn.";
  }
  switch (view.phase) {
    case "open":
      return mine ? "Your turn to tell the story" : `${peer} has the turn`;
    case "capturing":
      return mine ? "You’re telling the story" : `${peer} is telling the story`;
    case "processing":
      return sampleOnly
        ? "Opening the next sample illustration…"
        : "Opening the next illustration…";
    case "checkpoint":
      return view.role === "remote"
        ? "Story break. Choose what happens next."
        : "Story break. Waiting for your grown-up.";
    case "locked":
      return "Story turns are closed.";
  }
}

export function ChapterTurnStage({
  state,
  now,
  focusOnLock = false,
  act,
  retry,
  refresh,
  illustrationAuthority,
}: {
  state: ChapterTurnsState;
  now: number;
  focusOnLock?: boolean;
  act: (command: ChapterTurnAction) => void;
  retry: () => void;
  refresh: () => void;
  illustrationAuthority?: { sessionId: string; participantSid: string; current: boolean };
}) {
  const heading = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const actionFocus = useRef<HTMLButtonElement>(null);
  const { view, pending, deadline } = state;
  const scene = view?.scene ?? null;
  const sampleOnly = !illustrationAuthority;
  const illustrationRequest =
    illustrationAuthority?.current &&
    state.status === "ready" &&
    view &&
    view.phase !== "locked" &&
    scene &&
    !scene.fallback
      ? {
          callId: view.callId,
          participantSid: illustrationAuthority.participantSid,
          sceneVersion: scene.version,
        }
      : null;
  const illustrationKey = illustrationRequest
    ? JSON.stringify([
        illustrationAuthority?.sessionId,
        view?.authorityRevision,
        view?.role,
        illustrationRequest.callId,
        illustrationRequest.participantSid,
        illustrationRequest.sceneVersion,
      ])
    : "catalogue";
  const remaining = turnSecondsRemaining(deadline, now);
  const actions = view ? chapterTurnActions(view, deadline, now) : [];
  const isDecision = view?.phase === "checkpoint";

  useEffect(() => {
    if (focusOnLock && document.activeElement === document.body) title.current?.focus();
  }, [focusOnLock]);

  useEffect(() => {
    const button = actionFocus.current;
    if (button && !button.isConnected) {
      if (document.activeElement === document.body) (status.current ?? title.current)?.focus();
      actionFocus.current = null;
    }
  }, [state, remaining]);

  return (
    <section className="calls-turns" aria-labelledby={heading}>
      <div className="calls-turns-header">
        <h4 ref={title} tabIndex={-1} id={heading}>
          Tell your story
        </h4>
        <p>{sampleOnly ? "Sandbox · sample illustrations and captions" : "Sandbox"}</p>
      </div>
      {sampleOnly ? (
        <p className="calls-turns-disclosure">
          The pictures and captions are prewritten samples. Your submitted speech isn’t used to make
          them.
        </p>
      ) : null}
      {state.status === "loading" ? <p role="status">Checking whose turn it is…</p> : null}
      {state.status === "empty" ? (
        <p role="status">Story turns aren’t available on this connection yet.</p>
      ) : null}
      {state.status === "denied" ? (
        <p role="alert">Story turn access is unavailable on this connection.</p>
      ) : null}
      {state.status === "error" ? (
        <p role="alert">
          {state.retry
            ? "StoryTime couldn’t confirm your action. You can retry it safely."
            : "StoryTime couldn’t check the story turns. Try checking again."}
        </p>
      ) : null}
      {view ? (
        <>
          <ChapterIllustration
            bindingKey={illustrationKey}
            request={illustrationRequest}
            scene={scene}
          />
          <div className="calls-turn-deck" data-phase={view.phase}>
            <p role="status" ref={status} tabIndex={-1} className="calls-turn-status">
              {speakingStatus(view, remaining === 0, sampleOnly)}
            </p>
            {view.phase === "processing" ? (
              <progress
                aria-label={sampleOnly ? "Loading sample illustration" : "Loading illustration"}
              />
            ) : null}
            {view.phase === "capturing" && remaining !== null ? (
              <div className="calls-turn-timer">
                <span role="timer" aria-live="off">
                  {remaining} seconds left
                </span>
                <progress
                  max={60}
                  value={Math.min(remaining, 60)}
                  aria-label="Speaking time remaining"
                />
              </div>
            ) : null}
            {actions.length > 0 ? (
              <div
                className="calls-turn-actions"
                role={isDecision ? "group" : undefined}
                aria-label={isDecision ? "Private adult story choices" : undefined}
              >
                {actions.map((action) => (
                  <button
                    key={action}
                    type="button"
                    className={
                      action === "start" || action === "submit" || action === "continue"
                        ? undefined
                        : "calls-secondary"
                    }
                    aria-disabled={pending !== null || state.retry !== null}
                    onFocus={(event) => {
                      actionFocus.current = event.currentTarget;
                    }}
                    onClick={() => {
                      if (pending || state.retry) return;
                      act(action);
                    }}
                  >
                    {actionLabel[action]}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </>
      ) : null}
      {pending ? <p role="status">{pendingLabel[pending]}</p> : null}
      {state.retry ? (
        <button
          type="button"
          className="calls-secondary"
          aria-disabled={pending !== null}
          onFocus={(event) => {
            actionFocus.current = event.currentTarget;
          }}
          onClick={() => {
            if (pending) return;
            retry();
          }}
        >
          Retry {actionLabel[state.retry].toLowerCase()}
        </button>
      ) : state.status === "empty" || state.status === "error" ? (
        <button
          type="button"
          className="calls-secondary"
          onFocus={(event) => {
            actionFocus.current = event.currentTarget;
          }}
          onClick={refresh}
        >
          Check story turns again
        </button>
      ) : null}
    </section>
  );
}

export function ChapterTurnsPanel({
  locked,
  sessionId,
  participantSid,
  room,
  focusOnLock,
}: {
  locked: ChapterSetupView;
  sessionId: string;
  participantSid: string;
  room: ChapterController;
  focusOnLock: boolean;
}) {
  const [controller] = useState(
    () =>
      new ChapterTurnsController(
        { callId: locked.callId, participantSid },
        locked,
        {
          read: async (input) => unwrap(await loadChapterTurns(sessionId, input)),
          command: async (input) => unwrap(await changeChapterTurn(sessionId, input)),
        },
        () => {
          const current = room.getState();
          return (
            current.connection === "connected" &&
            current.participantSid === participantSid &&
            current.access.kind === "available" &&
            current.access.view.authorityRevision === locked.authorityRevision &&
            current.access.view.role === locked.role &&
            room.getRoom() !== null &&
            document.visibilityState === "visible" &&
            navigator.onLine
          );
        },
      ),
  );
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  const illustrationAuthorityCurrent = useSyncExternalStore(
    room.subscribe,
    () => {
      const current = room.getState();
      return (
        current.connection === "connected" &&
        current.media.connection === "connected" &&
        current.participantSid === participantSid &&
        current.access.kind === "available" &&
        current.access.view.stage === "ready" &&
        current.access.view.callId === locked.callId &&
        current.access.view.authorityRevision === locked.authorityRevision &&
        current.access.view.role === locked.role &&
        room.getRoom() !== null
      );
    },
    () => false,
  );
  const [, tick] = useReducer((count: number) => count + 1, 0);
  const deadline = state.deadline;
  const capturing = state.view?.phase === "capturing";

  useEffect(() => {
    const sync = () =>
      void controller.setEnabled(document.visibilityState === "visible" && navigator.onLine);
    const pause = () => void controller.setEnabled(false);
    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pagehide", pause);
    window.addEventListener("pageshow", sync);
    window.addEventListener("offline", pause);
    window.addEventListener("online", sync);
    const timer = window.setInterval(() => void controller.refresh(), 1_500);
    return () => {
      pause();
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("pageshow", sync);
      window.removeEventListener("offline", pause);
      window.removeEventListener("online", sync);
      window.clearInterval(timer);
    };
  }, [controller]);

  useEffect(() => {
    if (deadline === null) return;
    if (!capturing) {
      const timer = window.setTimeout(tick, Math.max(0, Math.ceil(deadline - performance.now())));
      return () => window.clearTimeout(timer);
    }
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [capturing, deadline]);

  return (
    <div>
      <ChapterTurnStage
        state={state}
        now={performance.now()}
        focusOnLock={focusOnLock}
        act={(command) => void controller.act(command)}
        retry={() => void controller.retry()}
        refresh={() => void controller.refresh()}
        illustrationAuthority={{ sessionId, participantSid, current: illustrationAuthorityCurrent }}
      />
      {state.view ? (
        <details className="calls-turn-choices">
          <summary>Locked story choices</summary>
          <dl>
            {locked.choices.map((choice) => (
              <div key={choice.category}>
                <dt>{chapterSetupCategoryLabel[choice.category]}</dt>
                <dd>{choice.label}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
    </div>
  );
}
