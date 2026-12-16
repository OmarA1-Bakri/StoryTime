"use client";

import { useClerk } from "@clerk/nextjs";
import { useRouter } from "next/navigation";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { previewContinuation, startContinuation } from "./actions";
import type {
  ContinuationCommand,
  ContinuationPreview,
  ContinuationPreviewResult,
  ContinuationStartResult,
} from "./continuation-model";

type Failure = Exclude<ContinuationStartResult["kind"], "started"> | "empty";
type View =
  | { kind: "closed" | "loading" | "started" }
  | { kind: "notice"; failure: Failure }
  | { kind: "confirmation"; preview: ContinuationPreview; pending?: boolean; failure?: Failure };

const failureText: Record<Failure, string> = {
  empty: "There is no next chapter available to start from this replay.",
  denied: "This adult session can’t continue this chapter. Check access in Calls.",
  stale: "The next chapter changed. Review an updated preview before starting a call.",
  unavailable: "We couldn’t confirm your request. Check your connection and try again.",
  conflict: "A call is already in progress. Review Calls or try again after it ends.",
  request_conflict: "This request conflicts with an earlier call request. Review Calls.",
  invalid: "This request could not be used. Review the chapter preview again.",
};

export function ChapterContinuation({
  sessionId,
  chapterId,
  setStarting,
}: {
  sessionId: string;
  chapterId: string;
  setStarting?: (starting: boolean) => void;
}) {
  const clerk = useClerk();
  const router = useRouter();
  const id = useId();
  const [view, setView] = useState<View>({ kind: "closed" });
  const control = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const open = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const command = useRef<ContinuationCommand | undefined>(undefined);
  useLayoutEffect(() => () => setStarting?.(false), [setStarting]);

  function isCurrent() {
    return (
      control.current?.isConnected === true &&
      clerk.session?.id === sessionId &&
      !document.hidden &&
      navigator.onLine
    );
  }

  async function loadPreview() {
    if (inFlight.current || !isCurrent()) return;
    inFlight.current = true;
    heading.current?.focus();
    setView({ kind: "loading" });
    let result: ContinuationPreviewResult;
    try {
      result = await previewContinuation(sessionId, chapterId);
    } catch {
      result = { kind: "unavailable" };
    } finally {
      inFlight.current = false;
    }
    if (!isCurrent()) return;
    setView(
      result.kind === "preview"
        ? { kind: "confirmation", preview: result.preview }
        : { kind: "notice", failure: result.kind },
    );
  }

  async function submit(preview: ContinuationPreview) {
    if (inFlight.current || !isCurrent()) return;
    const expectedChapterNumber = preview.nextChapterNumber;
    const input =
      command.current?.expectedChapterNumber === expectedChapterNumber
        ? command.current
        : { chapterId, requestId: crypto.randomUUID(), expectedChapterNumber };
    command.current = input;
    inFlight.current = true;
    flushSync(() => {
      setStarting?.(true);
      setView({ kind: "confirmation", preview, pending: true });
    });
    let result: ContinuationStartResult;
    try {
      result = await startContinuation(sessionId, input);
    } catch {
      result = { kind: "unavailable" };
    } finally {
      inFlight.current = false;
    }
    if (!isCurrent()) return;
    if (result.kind === "started") {
      setView({ kind: "started" });
      router.push("/app/calls");
      return;
    }
    setStarting?.(false);
    if (result.kind === "unavailable" || result.kind === "conflict") {
      setView({ kind: "confirmation", preview, failure: result.kind });
      return;
    }
    if (result.kind === "stale" || result.kind === "invalid") command.current = undefined;
    heading.current?.focus();
    setView({ kind: "notice", failure: result.kind });
  }

  function close() {
    if (inFlight.current) return;
    flushSync(() => setView({ kind: "closed" }));
    open.current?.focus();
  }

  return (
    <section ref={control} aria-labelledby={id}>
      <h2 ref={heading} id={id} tabIndex={-1}>
        Continue this adventure
      </h2>
      {view.kind === "closed" && (
        <button ref={open} type="button" onClick={() => void loadPreview()}>
          Preview next chapter
        </button>
      )}
      {view.kind === "loading" && <p role="status">Checking the next chapter…</p>}
      {view.kind === "started" && (
        <p role="status">
          New call created. <a href="/app/calls">Open Calls</a>
        </p>
      )}
      {view.kind === "notice" && (
        <>
          <p role={view.failure === "empty" ? "status" : "alert"}>{failureText[view.failure]}</p>
          <div className="vault-controls">
            <button type="button" onClick={close}>
              Close preview
            </button>
            {(view.failure === "unavailable" ||
              view.failure === "stale" ||
              view.failure === "invalid") && (
              <button type="button" onClick={() => void loadPreview()}>
                Refresh preview
              </button>
            )}
          </div>
        </>
      )}
      {view.kind === "confirmation" && (
        <>
          <h3>
            Chapter {view.preview.nextChapterNumber} · {view.preview.title}
          </h3>
          <p>{view.preview.summary}</p>
          <p id={id + "-details"}>
            This creates a fresh call with the same trusted adult. The adults will review recording
            and child handoff in the new call.
          </p>
          <div className="vault-controls">
            <button type="button" disabled={view.pending} onClick={close}>
              {view.failure === "unavailable" ? "Close confirmation" : "Cancel"}
            </button>
            <button
              type="button"
              aria-disabled={view.pending}
              aria-describedby={id + "-details"}
              onClick={() => void submit(view.preview)}
            >
              {view.pending
                ? "Creating call…"
                : view.failure
                  ? "Retry new call"
                  : "Confirm new call"}
            </button>
          </div>
          {view.pending && <p role="status">Creating the new call…</p>}
          {view.failure && <p role="alert">{failureText[view.failure]}</p>}
        </>
      )}
    </section>
  );
}
