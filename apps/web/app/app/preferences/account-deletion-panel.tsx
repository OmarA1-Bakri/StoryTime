"use client";

import { useClerk, useReverification } from "@clerk/nextjs";
import {
  createContext,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { readAccountDeletionEligibility, submitAccountDeletion } from "./account-deletion-actions";
import {
  createAccountDeletionIntent,
  type AccountDeletionEligibility,
  type AccountDeletionFailure,
  type AccountDeletionReceipt,
  type AccountDeletionResult,
  type FrozenAccountStatus,
} from "./account-deletion-model";
import { settingsRequest, signOutSettingsSession } from "./model";

export const AccountQuarantineContext = createContext<(() => void) | null>(null);

const blockedText = {
  ownership_required: "Resolve your family ownership before requesting account removal.",
  membership_review:
    "Your active family access needs review before you can request account removal.",
  unavailable: "StoryTime couldn’t check whether you can request account removal. Try again.",
  unsupported: "Account removal requests are unavailable in this environment.",
  denied: "Your adult session can’t request account removal.",
  locked: "Account removal is locked while a child is using this session.",
  account_changed: "Your adult session changed. Reload Preferences to continue.",
};

const failureText = {
  ...blockedText,
  unavailable: "StoryTime couldn’t send the request. Try again.",
  invalid: "StoryTime couldn’t validate this request. Try again.",
  recent_auth: "Verify your adult account to continue.",
  rate_limited: "Too many verification attempts. Wait a moment and try again.",
  uncertain: "StoryTime couldn’t confirm the request.",
  cancelled: "Adult verification was cancelled.",
} satisfies Record<AccountDeletionFailure, string>;

type Blocked = keyof typeof blockedText;
type EligibilityState = "loading" | "eligible" | Blocked;
type Submission = AccountDeletionResult<AccountDeletionReceipt>;
type Guard = { sessionId: string; isCurrent: () => boolean };
type Progress =
  | { kind: "ready" }
  | { kind: "pending"; uncertain: boolean }
  | { kind: "failed"; uncertain: boolean; reason: AccountDeletionFailure };

function eligibilityState(
  result: AccountDeletionResult<AccountDeletionEligibility>,
): EligibilityState {
  if (result.ok) return result.value.state;
  switch (result.reason) {
    case "account_changed":
    case "locked":
    case "denied":
    case "unsupported":
    case "ownership_required":
    case "membership_review":
      return result.reason;
    default:
      return "unavailable";
  }
}

export function AccountDeletionPanel({
  sessionId,
  isCurrent,
  onQuarantined,
  onUncertain,
}: Guard & { onQuarantined: () => void; onUncertain: () => void }) {
  const title = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const open = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const inFlight = useRef(false);
  const [state, setState] = useState<EligibilityState>("loading");
  const [reading, setReading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const canRetry =
    state === "unavailable" || state === "ownership_required" || state === "membership_review";

  const refresh = useCallback(async () => {
    if (inFlight.current || !isCurrent()) return;
    inFlight.current = true;
    setReading(true);
    const result = await readAccountDeletionEligibility(sessionId).catch(
      () => ({ ok: false, reason: "unavailable" }) as const,
    );
    inFlight.current = false;
    if (!isCurrent()) return;
    moveFocus.current = retry.current === document.activeElement;
    setState(eligibilityState(result));
    setReading(false);
  }, [isCurrent, sessionId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useLayoutEffect(() => {
    if (moveFocus.current && !confirming) {
      moveFocus.current = false;
      (open.current ?? retry.current ?? heading.current)?.focus();
    }
  }, [confirming, reading, state]);

  function closeConfirmation(blocked?: Blocked, restoreFocus = true) {
    moveFocus.current = restoreFocus;
    if (blocked) setState(blocked);
    setConfirming(false);
  }

  return (
    <section className="preferences-card preferences-wide" aria-labelledby={title}>
      <h2 id={title} ref={heading} tabIndex={-1}>
        Account removal
      </h2>
      {(reading || state === "loading") && (
        <p role="status">Checking account removal availability…</p>
      )}
      {state !== "loading" && state !== "eligible" && !reading && (
        <p role={state === "unsupported" ? undefined : "alert"}>{blockedText[state]}</p>
      )}
      {canRetry && (
        <button
          ref={retry}
          type="button"
          aria-disabled={reading}
          onClick={reading ? undefined : () => void refresh()}
        >
          Check again
        </button>
      )}
      {state === "eligible" &&
        (confirming ? (
          <AccountDeletionConfirmation
            sessionId={sessionId}
            isCurrent={isCurrent}
            onClose={closeConfirmation}
            onQuarantined={onQuarantined}
            onUncertain={onUncertain}
          />
        ) : (
          <button
            ref={open}
            type="button"
            onClick={() => {
              if (isCurrent()) setConfirming(true);
            }}
          >
            Review account removal
          </button>
        ))}
    </section>
  );
}

function AccountDeletionConfirmation({
  sessionId,
  isCurrent,
  onClose,
  onQuarantined,
  onUncertain,
}: Guard & {
  onClose: (blocked?: Blocked, restoreFocus?: boolean) => void;
  onQuarantined: () => void;
  onUncertain: () => void;
}) {
  const clerk = useClerk();
  const verify = useReverification((attempt: () => Promise<Submission>) => attempt());
  const details = useId();
  const confirmation = useRef<HTMLFieldSetElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const intent = useRef<ReturnType<typeof createAccountDeletionIntent>>(null);
  const inFlight = useRef(false);
  const [progress, setProgress] = useState<Progress>({ kind: "ready" });
  const busy = progress.kind === "pending";
  const uncertain = progress.kind !== "ready" && progress.uncertain;

  useLayoutEffect(() => {
    cancel.current?.focus();
  }, []);

  async function submit() {
    if (inFlight.current || !isCurrent()) return;
    inFlight.current = true;
    setProgress({ kind: "pending", uncertain });

    let result: Submission | undefined;
    try {
      intent.current ??= createAccountDeletionIntent(sessionId, () =>
        isCurrent() ? sessionId : undefined,
      );
      result = await intent.current.submit({
        verify,
        refreshSession: async () => Boolean(await clerk.session?.getToken({ skipCache: true })),
        request: submitAccountDeletion,
      });
    } catch {
      result = { ok: false, reason: "unavailable" };
    } finally {
      inFlight.current = false;
    }
    if (!isCurrent() || !result) return;
    if (result.ok) {
      onQuarantined();
      return;
    }
    const restoreFocus = confirmation.current?.contains(document.activeElement) === true;
    switch (result.reason) {
      case "account_changed":
      case "denied":
      case "locked":
      case "unsupported":
      case "ownership_required":
      case "membership_review":
        if (!uncertain) {
          onClose(result.reason, restoreFocus);
          return;
        }
        break;
    }
    if (result.reason === "uncertain") onUncertain();
    setProgress({
      kind: "failed",
      reason: result.reason,
      uncertain: uncertain || result.reason === "uncertain",
    });
  }

  return (
    <fieldset className="preferences-confirm" ref={confirmation}>
      <legend>Request removal of your adult account?</legend>
      <p id={details}>
        Requesting removal freezes your access to StoryTime, including family calls and private
        replays, when the request is accepted. Removal is handled separately. A minimal audit record
        of the request is kept, and shared family data requires separate decisions.
      </p>
      <div className="preferences-actions">
        {!uncertain && (
          <button
            ref={cancel}
            type="button"
            aria-disabled={busy}
            onClick={
              busy
                ? undefined
                : () => {
                    if (!inFlight.current && isCurrent()) onClose();
                  }
            }
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          className="preferences-removal-confirm"
          aria-describedby={details}
          aria-disabled={busy}
          onClick={busy ? undefined : () => void submit()}
        >
          {busy
            ? "Verifying request…"
            : progress.kind === "failed"
              ? "Verify and retry request"
              : "Verify and request removal"}
        </button>
      </div>
      {busy && <p role="status">Checking adult verification and submitting your request…</p>}
      {progress.kind === "failed" && (
        <p role="alert">
          {failureText[progress.reason]}
          {uncertain &&
            " A request may already have been accepted. Retry to check the same request."}
        </p>
      )}
    </fieldset>
  );
}

export function AccountDeletionNotice({
  children,
  status = "quarantined",
  checkState = "idle",
  onCheckStatus,
}: {
  children?: ReactNode;
  status?: FrozenAccountStatus;
  checkState?: "idle" | "checking" | "failed";
  onCheckStatus?: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const review = status === "review_required";
  const checking = checkState === "checking";

  useLayoutEffect(() => {
    heading.current?.focus();
  }, [status]);

  return (
    <section
      className="preferences-card preferences-wide"
      aria-labelledby="account-removal-receipt"
    >
      <h2 id="account-removal-receipt" ref={heading} tabIndex={-1}>
        {review ? "Account removal needs review" : "Account removal requested"}
      </h2>
      <p role="status">
        {review
          ? "Your StoryTime access is frozen. Account removal is incomplete."
          : "Your StoryTime access is frozen. Account removal is pending."}
      </p>
      {review && (
        <p>
          <a href="/support#contact-support">Contact StoryTime support</a> for help with your
          removal request.
        </p>
      )}
      {onCheckStatus && (
        <button
          type="button"
          aria-disabled={checking}
          onClick={checking ? undefined : onCheckStatus}
        >
          Check status
        </button>
      )}
      {checking && <p role="status">Checking account removal status…</p>}
      {checkState === "failed" && (
        <p role="alert">StoryTime couldn’t confirm an updated removal status. Check again.</p>
      )}
      {children}
    </section>
  );
}

export function SignOutControl({
  busy,
  failed,
  onSignOut,
}: {
  busy: boolean;
  failed: boolean;
  onSignOut: () => void;
}) {
  return (
    <div className="preferences-session">
      <button type="button" aria-disabled={busy} onClick={busy ? undefined : onSignOut}>
        {busy ? "Signing out…" : "Sign out of this session"}
      </button>
      {failed && <p role="alert">StoryTime couldn’t sign you out. Try again.</p>}
    </div>
  );
}

export function SessionSignOut({ sessionId, isCurrent }: Guard) {
  const clerk = useClerk();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const run = useMemo(() => settingsRequest(isCurrent), [isCurrent]);

  function signOut() {
    if (!isCurrent()) return;
    setFailed(false);
    void run(
      () =>
        signOutSettingsSession(
          sessionId,
          () => clerk.session?.id,
          (callback, options) => clerk.signOut(callback, options),
          () => window.location.replace("/sign-in"),
        ),
      (result) => setFailed(!result.ok),
      setBusy,
    );
  }

  return <SignOutControl busy={busy} failed={failed} onSignOut={signOut} />;
}
