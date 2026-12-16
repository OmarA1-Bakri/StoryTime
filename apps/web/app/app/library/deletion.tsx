"use client";

import { useClerk, useReverification } from "@clerk/nextjs";
import { isReverificationCancelledError } from "@clerk/nextjs/errors";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { submitChapterDeletion } from "./actions";
import type { DeletionResult } from "./model";

const failureText = {
  denied: "This adult account can’t delete this chapter.",
  unavailable: "Deletion is temporarily unavailable. Try again.",
  uncertain: "We couldn’t confirm the deletion request. Try again to check and submit it.",
  invalid: "This deletion request is invalid. Reopen the confirmation and try again.",
  call_unavailable: "We couldn’t close this chapter’s call. Try again or contact support.",
  recent_auth: "Recent adult verification is required. Try again to verify.",
  rate_limited: "Too many verification attempts. Wait a moment and try again.",
  cancelled: "Adult verification was cancelled.",
};

export const deletionText = {
  quarantined: "Deletion requested. Playback is now blocked.",
  purging: "Deletion is in progress.",
  partial: "Some data is still awaiting deletion. Playback remains blocked while we retry.",
  completed: "Deletion complete.",
};

type SavedDeletion = Extract<DeletionResult, { kind: "deletion" }>;

export function ChapterDeletionControl({
  chapterId,
  sessionId,
  suspendPlayback,
  onSaved,
}: {
  chapterId: string;
  sessionId: string;
  suspendPlayback: (suspended: boolean) => void;
  onSaved: (result: SavedDeletion) => void;
}) {
  const clerk = useClerk();
  const verify = useReverification((attempt: () => Promise<DeletionResult>) => attempt());
  const id = useId();
  const [requestId, setRequestId] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<keyof typeof failureText>();
  const [uncertain, setUncertain] = useState(false);
  const control = useRef<HTMLElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    if (confirming) cancelButton.current?.focus();
    else if (returnFocus.current) openButton.current?.focus();
  }, [confirming]);

  async function submit(id: string) {
    const currentControl = control.current;
    const isCurrent = () =>
      currentControl?.isConnected === true &&
      clerk.session?.id === sessionId &&
      !document.hidden &&
      navigator.onLine;
    if (inFlight.current || !isCurrent()) return;
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    suspendPlayback(true);
    let attempts = 0;
    let result: DeletionResult;
    try {
      result = (await verify(async () => {
        if (!isCurrent() || attempts >= 2) return { kind: "recent_auth" };
        const first = attempts++ === 0;
        if (!first) {
          const refreshed = await clerk.session?.getToken({ skipCache: true });
          if (!refreshed || !isCurrent()) return { kind: "recent_auth" };
        }
        return submitChapterDeletion(sessionId, chapterId, id, first);
      })) ?? { kind: "cancelled" };
    } catch (cause) {
      result = { kind: isReverificationCancelledError(cause) ? "cancelled" : "uncertain" };
    }
    inFlight.current = false;
    if (!isCurrent()) return;
    setPending(false);
    if (result.kind === "deletion") {
      onSaved(result);
      return;
    }
    const stillUncertain = uncertain || result.kind === "uncertain";
    setUncertain(stillUncertain);
    suspendPlayback(stillUncertain);
    setError(result.kind);
  }

  return (
    <section ref={control} aria-labelledby={id}>
      <h2 id={id}>Delete this chapter</h2>
      {!confirming || !requestId ? (
        <button
          type="button"
          ref={openButton}
          onClick={() => {
            setRequestId(requestId ?? crypto.randomUUID());
            setConfirming(true);
            setError(undefined);
          }}
        >
          {uncertain ? "Review deletion request" : "Delete chapter"}
        </button>
      ) : (
        <>
          <p id={id + "-details"}>
            This permanently deletes this chapter and its recording. Playback will be blocked when
            the request is accepted. Your other chapters stay available.
          </p>
          <div className="vault-controls">
            <button
              ref={cancelButton}
              type="button"
              disabled={pending}
              onClick={() => {
                returnFocus.current = true;
                if (!uncertain) setRequestId(undefined);
                setConfirming(false);
                setError(undefined);
              }}
            >
              {uncertain ? "Close confirmation" : "Cancel"}
            </button>
            <button
              type="button"
              aria-describedby={id + "-details"}
              aria-disabled={pending}
              onClick={() => void submit(requestId)}
            >
              {pending ? "Requesting deletion…" : error ? "Retry deletion" : "Confirm deletion"}
            </button>
          </div>
          {pending ? <p role="status">Verifying and requesting deletion…</p> : null}
          {error ? <p role="alert">{failureText[error]}</p> : null}
        </>
      )}
    </section>
  );
}
