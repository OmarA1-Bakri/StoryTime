"use client";

import { useAuth } from "@clerk/nextjs";
import type { ChildModeState } from "@storytime/validators";
import { usePathname } from "next/navigation";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AdultSafetyAlerts } from "../AdultSafetyAlerts";
import { loadWebChildMode, reconcileWebHandoff } from "../calls/actions";
import {
  childModePath,
  clearHandoff,
  handoffEvent,
  handoffGeneration,
  handoffKey,
  pendingHandoff,
  withHandoffLock,
} from "./pending";
import { ChildModeShell, ModeNotice } from "./shell";

type GateState =
  | { kind: "checking" | "pending" | "unavailable" }
  | { kind: "adult"; path: string }
  | { kind: "child"; mode: Extract<ChildModeState, { state: "child" }> };

export function ChildModeGate({
  sessionId,
  initialMode,
  children,
}: {
  sessionId: string;
  initialMode: ChildModeState | null;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const { isLoaded, sessionId: currentSession } = useAuth();
  const sessionMatches = isLoaded && currentSession === sessionId;
  const [gate, setGate] = useState<GateState>(
    initialMode?.state === "child" ? { kind: "child", mode: initialMode } : { kind: "checking" },
  );
  const [recovering, setRecovering] = useState(false);
  const [recoveryFailed, setRecoveryFailed] = useState(false);
  const generation = useRef(0);
  const adult = useRef<HTMLDivElement>(null);

  const conceal = useCallback(() => {
    if (adult.current) {
      adult.current.hidden = true;
      adult.current.inert = true;
    }
  }, []);

  const refresh = useCallback(async () => {
    const request = ++generation.current;
    conceal();
    if (!sessionMatches || document.visibilityState !== "visible") return;
    if (pendingHandoff(sessionId)) {
      setGate({ kind: "pending" });
      return;
    }
    const observedHandoff = handoffGeneration(sessionId);
    setGate((current) => (current.kind === "child" ? current : { kind: "checking" }));
    const result = await loadWebChildMode(sessionId).catch(() => null);
    if (request !== generation.current || observedHandoff !== handoffGeneration(sessionId)) return;
    if (pendingHandoff(sessionId)) {
      setGate({ kind: "pending" });
    } else if (result?.ok && result.value.state === "child") {
      setGate({ kind: "child", mode: result.value });
      if (pathname !== childModePath) window.location.replace(childModePath);
    } else if (result?.ok && result.value.state === "adult") {
      if (pathname === childModePath) {
        window.location.replace("/app");
      } else if (!children) {
        window.location.reload();
      } else {
        setGate({ kind: "adult", path: pathname });
      }
    } else {
      setGate((current) => (current.kind === "child" ? current : { kind: "unavailable" }));
    }
  }, [children, conceal, pathname, sessionId, sessionMatches]);

  useLayoutEffect(() => {
    function invalidate() {
      generation.current++;
    }
    function suspend() {
      invalidate();
      conceal();
      setGate((current) => (current.kind === "child" ? current : { kind: "checking" }));
    }
    function resume() {
      if (document.visibilityState === "visible") void refresh();
      else suspend();
    }
    function receiveStorage(event: StorageEvent) {
      if (event.key === null || event.key === handoffKey(sessionId)) resume();
    }
    function offline() {
      suspend();
      setGate((current) => (current.kind === "child" ? current : { kind: "unavailable" }));
    }
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", resume);
    window.addEventListener("popstate", resume);
    window.addEventListener("offline", offline);
    window.addEventListener("online", resume);
    window.addEventListener("storage", receiveStorage);
    window.addEventListener(handoffEvent, resume);
    document.addEventListener("visibilitychange", resume);
    resume();
    return () => {
      invalidate();
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("popstate", resume);
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", resume);
      window.removeEventListener("storage", receiveStorage);
      window.removeEventListener(handoffEvent, resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [conceal, refresh, sessionId]);

  async function recover() {
    if (recovering || !sessionMatches) return;
    setRecovering(true);
    setRecoveryFailed(false);
    try {
      const resolved = await withHandoffLock(sessionId, async () => {
        const intent = pendingHandoff(sessionId);
        if (!intent) {
          await refresh();
          return true;
        }
        const result = await reconcileWebHandoff(sessionId, intent);
        if (!result.ok) return false;
        clearHandoff(sessionId, intent);
        if (result.value.state === "child") window.location.replace(childModePath);
        else if (pathname === childModePath) window.location.replace("/app");
        else window.location.reload();
        return true;
      });
      setRecoveryFailed(!resolved);
    } catch {
      setRecoveryFailed(true);
    } finally {
      setRecovering(false);
    }
  }

  const exposeAdult = sessionMatches && gate.kind === "adult" && gate.path === pathname;
  // A BFCache restore can remove the DOM visibility synchronously without changing React's last
  // rendered props. Reapply the fresh decision before showing the cached workspace again.
  useLayoutEffect(() => {
    if (exposeAdult && adult.current) {
      adult.current.hidden = false;
      adult.current.inert = false;
    }
  }, [exposeAdult, gate]);

  if (gate.kind === "child" && (!isLoaded || sessionMatches)) {
    return (
      <ChildModeShell
        key={`${sessionId}:${gate.mode.lockId}:${gate.mode.callId}`}
        sessionId={sessionId}
        mode={gate.mode}
      />
    );
  }

  return (
    <>
      {children ? (
        <div className="storytime-adult" ref={adult} hidden={!exposeAdult} inert={!exposeAdult}>
          {exposeAdult ? <AdultSafetyAlerts key={sessionId} sessionId={sessionId} /> : null}
          {children}
        </div>
      ) : null}
      {!exposeAdult ? (
        gate.kind === "pending" ? (
          <ModeNotice title="Checking the handoff">
            <p role="status">StoryTime is confirming whether the chapter is ready.</p>
            <button
              type="button"
              disabled={recovering || !sessionMatches}
              onClick={() => void recover()}
            >
              {recovering ? "Checking handoff…" : "Retry handoff check"}
            </button>
            {recoveryFailed ? (
              <p role="alert">
                The handoff is still in progress or unavailable. Try again shortly.
              </p>
            ) : null}
          </ModeNotice>
        ) : gate.kind === "unavailable" || (isLoaded && !sessionMatches) ? (
          <ModeNotice title="StoryTime is unavailable">
            <p role="alert">The current story session could not be checked.</p>
            <button type="button" onClick={() => window.location.reload()}>
              Retry session check
            </button>
          </ModeNotice>
        ) : (
          <ModeNotice title="Checking story mode">
            <p role="status">One moment while StoryTime checks this session.</p>
          </ModeNotice>
        )
      ) : null}
    </>
  );
}
