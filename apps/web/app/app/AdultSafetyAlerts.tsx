"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { dismissAdultSafetyAlert, loadAdultSafetyAlerts } from "./calls/actions";
import type { AdultSafetyAlert, CallFailure } from "./calls/model";
import { pendingHandoff } from "./child-mode/pending";
import "./adult-safety-alerts.css";

function lostAccess(reason: CallFailure | undefined) {
  return reason === "account_changed" || reason === "session" || reason === "denied";
}

export function AdultSafetyAlerts({ sessionId }: { sessionId: string }) {
  const [alerts, setAlerts] = useState<AdultSafetyAlert[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reading, setReading] = useState(false);
  const [dismissing, setDismissing] = useState<string | null>(null);
  const [dismissFailed, setDismissFailed] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const status = useRef<HTMLParagraphElement>(null);
  const lifetime = useRef({ mounted: false, reading: false, dismissing: false, revision: 0 });

  const available = useCallback(
    () =>
      lifetime.current.mounted &&
      document.visibilityState === "visible" &&
      !pendingHandoff(sessionId),
    [sessionId],
  );

  useLayoutEffect(() => {
    const work = lifetime.current;
    work.mounted = true;
    return () => {
      work.mounted = false;
      work.revision++;
    };
  }, []);

  const refresh = useCallback(async () => {
    const work = lifetime.current;
    if (work.reading || !available()) return;
    work.reading = true;
    setReading(true);
    const revision = work.revision;
    const result = await loadAdultSafetyAlerts(sessionId).catch(() => null);
    work.reading = false;
    if (!work.mounted) return;
    setReading(false);
    if (work.revision !== revision || !available()) return;
    if (result?.ok) {
      setAlerts(result.value);
      setDismissFailed((callId) =>
        result.value.some((alert) => alert.callId === callId) ? callId : null,
      );
      setLoadFailed(false);
    } else {
      if (lostAccess(result?.reason)) setAlerts([]);
      setLoadFailed(true);
    }
  }, [available, sessionId]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function dismiss(callId: string, button: HTMLButtonElement) {
    const work = lifetime.current;
    if (work.dismissing || !available()) return;
    work.dismissing = true;
    setDismissing(callId);
    setDismissFailed(null);
    setAnnouncement("");
    const result = await dismissAdultSafetyAlert(sessionId, callId).catch(() => null);
    work.dismissing = false;
    if (!available()) return;
    setDismissing(null);
    if (result?.ok) {
      // An already-running read may have observed the alert before this acknowledgment.
      work.revision++;
      setAlerts((current) => current.filter((alert) => alert.callId !== callId));
      setAnnouncement("Safety alert dismissed.");
      if (document.activeElement === button) status.current?.focus();
    } else if (lostAccess(result?.reason)) {
      work.revision++;
      setAlerts([]);
      setLoadFailed(true);
      if (document.activeElement === button) status.current?.focus();
    } else {
      setDismissFailed(callId);
    }
  }

  return (
    <>
      <p className="adult-safety-alert-status" role="status" tabIndex={-1} ref={status}>
        {announcement}
      </p>
      {alerts.length || loadFailed ? (
        <section className="adult-safety-alerts" aria-label="Child safety alerts">
          {alerts.map(({ callId }) => (
            <div className="adult-safety-alert" key={callId}>
              <p role="alert">A child asked for help or asked to stop a chapter.</p>
              {dismissFailed === callId ? (
                <p role="status">The safety alert could not be dismissed. Try again.</p>
              ) : null}
              <button
                type="button"
                aria-disabled={dismissing !== null}
                onClick={(event) => void dismiss(callId, event.currentTarget)}
              >
                {dismissing === callId
                  ? "Dismissing safety alert…"
                  : dismissFailed === callId
                    ? "Retry dismissal"
                    : "Dismiss safety alert"}
              </button>
            </div>
          ))}
          {loadFailed ? (
            <div className="adult-safety-alert">
              <p role="status">Safety alerts could not be checked.</p>
              <button type="button" aria-disabled={reading} onClick={() => void refresh()}>
                {reading ? "Checking safety alerts…" : "Retry safety alerts"}
              </button>
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
