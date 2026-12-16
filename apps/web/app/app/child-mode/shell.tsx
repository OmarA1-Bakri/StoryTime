"use client";

import { useReverification } from "@clerk/nextjs";
import { isReverificationCancelledError } from "@clerk/nextjs/errors";
import type { ChildModeState } from "@storytime/validators";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import {
  loadChildChapterStatus,
  loadWebChildMode,
  returnWebSessionToAdult,
} from "../calls/actions";
import { ChapterPanel } from "../calls/chapter-panel";
import type { CallStatus } from "../calls/model";
import { requestWebChildSafetyStop } from "./safety-action";

type Lock = Extract<ChildModeState, { state: "child" }>;
type SafetyCommand = Parameters<typeof requestWebChildSafetyStop>[1];
type SafetyPhase = "idle" | "pending" | "retry" | "accepted";
const playableStatuses = new Set<CallStatus>([
  "HANDOFF_CONFIRMED",
  "ACTIVE",
  "RECONNECTING",
  "ENDING",
]);

export function ModeNotice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="calls-page child-mode">
      <div className="calls-shell child-mode-shell">
        <section className="calls-panel child-mode-card">
          <h1>{title}</h1>
          {children}
        </section>
      </div>
    </main>
  );
}

export function ChildModeShell({ sessionId, mode }: { sessionId: string; mode: Lock }) {
  const [lock, setLock] = useState(mode);
  const [status, setStatus] = useState<CallStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [help, setHelp] = useState(false);
  const [safetyPhase, setSafetyPhase] = useState<SafetyPhase>("idle");
  const [lockSuperseded, setLockSuperseded] = useState(false);
  const [returnBusy, setReturnBusy] = useState(false);
  const [message, setMessage] = useState("");
  const request = useRef(0);
  const safetyCommand = useRef<SafetyCommand | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const helpButton = useRef<HTMLButtonElement>(null);
  const returnButton = useRef<HTMLButtonElement>(null);
  const confirmation = useRef<HTMLButtonElement>(null);
  const verify = useReverification((operation: () => ReturnType<typeof returnWebSessionToAdult>) =>
    operation(),
  );

  const refresh = useCallback(async () => {
    const generation = ++request.current;
    const [current, chapter] = await Promise.all([
      loadWebChildMode(sessionId).catch(() => null),
      loadChildChapterStatus(sessionId, mode.callId).catch(() => null),
    ]);
    if (generation !== request.current) return;
    setLoading(false);
    if (current?.ok && current.value.state === "adult") {
      safetyCommand.current = null;
      window.location.replace("/app");
      return;
    }
    if (!current?.ok || current.value.state !== "child") {
      setUnavailable(true);
      setStatus(null);
      return;
    }
    if (current.value.lockId !== mode.lockId || current.value.callId !== mode.callId) {
      safetyCommand.current = null;
      setLockSuperseded(true);
      setUnavailable(true);
      setStatus(null);
      return;
    }
    if (current.value.canReturn) safetyCommand.current = null;
    setLock(current.value);
    setUnavailable(!chapter?.ok || chapter.value === null);
    setStatus(chapter?.ok ? chapter.value : null);
  }, [mode.callId, mode.lockId, sessionId]);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  useLayoutEffect(
    () => () => {
      safetyCommand.current = null;
    },
    [],
  );

  useEffect(() => {
    function invalidate() {
      request.current++;
    }
    function foreground() {
      if (document.visibilityState === "visible") void refresh();
      else invalidate();
    }
    foreground();
    const timer = window.setInterval(foreground, 3_000);
    window.addEventListener("pageshow", foreground);
    window.addEventListener("online", foreground);
    document.addEventListener("visibilitychange", foreground);
    return () => {
      invalidate();
      window.clearInterval(timer);
      window.removeEventListener("pageshow", foreground);
      window.removeEventListener("online", foreground);
      document.removeEventListener("visibilitychange", foreground);
    };
  }, [refresh]);

  useEffect(() => {
    if (dialog) confirmation.current?.focus();
  }, [dialog]);

  function cancelReturn() {
    setDialog(false);
    setMessage("");
    window.requestAnimationFrame(() => returnButton.current?.focus());
  }

  async function requestSafety(action: SafetyCommand["action"]) {
    if (action === "help") setHelp(true);
    if (lock.canReturn || lockSuperseded || safetyPhase === "pending" || safetyPhase === "accepted")
      return;

    const previous = safetyCommand.current;
    const command =
      previous?.action === action && previous.expectedRevision === lock.revision
        ? previous
        : {
            callId: lock.callId,
            lockId: lock.lockId,
            expectedRevision: lock.revision,
            requestId: crypto.randomUUID(),
            action,
          };
    safetyCommand.current = command;
    // Unmount the chapter immediately so its layout cleanup disables the local media controller.
    flushSync(() => setSafetyPhase("pending"));
    const result = await requestWebChildSafetyStop(sessionId, command).catch(() => null);
    if (safetyCommand.current !== command) return;
    setSafetyPhase(result?.ok ? "accepted" : "retry");
    void refresh();
  }

  async function returnToAdult() {
    if (!lock.canReturn || returnBusy) return;
    setReturnBusy(true);
    setMessage("");
    const input = {
      lockId: lock.lockId,
      expectedRevision: lock.revision,
      requestId: crypto.randomUUID(),
    };
    let tries = 0;
    try {
      const result = await verify(() => returnWebSessionToAdult(sessionId, input, tries++ === 0));
      if (result?.ok && result.value.state === "adult") {
        window.location.replace("/app");
        return;
      }
      setMessage(
        result?.ok === false && result.reason === "recent_auth"
          ? "StoryTime needs a new adult verification after the handoff. Try verifying again."
          : "StoryTime couldn’t confirm adult access. Try again.",
      );
      void refresh();
    } catch (error) {
      setMessage(
        isReverificationCancelledError(error)
          ? "Verification cancelled. This browser is still in story mode."
          : "StoryTime couldn’t confirm adult access. Try again.",
      );
    } finally {
      setReturnBusy(false);
    }
  }

  const playable =
    status !== null && playableStatuses.has(status) && !lock.canReturn && safetyPhase === "idle";
  const showSafety = !lock.canReturn && !lockSuperseded;
  const safetyBusy = safetyPhase === "pending" || safetyPhase === "accepted";
  return (
    <main className="calls-page child-mode" aria-labelledby="story-mode-title">
      <div className="calls-shell child-mode-shell">
        <header className="child-mode-heading">
          <h1 id="story-mode-title" ref={heading} tabIndex={-1}>
            Story room
          </h1>
        </header>
        <section className="calls-panel child-mode-card" aria-label="Story room help and safety">
          <div className="child-mode-actions">
            {showSafety ? (
              <button
                type="button"
                ref={stopButton}
                aria-disabled={safetyBusy}
                onClick={() => void requestSafety("stop")}
              >
                Stop this chapter
              </button>
            ) : null}
            <button
              type="button"
              ref={helpButton}
              className="calls-secondary"
              aria-expanded={help}
              aria-controls="story-mode-help"
              onClick={() => {
                if (showSafety && !safetyBusy) void requestSafety("help");
                else setHelp((open) => !open);
              }}
            >
              Get help
            </button>
            {lock.canReturn && !dialog ? (
              <button type="button" ref={returnButton} onClick={() => setDialog(true)}>
                Return to adult mode
              </button>
            ) : null}
          </div>
          <p id="story-mode-help" role="status" hidden={!help}>
            Ask the grown-up near you for help.
          </p>
          {showSafety ? (
            <>
              {safetyPhase === "pending" ? <p role="status">Sending your request…</p> : null}
              {safetyPhase === "accepted" ? (
                <p role="status">
                  Request received. StoryTime is checking that the chapter has closed.
                </p>
              ) : null}
              {safetyPhase === "retry" ? (
                <>
                  <p role="alert">
                    StoryTime couldn’t confirm your request.
                    {help ? null : " Ask the grown-up near you for help."}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      const action = safetyCommand.current?.action;
                      if (!action) return;
                      (action === "stop" ? stopButton : helpButton).current?.focus();
                      void requestSafety(action);
                    }}
                  >
                    Retry request
                  </button>
                </>
              ) : null}
            </>
          ) : null}
          {dialog && lock.canReturn ? (
            <section className="child-mode-return" aria-labelledby="adult-return-title">
              <h2 id="adult-return-title">Adult verification</h2>
              <p>Ask the grown-up near you to verify before opening the adult workspace.</p>
              <div className="child-mode-actions">
                <button
                  type="button"
                  ref={confirmation}
                  disabled={returnBusy}
                  onClick={() => void returnToAdult()}
                >
                  {returnBusy ? "Verifying…" : "Verify as an adult"}
                </button>
                <button
                  type="button"
                  className="calls-secondary"
                  disabled={returnBusy}
                  onClick={cancelReturn}
                >
                  Stay in story mode
                </button>
              </div>
            </section>
          ) : null}
          {message ? <p role="alert">{message}</p> : null}
        </section>
        {playable ? (
          <ChapterPanel
            key={lock.callId}
            sessionId={sessionId}
            callId={lock.callId}
            callStatus={status}
            lobbyClosed
            cancelling={false}
          />
        ) : loading ? (
          <p role="status">Opening your story room…</p>
        ) : lock.canReturn ? (
          <p role="status">The chapter has ended.</p>
        ) : safetyPhase !== "idle" && !lockSuperseded ? null : unavailable ? (
          <div className="calls-panel child-mode-card">
            <p role="alert">The story room couldn’t be checked.</p>
            <button type="button" onClick={() => void refresh()}>
              Retry story room
            </button>
          </div>
        ) : (
          <p role="status">StoryTime is checking that the chapter has closed.</p>
        )}
      </div>
    </main>
  );
}
