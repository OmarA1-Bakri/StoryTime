"use client";

import { useAuth, useClerk } from "@clerk/nextjs";
import type { ChildModeState } from "@storytime/validators";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChildModeGate } from "../child-mode/gate";
import { handoffEvent, handoffGeneration, handoffKey, pendingHandoff } from "../child-mode/pending";
import { ModeNotice } from "../child-mode/shell";
import { bootstrapAccountStatus, readAccountStatus } from "./account-deletion-actions";
import {
  accountStatusAfterRead,
  isFrozenAccountStatus,
  type AccountStatus,
  type FrozenAccountStatus,
} from "./account-deletion-model";
import {
  AccountDeletionNotice,
  AccountQuarantineContext,
  SessionSignOut,
} from "./account-deletion-panel";

type StatusCheck = { path: string; status: AccountStatus; removalCheckFailed?: boolean };

function workspaceAllowed(status: AccountStatus | undefined) {
  return status === "active" || status === "unsupported";
}

export function AccountStatusGate({
  sessionId,
  initialMode,
  children,
}: {
  sessionId: string;
  initialMode: ChildModeState;
  children?: ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { isLoaded, sessionId: currentSession } = useAuth();
  const clerk = useClerk();
  const sessionMatches = isLoaded && sessionId === currentSession;
  const [checked, setChecked] = useState<StatusCheck>();
  const [checking, setChecking] = useState(true);
  const [checkingRemoval, setCheckingRemoval] = useState(false);
  const [handoff, setHandoff] = useState(false);
  const revision = useRef(0);
  const frozen = useRef<FrozenAccountStatus>(undefined);
  const checkingRemovalRef = useRef(false);
  const bootstrapAttempted = useRef(false);
  const layoutRefreshed = useRef(false);
  const surface = useRef<HTMLDivElement>(null);

  const isCurrent = useCallback(
    () => clerk.session?.id === sessionId && !pendingHandoff(sessionId),
    [clerk, sessionId],
  );

  const invalidate = useCallback(() => {
    revision.current++;
  }, []);

  const suspend = useCallback(() => {
    invalidate();
    checkingRemovalRef.current = false;
    setCheckingRemoval(false);
    if (surface.current) {
      surface.current.hidden = true;
      surface.current.inert = true;
    }
    setChecking(true);
  }, [invalidate]);

  const readStatus = useCallback(
    async (manual: boolean) => {
      if (manual) {
        if (
          checkingRemovalRef.current ||
          !isCurrent() ||
          !sessionMatches ||
          document.visibilityState !== "visible"
        )
          return;
        checkingRemovalRef.current = true;
        setCheckingRemoval(true);
        invalidate();
      } else {
        suspend();
      }
      const request = revision.current;
      if (!sessionMatches || document.visibilityState !== "visible") return;
      const pending = Boolean(pendingHandoff(sessionId));
      setHandoff(pending);
      if (pending) return;
      const handoffAtStart = handoffGeneration(sessionId);
      function current() {
        return (
          request === revision.current &&
          document.visibilityState === "visible" &&
          isCurrent() &&
          handoffAtStart === handoffGeneration(sessionId)
        );
      }
      let status = await readAccountStatus(sessionId).catch(() => "failed" as const);
      if (!current()) return;
      if (status === "unavailable" && !manual && !frozen.current && !bootstrapAttempted.current) {
        bootstrapAttempted.current = true;
        status = await bootstrapAccountStatus(sessionId).catch(() => "failed" as const);
        if (!current()) return;
      }
      const nextStatus = accountStatusAfterRead(frozen.current, status);
      if (isFrozenAccountStatus(nextStatus)) frozen.current = nextStatus;
      if (!manual && workspaceAllowed(nextStatus) && !children && !layoutRefreshed.current) {
        layoutRefreshed.current = true;
        router.refresh();
      }
      setChecked({ path: pathname, status: nextStatus, removalCheckFailed: nextStatus !== status });
      setChecking(false);
      checkingRemovalRef.current = false;
      setCheckingRemoval(false);
    },
    [children, invalidate, isCurrent, pathname, router, sessionId, sessionMatches, suspend],
  );

  const refresh = useCallback(() => void readStatus(false), [readStatus]);

  useLayoutEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key === null || event.key === handoffKey(sessionId)) void refresh();
    }
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) void refresh();
    }
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("popstate", refresh);
    window.addEventListener("storage", onStorage);
    window.addEventListener(handoffEvent, refresh);
    document.addEventListener("visibilitychange", refresh);
    void refresh();
    return () => {
      invalidate();
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("popstate", refresh);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(handoffEvent, refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [invalidate, refresh, sessionId, suspend]);

  function confirmedRemoval() {
    if (!isCurrent()) return;
    invalidate();
    frozen.current = "quarantined";
    setChecked({ path: pathname, status: "quarantined" });
    setChecking(false);
  }

  const status = checked?.path === pathname ? checked.status : undefined;
  const visible = sessionMatches && !checking && status !== undefined;
  useLayoutEffect(() => {
    if (surface.current) {
      surface.current.hidden = !visible;
      surface.current.inert = !visible;
    }
  }, [checked, visible]);

  if (sessionMatches && (handoff || (visible && status === "locked"))) {
    return (
      <ChildModeGate sessionId={sessionId} initialMode={initialMode}>
        {null}
      </ChildModeGate>
    );
  }
  if (isLoaded && !sessionMatches) {
    return (
      <ModeNotice title="Your adult session changed">
        <button type="button" onClick={() => window.location.reload()}>
          Reload StoryTime
        </button>
      </ModeNotice>
    );
  }

  const showWorkspace = workspaceAllowed(status) && Boolean(children);
  const showRemoval = visible && isFrozenAccountStatus(status);
  const canRetry = visible && !showWorkspace && !showRemoval;
  return (
    <>
      {showWorkspace || showRemoval ? (
        <div ref={surface} hidden={!visible} inert={!visible}>
          {showWorkspace ? (
            <AccountQuarantineContext.Provider value={confirmedRemoval}>
              <ChildModeGate sessionId={sessionId} initialMode={initialMode}>
                {children}
              </ChildModeGate>
            </AccountQuarantineContext.Provider>
          ) : (
            <main className="preferences-page">
              <AccountDeletionNotice
                status={isFrozenAccountStatus(status) ? status : undefined}
                checkState={
                  checkingRemoval ? "checking" : checked?.removalCheckFailed ? "failed" : "idle"
                }
                onCheckStatus={() => void readStatus(true)}
              >
                <SessionSignOut sessionId={sessionId} isCurrent={isCurrent} />
              </AccountDeletionNotice>
            </main>
          )}
        </div>
      ) : null}
      {canRetry ? (
        <ModeNotice title="Account status unavailable">
          <p role="alert">StoryTime couldn’t check your adult account.</p>
          <button
            type="button"
            onClick={() => (children ? void refresh() : window.location.reload())}
          >
            Retry account check
          </button>
          <SessionSignOut sessionId={sessionId} isCurrent={isCurrent} />
        </ModeNotice>
      ) : !visible ? (
        <ModeNotice title="Checking your adult account">
          <p role="status">One moment while StoryTime checks your account.</p>
        </ModeNotice>
      ) : null}
    </>
  );
}
