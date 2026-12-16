"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { changeChapterBoundary, loadChapterBoundary } from "./actions";
import {
  announcementIsOpen,
  BoundaryController,
  boundaryNotice,
  boundaryRoundIsLive,
  noticeIsPresented,
  speakBoundaryNotice,
} from "./chapter-boundary";
import type { NoticeBox } from "./chapter-boundary";
import type { ChapterController, ChapterView } from "./chapter";
import { unwrap } from "./model";

type RenderedElement = Element & {
  checkVisibility?: (options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => boolean;
};

/**
 * Proves what the person can actually see. Document visibility, a mounted component and a valid
 * account can all be true while the notice or the acknowledgement button is scrolled or clipped
 * outside the viewport, so every input re-measures the rendered control against the live viewport.
 */
function presentedNow(element: Element | null): boolean {
  if (!element) return false;
  const rendered = element as RenderedElement;
  if (
    typeof rendered.checkVisibility === "function" &&
    !rendered.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  ) {
    return false;
  }
  const rect = element.getBoundingClientRect();
  const box: NoticeBox = {
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  };
  return noticeIsPresented(box, {
    width: window.innerWidth || 0,
    height: window.innerHeight || 0,
  });
}

export function ChapterBoundaryPanel({
  chapter,
  participantSid,
  sessionId,
  room,
}: {
  chapter: ChapterView;
  participantSid: string;
  sessionId: string;
  room: ChapterController;
}) {
  const heading = useId();
  const noticeRef = useRef<HTMLParagraphElement | null>(null);
  const acknowledgementRef = useRef<HTMLButtonElement | null>(null);
  const [controller] = useState(() => {
    return new BoundaryController({ callId: chapter.callId, participantSid }, chapter, {
      read: async (input) => unwrap(await loadChapterBoundary(sessionId, input)),
      send: async (input) => unwrap(await changeChapterBoundary(sessionId, input)),
      isForegroundConnection: () => {
        const { access, participantSid: currentSid } = room.getState();
        return (
          document.visibilityState === "visible" &&
          navigator.onLine &&
          currentSid === participantSid &&
          access.kind === "available" &&
          access.view.version === chapter.version &&
          access.view.authorityRevision === chapter.authorityRevision
        );
      },
      isPresented: (target) =>
        presentedNow(target === "notice" ? noticeRef.current : acknowledgementRef.current),
    });
  });
  const { view, loading, failure, pending, delivery, notice, acknowledgementBlocked } =
    useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);

  useLayoutEffect(() => {
    controller.setEnabled(true);
    const unsubscribe = room.subscribe(() => {
      const state = room.getState();
      if (
        state.participantSid !== participantSid ||
        state.access.kind !== "available" ||
        state.access.view.version !== chapter.version ||
        state.access.view.authorityRevision !== chapter.authorityRevision
      ) {
        controller.setEnabled(false);
      }
    });
    return () => {
      unsubscribe();
      controller.setEnabled(false);
    };
  }, [controller, room, participantSid, chapter.version, chapter.authorityRevision]);

  useEffect(() => {
    const timer = window.setInterval(() => void controller.refresh(), 3_000);
    return () => window.clearInterval(timer);
  }, [controller]);

  const expiresAt = view?.expiresAt;
  useEffect(() => {
    if (expiresAt == null) return;
    const timer = window.setTimeout(
      () => controller.expire(),
      Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now())),
    );
    return () => window.clearTimeout(timer);
  }, [controller, expiresAt]);

  const now = Date.now();
  const open = view !== null && announcementIsOpen(view, now);

  useEffect(() => {
    if (!open) return;
    const element = noticeRef.current;
    if (!element) return;
    let frame = 0;
    const sync = () => {
      frame = 0;
      controller.observePresentation({
        notice: presentedNow(noticeRef.current),
        acknowledgement:
          acknowledgementRef.current === null ? true : presentedNow(acknowledgementRef.current),
      });
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(sync);
    };
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(schedule, { root: null, threshold: [0, 0.25, 0.5, 0.75, 1] });
    observer?.observe(element);
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("visibilitychange", schedule);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [controller, open]);

  const acknowledged = view?.phase === "acknowledged" && boundaryRoundIsLive(view, now);
  const canBegin =
    view?.role === "remote" && (view.phase === "available" || view.phase === "recovering");
  const canStop = open || acknowledged;

  return (
    <section className="calls-chapter-boundary" aria-labelledby={heading}>
      <h5 id={heading}>Recording notice</h5>
      <div role="status" aria-atomic="true">
        {loading ? <p>Checking for the recording notice…</p> : null}
        {!loading && !failure && !view ? (
          <p>The recording notice is unavailable on this device. Check again in a moment.</p>
        ) : null}
        {view?.phase === "waiting" ? <p>Waiting for both sides to join the room.</p> : null}
        {view?.phase === "available" && view.role === "child" ? (
          <p>The grown-up on the call will open the recording notice.</p>
        ) : null}
        {view?.phase === "recovering" ? (
          <p>
            The last notice ended.{" "}
            {view.role === "remote"
              ? "You can open it again."
              : "Wait for the grown-up on the call to open it again."}
          </p>
        ) : null}
        {view?.expiresAt != null && !open && !acknowledged ? (
          <p>This notice expired. Checking for an update.</p>
        ) : null}
        {open ? (
          <p ref={noticeRef} className="calls-chapter-notice" tabIndex={-1}>
            {boundaryNotice}
          </p>
        ) : null}
        {acknowledged ? <p>Both sides acknowledged the notice. Recording is off.</p> : null}
      </div>
      {failure ? (
        <p role="alert">
          {["account_changed", "authority", "closed", "denied", "session"].includes(failure)
            ? "This device can no longer access the recording notice."
            : "StoryTime couldn’t confirm the recording notice. Check its current status and try again."}
        </p>
      ) : null}
      {!loading && !view ? (
        <button type="button" className="calls-secondary" onClick={() => void controller.refresh()}>
          Check recording notice again
        </button>
      ) : null}
      {canBegin ? (
        <button
          type="button"
          disabled={pending !== null}
          onClick={() => void controller.command("begin")}
        >
          Open recording notice
        </button>
      ) : null}
      {open && view ? (
        <>
          <p role="status">
            {view.acknowledgedByMe
              ? "You acknowledged the notice."
              : "Your acknowledgment is needed."}{" "}
            {view.acknowledgedByPeer
              ? "The other side acknowledged it."
              : "Waiting for the other side."}
          </p>
          {!view.acknowledgedByMe ? (
            <>
              <p>Listen here, or have a grown-up or screen reader read the notice aloud.</p>
              {notice === "off-screen" ? (
                <div className="calls-chapter-boundary-recovery">
                  <p className="calls-hint">
                    {delivery === "delivered"
                      ? "The recording notice is off screen. Scroll it into view if you want to read it again."
                      : "The recording notice is off screen. Scroll it into view, then listen or confirm you heard it."}
                  </p>
                  <button
                    type="button"
                    className="calls-secondary"
                    disabled={pending !== null}
                    onClick={() => {
                      const element = noticeRef.current;
                      element?.scrollIntoView({ block: "nearest" });
                      element?.focus({ preventScroll: true });
                    }}
                  >
                    Show the recording notice
                  </button>
                </div>
              ) : null}
              {delivery === "unavailable" ? (
                <p role="alert">This browser couldn’t read the notice aloud with a local voice.</p>
              ) : null}
              {acknowledgementBlocked ? (
                <p role="alert">
                  The acknowledgment button was off screen, so StoryTime did not send it. Scroll
                  back to the button and acknowledge again.
                </p>
              ) : null}
              <div className="calls-chapter-boundary-actions">
                <button
                  type="button"
                  className="calls-secondary"
                  disabled={pending !== null || delivery === "speaking"}
                  onClick={() => void controller.deliver(speakBoundaryNotice)}
                >
                  {delivery === "speaking" ? "Reading notice aloud…" : "Listen to the notice"}
                </button>
                {delivery !== "delivered" ? (
                  <button
                    type="button"
                    className="calls-secondary"
                    disabled={pending !== null || delivery === "speaking"}
                    onClick={() => void controller.deliver(async () => true)}
                  >
                    I heard the notice read aloud
                  </button>
                ) : null}
                <button
                  ref={acknowledgementRef}
                  type="button"
                  disabled={pending !== null || delivery !== "delivered"}
                  onClick={() => void controller.command("acknowledge")}
                >
                  {pending === "acknowledge" ? "Acknowledging…" : "I understand the notice"}
                </button>
              </div>
            </>
          ) : null}
        </>
      ) : null}
      {pending === "begin" || pending === "cancel" ? (
        <p role="status">{pending === "begin" ? "Opening notice…" : "Stopping notice…"}</p>
      ) : null}
      {canStop ? (
        <button
          type="button"
          className="calls-secondary calls-chapter-stop"
          disabled={pending === "cancel"}
          onClick={() => void controller.command("cancel")}
        >
          Stop recording notice
        </button>
      ) : null}
    </section>
  );
}
