"use client";

import { useAuth, useClerk, useReverification } from "@clerk/nextjs";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useReducer, useRef, useState, useTransition } from "react";
import type { ReactNode } from "react";
import { preflightSetupActivation, submitSetup } from "./actions";
import type { GrantRead, SetupSnapshot } from "./convex";
import { FamilyInvitations } from "./invitations";
import {
  activationFormKey,
  activationGrant,
  canBeginVerification,
  displayedNoticeKey,
  emptyActivationDraft,
  grantReference,
  mediaPermissions,
  profilePermissions,
  sameSession,
  updateActivationDraft,
  verificationStatus,
} from "./model";
import type { Failure, Grant, Result } from "./model";
import { PrivacyExport } from "./privacy-export";
import { ProfileDeletion } from "./profile-deletion";
import type { PendingRemoval } from "./profile-deletion";
import { completeFamilySetup, familySetupAttempt } from "./submit-family-setup";

const errors: Record<Failure, string> = {
  denied: "This adult account doesn’t have access to that family or action.",
  adult_not_registered: "Finish setting up your StoryTime adult account to continue.",
  child_mode_locked: "Return to adult mode before continuing.",
  invitation_expired: "This invitation has expired.",
  invitation_terminal: "This invitation is already closed.",
  invitation_unavailable: "The invitation is unavailable.",
  invitation_already_pending: "An invitation is already pending for this adult.",
  invitee_unavailable: "This invitee could not be added.",
  unavailable: "This part of family setup is unavailable. Try refreshing the status.",
  export_unavailable: "Privacy exports are unavailable in this environment.",
  recent_auth: "StoryTime couldn’t confirm recent adult verification. Try again.",
  verification_cancelled: "Adult verification was cancelled.",
  provider: "Guardian verification is unavailable in this environment.",
  stale: "Family setup changed. Refresh the status before trying again.",
  invalid: "Check the form and complete the required fields.",
  account_changed: "Your adult account changed. Reload family setup to continue.",
  confirm_supersession: "Confirm that current permission ends before starting verification.",
  rate_limited: "Too many recent adult verification attempts.",
};

function failureMessage(result: Extract<Result, { ok: false }>) {
  const message = errors[result.reason];
  return result.reason === "rate_limited" && result.retryAfterSeconds
    ? `${message} Try again in ${result.retryAfterSeconds} seconds.`
    : message;
}

const statusText = {
  not_started: "Guardian verification has not started.",
  pending: "Guardian verification is pending.",
  verified: "Guardian consent is verified.",
  rejected: "Guardian verification was unsuccessful.",
  superseded: "This consent was replaced.",
  expired: "Guardian verification or consent expired.",
  withdrawn: "Guardian consent has been withdrawn.",
  unavailable: "Current guardian consent is unavailable.",
};

const familyDate = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
// An open activation draft checks authoritative state on a bounded cadence, never a busy loop.
const activeFormRefreshMs = 30_000;
const focusedRefreshThrottleMs = 10_000;
type SetupAction = (form: FormData, formIsCurrent: () => boolean) => void;
type FormProps = { action: SetupAction; busy: boolean };
type Snapshot = SetupSnapshot | { ok: false; reason: Failure };

export function FamilySetup(props: FamilySetupProps) {
  return <SessionSetup key={props.sessionId} {...props} />;
}

type FamilySetupProps = {
  sessionId: string;
  snapshot: Snapshot;
  requestId: string;
  canShowPrivacyExport?: boolean;
  canShowInvitations?: boolean;
  canShowProfileDeletion?: boolean;
};

function SessionSetup({
  sessionId,
  snapshot,
  requestId,
  canShowPrivacyExport = false,
  canShowInvitations = false,
  canShowProfileDeletion = false,
}: FamilySetupProps) {
  const { isLoaded, sessionId: currentSession } = useAuth();
  const [removedProfiles, setRemovedProfiles] = useState<readonly string[]>([]);
  const [uncertain, setUncertain] = useState<PendingRemoval[]>([]);
  const hiddenProfiles = [...removedProfiles, ...uncertain.map(({ profileId }) => profileId)];
  const rememberRemoved = useCallback((profileIds: readonly string[]) => {
    setRemovedProfiles((previous) => {
      const added = profileIds.filter((id) => !previous.includes(id));
      return added.length ? [...previous, ...added] : previous;
    });
  }, []);
  if (!isLoaded) return <p role="status">Checking your adult account…</p>;
  if (!sameSession(sessionId, currentSession)) {
    return (
      <div className="family-panel">
        <p role="alert">{errors.account_changed}</p>
        <a href="/app/family">Reload family setup</a>
      </div>
    );
  }
  const visibleSnapshot: Snapshot =
    "familyId" in snapshot && snapshot.familyId !== undefined && hiddenProfiles.length
      ? {
          ...snapshot,
          profiles: snapshot.profiles.filter(({ id }) => !hiddenProfiles.includes(id)),
        }
      : snapshot;
  const familyId = "familyId" in visibleSnapshot ? visibleSnapshot.familyId : undefined;
  return (
    <div className="family-journey">
      <SetupJourney
        key={familyId}
        sessionId={sessionId}
        snapshot={visibleSnapshot}
        checkingRemoval={uncertain.some((target) => target.familyId === familyId)}
        requestId={requestId}
        canShowPrivacyExport={canShowPrivacyExport}
      />
      {canShowInvitations ? (
        <FamilyInvitations
          key={`invitations:${familyId ?? ""}`}
          hiddenProfiles={hiddenProfiles}
          sessionId={sessionId}
          familyId={familyId}
          profiles={"profiles" in visibleSnapshot ? (visibleSnapshot.profiles ?? []) : []}
        />
      ) : null}
      {canShowProfileDeletion ? (
        <ProfileDeletion
          sessionId={sessionId}
          onRemoved={rememberRemoved}
          uncertain={uncertain}
          setUncertain={setUncertain}
          removedProfiles={removedProfiles}
        />
      ) : null}
    </div>
  );
}

function SetupJourney({
  sessionId,
  checkingRemoval,
  snapshot,
  requestId,
  canShowPrivacyExport,
}: {
  sessionId: string;
  checkingRemoval: boolean;
  snapshot: Snapshot;
  requestId: string;
  canShowPrivacyExport: boolean;
}) {
  const router = useRouter();
  const clerk = useClerk();
  const familyId = "familyId" in snapshot ? snapshot.familyId : undefined;
  const [result, setResult] = useState<Result | null>(null);
  const [submitting, startSubmission] = useTransition();
  const [refreshing, startRefresh] = useTransition();
  const submissionInFlight = useRef(false);
  const verifySubmission = useReverification((attempt: () => Promise<Result>) => attempt());
  const busy = submitting || refreshing;
  const action: SetupAction = (form, formIsCurrent) => {
    if (busy || submissionInFlight.current) return;
    submissionInFlight.current = true;
    const candidate = form.get("requestId");
    const attemptId = typeof candidate === "string" ? candidate : crypto.randomUUID();
    form.set("requestId", attemptId);
    const attempt = familySetupAttempt({
      form,
      requestId: attemptId,
      accountIsCurrent: () => sameSession(sessionId, clerk.session?.id),
      formIsCurrent,
      refreshSession: async () => Boolean(await clerk.session?.getToken({ skipCache: true })),
      preflight: (id, reference, canPrompt) =>
        preflightSetupActivation(sessionId, familyId, id, reference, canPrompt),
      submit: (payload, canPrompt) =>
        submitSetup(sessionId, familyId, requestId, result, payload, canPrompt),
    });
    startSubmission(async () => {
      try {
        const next = await completeFamilySetup(verifySubmission, attempt);
        setResult(next);
      } finally {
        submissionInFlight.current = false;
      }
    });
  };
  const refresh = () => {
    if (busy) return;
    startRefresh(() => router.refresh());
  };

  if (result && !result.ok && result.reason === "account_changed") {
    return (
      <div className="family-panel">
        <p role="alert">{errors.account_changed}</p>
        <a href="/app/family">Reload family setup</a>
      </div>
    );
  }

  if ("reason" in snapshot) {
    return (
      <section className="family-panel">
        <p role="alert">{errors[snapshot.reason]}</p>
        <button type="button" disabled={busy} onClick={refresh}>
          {refreshing ? "Refreshing…" : "Retry family setup"}
        </button>
      </section>
    );
  }

  return (
    <div className="family-journey">
      <section className="family-panel" aria-labelledby="family-space">
        <h2 id="family-space">Family space</h2>
        {snapshot.families.length > 0 ? (
          <nav aria-label="Choose a family" className="family-choices">
            {snapshot.families.map((family, index) => (
              <Link
                key={family._id}
                href={{ pathname: "/app/family", query: { family: family._id } }}
                aria-current={familyId === family._id ? "page" : undefined}
                prefetch={false}
              >
                Family {index + 1} <small>Created {familyDate.format(family.createdAt)}</small>
              </Link>
            ))}
          </nav>
        ) : null}
        {"denied" in snapshot && snapshot.denied ? (
          <>
            <p role="alert">That family is unavailable to this adult account.</p>
            <Link href="/app/family" prefetch={false}>
              Return to your family spaces
            </Link>
          </>
        ) : !familyId ? (
          <>
            <p>You don’t have a family space yet.</p>
            <SetupForm action={action} busy={busy} operation="create" button="Create family" />
          </>
        ) : null}
      </section>

      {snapshot.familyId !== undefined ? (
        <SelectedFamily
          snapshot={snapshot}
          checkingRemoval={checkingRemoval}
          action={action}
          submitting={submitting}
          refresh={refresh}
          result={result}
        />
      ) : null}

      {canShowPrivacyExport && familyId ? (
        <PrivacyExport familyId={familyId} sessionId={sessionId} />
      ) : null}

      <div className="family-footer">
        <p role="status" aria-live="polite">
          {busy ? (submitting ? "Saving…" : "Refreshing…") : ""}
        </p>
        {result && !result.ok ? <p role="alert">{failureMessage(result)}</p> : null}
        <div className="family-actions">
          <button type="button" className="family-secondary" disabled={busy} onClick={refresh}>
            Refresh status
          </button>
          <Link href="/app" prefetch={false}>
            Leave setup
          </Link>
        </div>
      </div>
    </div>
  );
}

function SetupForm({
  action,
  busy,
  operation,
  button,
  submitDisabled,
  children,
}: FormProps & {
  operation: string;
  button: string;
  submitDisabled?: boolean;
  children?: ReactNode;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  return (
    <form
      ref={formRef}
      action={(form) => {
        const element = formRef.current;
        action(form, () => Boolean(element?.isConnected));
      }}
      className="family-form"
    >
      <fieldset disabled={busy}>
        <input type="hidden" name="operation" value={operation} />
        {children}
        <button type="submit" disabled={submitDisabled}>
          {button}
        </button>
      </fieldset>
    </form>
  );
}

function SelectedFamily({
  snapshot,
  checkingRemoval,
  action,
  submitting,
  refresh,
  result,
}: {
  snapshot: Extract<SetupSnapshot, { profiles: unknown }>;
  checkingRemoval: boolean;
  action: SetupAction;
  submitting: boolean;
  refresh: () => void;
  result: Result | null;
}) {
  const { profiles, ownedProfiles, versions, receipt, currentSlot, currentGrant, checkedAt } =
    snapshot;
  const notice = displayedNoticeKey(versions.ok ? versions.value : undefined);
  const accepted = Boolean(notice && receipt.ok && receipt.value);
  const slot = currentSlot.ok ? currentSlot.value : undefined;
  const grant = currentGrant.ok ? currentGrant.value : undefined;
  const now = useExpiryClock(checkedAt, [
    slot?.expiresAt,
    grant?.expiresAt,
    grant?.attemptExpiresAt,
  ]);
  const activeSlot = slot && slot.expiresAt > now ? slot : null;
  const status = verificationStatus(grant, now);
  const activation = activationGrant(slot, grant, now);
  const formKey = activationFormKey(slot, grant, now);

  return (
    <>
      <section className="family-panel" aria-labelledby="family-notices">
        <h2 id="family-notices">Review family notices</h2>
        <ul className="family-notice-links">
          <li>
            <a href="/child-privacy" target="_blank" rel="noreferrer">
              Child privacy (opens in a new tab)
            </a>
          </li>
          <li>
            <a href="/privacy" target="_blank" rel="noreferrer">
              Privacy (opens in a new tab)
            </a>
          </li>
          <li>
            <a href="/terms" target="_blank" rel="noreferrer">
              Terms (opens in a new tab)
            </a>
          </li>
        </ul>
        {!versions.ok ? (
          <p role="alert">{errors[versions.reason]}</p>
        ) : !notice ? (
          <p role="alert">
            Updated notices are required. This version of StoryTime can’t collect your acceptance.
          </p>
        ) : !receipt.ok ? (
          <p role="alert">{errors[receipt.reason]}</p>
        ) : accepted ? (
          <p role="status">Notices accepted. Guardian verification is a separate step.</p>
        ) : (
          <SetupForm
            key={notice}
            action={action}
            busy={submitting}
            operation="accept"
            button="Accept these notices"
          >
            <legend>Review and confirm the {notice} preview notices</legend>
            <input type="hidden" name="notice" value={notice} />
            <label className="family-check">
              <input type="checkbox" name="recording" required /> I have read the notice about
              recording a chapter.
            </label>
            <label className="family-check">
              <input type="checkbox" name="ai" required /> I have read how submitted story turns are
              processed by AI.
            </label>
            <label className="family-check">
              <input type="checkbox" name="deletion" required /> I have read how withdrawal and
              deletion work.
            </label>
            <p>
              Accepting records your acknowledgment of these notices and the linked terms and
              privacy policy.
            </p>
          </SetupForm>
        )}
      </section>

      {ownedProfiles.ok && profiles.length === 0 && !checkingRemoval ? (
        <section className="family-panel" aria-labelledby="first-child">
          <h2 id="first-child">First child profile</h2>
          {!currentSlot.ok ? (
            <p role="alert">{errors[currentSlot.reason]}</p>
          ) : !activeSlot ? (
            <>
              {slot ? (
                <p role="status">The eligibility check expired. Start a new one to continue.</p>
              ) : null}
              {accepted ? (
                <EligibilityForm action={action} busy={submitting} />
              ) : (
                <p>Review the family notices before checking eligibility.</p>
              )}
            </>
          ) : (
            <>
              <p>
                Eligibility check saved. It expires at{" "}
                <time dateTime={new Date(activeSlot.expiresAt).toISOString()}>
                  {new Date(activeSlot.expiresAt).toISOString().slice(11, 16)} UTC
                </time>
                .
              </p>
              <p role="status">{statusText[status]}</p>
              {!currentGrant.ok ? <p role="alert">{errors[currentGrant.reason]}</p> : null}
              {status === "pending" ? (
                <p>
                  Refresh status to check for a verification outcome. You can leave setup and return
                  later.
                </p>
              ) : null}
              {accepted && canBeginVerification(grant, now) ? (
                <SetupForm
                  key={`${notice}-${grant?.grantId}-${grant?.version}`}
                  action={action}
                  busy={submitting}
                  operation="verify"
                  button="Start guardian verification"
                >
                  <legend>Permission for a child to join a StoryTime session</legend>
                  <input type="hidden" name="notice" value={notice ?? ""} />
                  <label className="family-check">
                    <input type="checkbox" name="guardian" required /> I am the child’s parent or
                    legal guardian and want to start verification.
                  </label>
                </SetupForm>
              ) : null}
              {accepted && activation && formKey ? (
                <NameForm
                  key={formKey}
                  reference={activation}
                  action={action}
                  busy={submitting}
                  refresh={refresh}
                  result={result}
                />
              ) : null}
              <Withdrawal action={action} busy={submitting} consent={currentGrant} />
            </>
          )}
        </section>
      ) : null}

      <section className="family-panel" aria-labelledby="child-profiles">
        <h2 id="child-profiles">Child profiles</h2>
        {!ownedProfiles.ok ? (
          <p role="alert">{errors[ownedProfiles.reason]}</p>
        ) : profiles.length === 0 ? (
          <p>
            {checkingRemoval
              ? "A profile is hidden until its removal status is confirmed."
              : "No child profiles in this family yet."}
          </p>
        ) : (
          <ul className="family-profile-list">
            {profiles.map((profile) => (
              <li key={profile.id}>
                <h3>{profile.displayName}</h3>
                {profile.consent.ok ? (
                  <ProfilePermissions
                    key={`${profile.id}-${profile.consent.value.grantId}-${profile.consent.value.version}-${notice}`}
                    action={action}
                    busy={submitting}
                    checkedAt={checkedAt}
                    current={profile.consent.value}
                    notice={accepted ? notice : null}
                    profileId={profile.id}
                  />
                ) : (
                  <p role="alert">{errors[profile.consent.reason]}</p>
                )}
                <Withdrawal
                  action={action}
                  busy={submitting}
                  consent={profile.consent}
                  profileId={profile.id}
                />
              </li>
            ))}
          </ul>
        )}
        {activeSlot && profiles.length > 0 && grant?.status === "VERIFIED" ? (
          <div>
            <p>There is also guardian consent for an unfinished profile.</p>
            <Withdrawal action={action} busy={submitting} consent={currentGrant} />
          </div>
        ) : null}
      </section>
    </>
  );
}

function ProfilePermissions({
  action,
  busy,
  checkedAt,
  current,
  notice,
  profileId,
}: FormProps & { checkedAt: number; current: Grant; notice: string | null; profileId: string }) {
  const now = useExpiryClock(checkedAt, [null, current.expiresAt, current.attemptExpiresAt]);
  const status = verificationStatus(current, now);
  const [selected, setSelected] = useState<Grant["scopes"]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const capture = selected.includes("chapter_capture");
  const proposal: Grant["scopes"] = ["child_session", ...selected];
  const { canEdit, canSubmit, confirm } = profilePermissions(current, proposal, now);
  const reference = grantReference(current);
  const warning = useId();

  return (
    <>
      <p role="status">{statusText[status]}</p>
      <h4>Current permissions</h4>
      <ul>
        <li>Join a StoryTime session: {status === "verified" ? "Allowed" : "Off"}</li>
        {mediaPermissions.map(({ scope, label }) => (
          <li key={scope}>
            {label}: {status === "verified" && current.scopes.includes(scope) ? "Allowed" : "Off"}
          </li>
        ))}
      </ul>
      {status === "pending" ? (
        <>
          <h4>Proposed permissions awaiting verification</h4>
          <ul>
            {current.scopes.includes("child_session") ? <li>Join a StoryTime session</li> : null}
            {mediaPermissions
              .filter(({ scope }) => current.scopes.includes(scope))
              .map(({ scope, label }) => (
                <li key={scope}>{label}</li>
              ))}
          </ul>
          <p>Refresh status to check the verification outcome.</p>
        </>
      ) : canEdit && !notice ? (
        <p>Review and accept the current notices to change permissions.</p>
      ) : canEdit && notice ? (
        <details>
          <summary>Manage permissions</summary>
          <SetupForm
            action={action}
            busy={busy}
            operation="profile_permissions"
            button="Start guardian verification"
            submitDisabled={!canSubmit || (confirm && !confirmed)}
          >
            <legend>Proposed permissions</legend>
            <input type="hidden" name="profileId" value={profileId} />
            <input type="hidden" name="notice" value={notice} />
            {reference ? (
              <>
                <input type="hidden" name="grantId" value={reference.grantId} />
                <input type="hidden" name="expectedVersion" value={reference.expectedVersion} />
              </>
            ) : null}
            <label className="family-check">
              <input type="checkbox" name="guardian" required /> I am the child’s parent or legal
              guardian and give permission to join StoryTime sessions.
            </label>
            <p>
              Choose each additional permission you want in the new grant. Processing and private
              replay each require recording permission.
            </p>
            {mediaPermissions.map(({ scope, label }) => (
              <label className="family-check" key={scope}>
                <input
                  type="checkbox"
                  name={scope}
                  checked={selected.includes(scope)}
                  disabled={scope !== "chapter_capture" && !capture}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setSelected((previous) =>
                      checked
                        ? [...previous, scope]
                        : scope === "chapter_capture"
                          ? []
                          : previous.filter((item) => item !== scope),
                    );
                    setConfirmed(false);
                  }}
                />
                {label}
              </label>
            ))}
            {confirm ? (
              <>
                <p id={warning} role="status">
                  Changing permissions immediately ends the previous permission. The proposed
                  permissions stay off until guardian verification succeeds.
                </p>
                <label className="family-check">
                  <input
                    type="checkbox"
                    name="confirm"
                    required
                    checked={confirmed}
                    onChange={(event) => setConfirmed(event.target.checked)}
                    aria-describedby={warning}
                  />{" "}
                  I understand and want to replace the previous permission.
                </label>
              </>
            ) : null}
            {!canSubmit ? (
              <p>Choose a different set of permissions to start verification.</p>
            ) : null}
          </SetupForm>
        </details>
      ) : null}
    </>
  );
}

function EligibilityForm({ action, busy }: FormProps) {
  return (
    <SetupForm action={action} busy={busy} operation="eligibility" button="Save eligibility check">
      <legend>Where the child lives and their age range</legend>
      <label htmlFor="family-country">Country code</label>
      <input
        id="family-country"
        name="jurisdiction"
        autoComplete="off"
        autoCapitalize="characters"
        maxLength={2}
        pattern="[A-Z]{2}"
        aria-describedby="family-country-help"
        required
      />
      <p id="family-country-help">Enter two capital letters, such as US.</p>
      <label htmlFor="family-age">Age range</label>
      <select id="family-age" name="ageBand" defaultValue="" required>
        <option value="" disabled>
          Choose an age range
        </option>
        <option value="6-8">6–8 years</option>
        <option value="9-10">9–10 years</option>
      </select>
    </SetupForm>
  );
}

function NameForm({
  action,
  busy,
  reference,
  refresh,
  result,
}: FormProps & {
  reference: NonNullable<ReturnType<typeof grantReference>>;
  refresh: () => void;
  result: Result | null;
}) {
  const [draft, dispatch] = useReducer(updateActivationDraft, emptyActivationDraft);
  const requestId = useRef<string | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const details = useId();
  const attemptId = requestId.current;

  const seenResult = useRef(result);
  useEffect(() => {
    if (seenResult.current === result) return;
    seenResult.current = result;
    if (!result) return;
    dispatch({ type: "settled" });
    // A failed command may hide a committed save behind a lost response. Re-read authority
    // before offering another name submission.
    if (!result.ok) refreshRef.current();
  }, [result]);

  const wasEditing = useRef(draft.editing);
  useEffect(() => {
    if (wasEditing.current && !draft.editing) toggle.current?.focus();
    wasEditing.current = draft.editing;
  }, [draft.editing]);

  // While a name is being drafted, check authoritative consent again on focus, on return to the
  // tab, and on a bounded interval. Cleanup removes every listener and timer on close/unmount.
  useEffect(() => {
    if (!draft.editing) return;
    let lastRefreshAt = Date.now();
    const refreshIfDue = (minimumGap: number) => {
      if (busyRef.current || document.visibilityState !== "visible") return;
      const current = Date.now();
      if (current - lastRefreshAt < minimumGap) return;
      lastRefreshAt = current;
      refreshRef.current();
    };
    const onFocus = () => refreshIfDue(focusedRefreshThrottleMs);
    const onVisibility = () => refreshIfDue(focusedRefreshThrottleMs);
    const timer = window.setInterval(() => refreshIfDue(0), activeFormRefreshMs);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [draft.editing]);

  return (
    <div>
      <button
        ref={toggle}
        type="button"
        disabled={busy}
        aria-expanded={draft.editing}
        aria-controls={details}
        onClick={() => {
          if (draft.editing) {
            dispatch({ type: "close" });
            return;
          }
          requestId.current ??= crypto.randomUUID();
          refreshRef.current();
          dispatch({ type: "open" });
        }}
      >
        {draft.editing ? "Cancel profile" : "Add child profile"}
      </button>
      <div id={details}>
        {draft.editing && attemptId ? (
          <SetupForm action={action} busy={busy} operation="activate" button="Save child profile">
            <input type="hidden" name="grantId" value={reference.grantId} />
            <input type="hidden" name="expectedVersion" value={reference.expectedVersion} />
            <input type="hidden" name="requestId" value={attemptId} />
            <label htmlFor="family-display-name">Child’s display name</label>
            <input
              id="family-display-name"
              name="displayName"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={40}
              value={draft.name}
              onChange={(event) => dispatch({ type: "name", value: event.target.value })}
              required
            />
          </SetupForm>
        ) : null}
      </div>
    </div>
  );
}

function Withdrawal({
  action,
  busy,
  consent,
  profileId,
}: FormProps & { consent: GrantRead; profileId?: string }) {
  const grant = consent.ok ? consent.value : undefined;
  const reference = grantReference(grant);
  if (grant?.status !== "VERIFIED" || !reference) return null;
  return (
    <WithdrawalForm
      key={`${reference.grantId}-${reference.expectedVersion}`}
      action={action}
      busy={busy}
      reference={reference}
      profileId={profileId}
    />
  );
}

function WithdrawalForm({
  action,
  busy,
  reference,
  profileId,
}: FormProps & { reference: NonNullable<ReturnType<typeof grantReference>>; profileId?: string }) {
  const [confirming, setConfirming] = useState(false);
  const details = useId();
  return (
    <div>
      <button
        type="button"
        className="family-secondary"
        aria-expanded={confirming}
        aria-controls={details}
        disabled={busy}
        onClick={() => setConfirming(!confirming)}
      >
        {confirming ? "Cancel withdrawal" : "Withdraw consent"}
      </button>
      <div id={details}>
        {confirming ? (
          <SetupForm action={action} busy={busy} operation="withdraw" button="Confirm withdrawal">
            <legend>Withdraw guardian consent</legend>
            <input type="hidden" name="grantId" value={reference.grantId} />
            <input type="hidden" name="expectedVersion" value={reference.expectedVersion} />
            {profileId ? <input type="hidden" name="profileId" value={profileId} /> : null}
            <label className="family-check">
              <input type="checkbox" name="confirm" required /> I want to withdraw this guardian
              consent.
            </label>
          </SetupForm>
        ) : null}
      </div>
    </div>
  );
}

function useExpiryClock(checkedAt: number, [slot, grant, attempt]: (number | null | undefined)[]) {
  const [now, setNow] = useState(checkedAt);
  useEffect(() => {
    const deadlines = [slot, grant, attempt].filter(
      (time): time is number => time != null && time > checkedAt,
    );
    const started = performance.now();
    const update = () => {
      window.clearTimeout(timer);
      const current = Math.max(Date.now(), checkedAt + performance.now() - started);
      setNow((previous) => Math.max(previous, current));
      const next = Math.min(...deadlines.filter((deadline) => deadline > current));
      if (Number.isFinite(next)) {
        timer = window.setTimeout(update, Math.min(next - current, 2_147_483_647));
      }
    };
    let timer = window.setTimeout(update, 0);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [checkedAt, slot, grant, attempt]);
  return Math.max(now, checkedAt);
}
