"use client";

import { useClerk, useReverification } from "@clerk/nextjs";
import { isReverificationCancelledError } from "@clerk/nextjs/errors";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { handoffEvent, handoffGeneration, handoffKey, pendingHandoff } from "../child-mode/pending";
import {
  manageInvitation,
  prepareInvitationIdentity,
  readDelegatedInvitationProfiles,
  readInvitationIdentity,
  readProfileInvitations,
  recoverInvitationManagement,
  respondToInvitation,
} from "./invitation-actions";
import { invitationCode, invitationId, memberRemovalAction } from "./invitation-model";
import type {
  DelegatedProfiles,
  InvitationCommand,
  InvitationDecision,
  InvitationFailure,
  InvitationManagement,
  InvitationProfileView,
  InvitationResult,
  InvitationScope,
} from "./invitation-model";

const date = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
const messages: Partial<Record<InvitationFailure["reason"], string>> = {
  denied: "This adult account doesn’t have access to perform this action.",
  child_mode_locked: "Return to adult mode to use invitations.",
  adult_not_registered: "Set up your adult ID to use invitations without creating a family.",
  account_changed: "Your adult session changed. Reload Family setup to continue.",
  invalid: "Check the code or adult ID and try again. Codes work only for the invited adult.",
  invitation_expired: "This invitation expired. Ask the family owner for a new code.",
  invitation_terminal: "This invitation has already been used or closed.",
  invitation_unavailable: "This invitation is unavailable. Check with the adult who prepared it.",
  invitation_already_pending:
    "This adult already has a pending invitation. Refresh invitations to manage it.",
  invitee_unavailable:
    "This adult ID can’t be invited to this profile. Check it with the adult you want to invite.",
  stale: "The selected record changed. Review the updated list before trying again.",
  verification_cancelled: "Adult verification was cancelled. You can try again.",
  recent_auth: "StoryTime couldn’t confirm recent adult verification. Try again.",
  uncertain:
    "StoryTime couldn’t confirm whether this change was saved. Check the original request status.",
};

function errorMessage(result: InvitationFailure) {
  if (result.reason === "rate_limited")
    return `Too many verification attempts. Try again in ${result.retryAfterSeconds ?? 60} seconds.`;
  return messages[result.reason] ?? "Invitations are temporarily unavailable. Try again.";
}

function failureNotice(result: InvitationFailure) {
  return <p role="alert">{errorMessage(result)}</p>;
}

function unavailable(): InvitationFailure {
  return { ok: false, reason: "unavailable" };
}

// The adult layout independently checks the server child-mode lock. Invalidate drafts and pending
// responses as soon as this tab observes a handoff or goes into the background.
export function FamilyInvitations(props: {
  sessionId: string;
  familyId?: string;
  profiles: { id: string; displayName: string }[];
  hiddenProfiles?: readonly string[];
}) {
  const [boundary, setBoundary] = useState({ visible: true, revision: 0 });
  const { sessionId } = props;
  useLayoutEffect(() => {
    const update = () =>
      setBoundary((current) => ({
        visible: document.visibilityState === "visible" && !pendingHandoff(sessionId),
        revision: current.revision + 1,
      }));
    const hide = () =>
      setBoundary((current) => ({ visible: false, revision: current.revision + 1 }));
    const storage = (event: StorageEvent) => {
      if (event.key === null || event.key === handoffKey(sessionId)) update();
    };
    if (document.visibilityState !== "visible" || pendingHandoff(sessionId)) hide();
    window.addEventListener(handoffEvent, update);
    window.addEventListener("storage", storage);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener(handoffEvent, update);
      window.removeEventListener("storage", storage);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [sessionId]);
  if (!boundary.visible) return null;
  return <InvitationWorkspace key={`${sessionId}:${boundary.revision}`} {...props} />;
}

function InvitationWorkspace({
  sessionId,
  familyId,
  profiles,
  hiddenProfiles = [],
}: Parameters<typeof FamilyInvitations>[0]) {
  const [selected, setSelected] = useState<string>();
  const [delegated, setDelegated] = useState<InvitationResult<DelegatedProfiles> | null>(null);
  const delegatedRequest = useRef(0);
  const session = useCurrentInvitationSession(sessionId);
  const loadDelegated = async () => {
    const current = session.track();
    if (!current()) return;
    const request = ++delegatedRequest.current;
    const result = await readDelegatedInvitationProfiles(sessionId).catch(unavailable);
    if (current() && request === delegatedRequest.current) setDelegated(result);
  };
  const initialLoad = useRef(loadDelegated);
  useEffect(() => {
    void initialLoad.current();
  }, []);
  const owned = familyId
    ? profiles.map(({ id, displayName }) => ({ familyId, profileId: id, displayName }))
    : [];
  const managed = [
    ...owned,
    ...(delegated?.ok
      ? delegated.value.profiles.filter(
          (profile) => !owned.some((item) => item.profileId === profile.profileId),
        )
      : []),
  ].filter(({ profileId }) => !hiddenProfiles.includes(profileId));
  const profile = managed.find(({ profileId }) => profileId === selected) ?? managed[0];
  const heading = useId();
  const selectId = useId();
  return (
    <section className="family-panel family-invitations" aria-labelledby={heading}>
      <h2 id={heading}>Private invitations</h2>
      <InvitationRecipient sessionId={sessionId} />
      {delegated && !delegated.ok && delegated.reason === "unavailable" ? (
        <button type="button" className="family-secondary" onClick={() => void loadDelegated()}>
          Retry delegated profiles
        </button>
      ) : null}
      {delegated?.ok && delegated.value.truncated ? (
        <p>Showing a limited set of delegated profiles.</p>
      ) : null}
      {profile ? (
        <>
          <div className="family-form">
            <label htmlFor={selectId}>Child profile for invitations</label>{" "}
            <select
              id={selectId}
              value={profile.profileId}
              onChange={(event) => setSelected(event.target.value)}
            >
              {managed.map(({ profileId, displayName }) => (
                <option key={profileId} value={profileId}>
                  {displayName}
                </option>
              ))}
            </select>
          </div>
          <InvitationManager
            key={`${profile.familyId}:${profile.profileId}`}
            sessionId={sessionId}
            scope={{ familyId: profile.familyId, profileId: profile.profileId }}
            displayName={profile.displayName}
            refreshScopes={loadDelegated}
          />
        </>
      ) : null}
    </section>
  );
}

function useCurrentInvitationSession(sessionId: string) {
  const clerk = useClerk();
  const lifetime = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    lifetime.current = Symbol();
    return () => {
      lifetime.current = null;
    };
  }, []);
  const track = () => {
    const observed = lifetime.current;
    const handoff = handoffGeneration(sessionId);
    return () =>
      observed !== null &&
      observed === lifetime.current &&
      clerk.session?.id === sessionId &&
      document.visibilityState === "visible" &&
      handoffGeneration(sessionId) === handoff &&
      !pendingHandoff(sessionId);
  };
  return { track, refreshSession: () => clerk.session?.getToken({ skipCache: true }) };
}

function InvitationRecipient({ sessionId }: { sessionId: string }) {
  const [identity, setIdentity] = useState<InvitationResult<{ userId: string }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const [result, setResult] = useState<InvitationResult<"accepted" | "declined"> | null>(null);
  const running = useRef(false);
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const session = useCurrentInvitationSession(sessionId);
  const read = async (register = false) => {
    if (running.current) return;
    const current = session.track();
    if (!current()) return;
    running.current = true;
    setBusy(true);
    setIdentity(null);
    setCode("");
    setResult(null);
    const next = await (
      register ? prepareInvitationIdentity(sessionId) : readInvitationIdentity(sessionId)
    ).catch(unavailable);
    if (current()) {
      running.current = false;
      setIdentity(next);
      setBusy(false);
    }
  };
  const initialRead = useRef(read);
  useEffect(() => {
    void initialRead.current();
    return () => {
      running.current = false;
    };
  }, []);

  async function respond(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const button = (event.nativeEvent as SubmitEvent).submitter;
    const decision: InvitationDecision =
      button instanceof HTMLButtonElement && button.value === "decline" ? "decline" : "accept";
    if (running.current || !identity?.ok) return;
    const current = session.track();
    if (!current()) return;
    const checked = invitationCode.safeParse(code);
    if (!checked.success) {
      setResult({ ok: false, reason: "invalid" });
      input.current?.focus();
      return;
    }
    running.current = true;
    setBusy(true);
    setResult(null);
    const next = await respondToInvitation(sessionId, decision, checked.data).catch(unavailable);
    if (!current()) return;
    running.current = false;
    setBusy(false);
    setResult(next);
    if (next.ok || next.reason !== "unavailable") setCode("");
    if (
      !next.ok &&
      ["child_mode_locked", "account_changed", "adult_not_registered"].includes(next.reason)
    )
      setIdentity(next);
  }

  return (
    <div>
      <h3>Use a private invitation</h3>
      {identity === null ? (
        <p role="status">Checking your StoryTime adult ID…</p>
      ) : !identity.ok ? (
        <>
          {failureNotice(identity)}
          <button
            type="button"
            onClick={() => void read(identity.reason === "adult_not_registered")}
          >
            {identity.reason === "adult_not_registered" ? "Set up my adult ID" : "Retry adult ID"}
          </button>
        </>
      ) : (
        <>
          <p>Share your StoryTime adult ID privately with the family owner.</p>
          <p className="family-invitation-id">
            <strong>Your adult ID</strong> <code>{identity.value.userId}</code>
          </p>
          <form className="family-form" onSubmit={respond}>
            <fieldset disabled={busy}>
              <legend>Join as an approved adult</legend>
              <label htmlFor={inputId}>Private invitation code</label>
              <input
                id={inputId}
                ref={input}
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                  setResult(null);
                }}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={128}
                required
              />
              <div className="family-actions">
                <button type="submit" value="accept">
                  Accept invitation
                </button>
                <button type="submit" value="decline" className="family-secondary">
                  Decline invitation
                </button>
                {code ? (
                  <button
                    type="button"
                    className="family-secondary"
                    onClick={() => {
                      input.current?.focus();
                      setCode("");
                      setResult(null);
                    }}
                  >
                    Clear code
                  </button>
                ) : null}
              </div>
            </fieldset>
          </form>
          {busy ? <p role="status">Saving your response…</p> : null}
          {result?.ok ? (
            <p role="status">
              {result.value === "accepted"
                ? "Invitation accepted. Your approved-adult access was saved."
                : "Invitation declined."}
            </p>
          ) : result ? (
            failureNotice(result)
          ) : null}
        </>
      )}
    </div>
  );
}

type Pending = InvitationProfileView["pending"][number];
type PendingCommand = {
  item: Pending;
  action: "invitations:revokeInvitation" | "invitations:resendInvitation";
};
type PreparedCode = { code: string; expiresAt: number; invitationId: string };
type RemovalCommand = Extract<InvitationCommand, { action: typeof memberRemovalAction }>;

function InvitationManager({
  sessionId,
  scope,
  displayName,
  refreshScopes,
}: {
  sessionId: string;
  scope: InvitationScope;
  displayName: string;
  refreshScopes: () => Promise<void>;
}) {
  const [view, setView] = useState<InvitationResult<InvitationProfileView> | null>(null);
  const [busy, setBusy] = useState(false);
  const [adult, setAdult] = useState("");
  const [confirmation, setConfirmation] = useState<PendingCommand | null>(null);
  const [removal, setRemoval] = useState<RemovalCommand | null>(null);
  const [uncertain, setUncertain] = useState<InvitationCommand | null>(null);
  const [outcome, setOutcome] = useState<InvitationFailure | string | null>(null);
  const [prepared, setPrepared] = useState<PreparedCode | null>(null);
  const [clock, setClock] = useState(0);
  const working = useRef(false);
  const session = useCurrentInvitationSession(sessionId);
  const verify = useReverification((attempt: () => Promise<InvitationManagement>) => attempt());
  const adultId = useId();
  const codeId = useId();
  const codeField = useRef<HTMLInputElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const confirmationButton = useRef<HTMLButtonElement>(null);
  const removalButton = useRef<HTMLButtonElement>(null);
  const removalTrigger = useRef<HTMLButtonElement>(null);
  const actionNotice = useRef<HTMLDivElement>(null);
  const focusAfterRemoval = useRef(false);
  const removalMessageId = useId();
  const confirming = Boolean(confirmation || removal);

  const update = async () => readProfileInvitations(sessionId, scope).catch(unavailable);
  async function load(refreshScope = false) {
    if (working.current) return;
    const current = session.track();
    if (!current()) return;
    working.current = true;
    setBusy(true);
    setPrepared(null);
    setConfirmation(null);
    setRemoval(null);
    const next = await update();
    if (!current()) return;
    working.current = false;
    setClock(Date.now());
    setView(next);
    setBusy(false);
    if (!next.ok) setAdult("");
    if ((!next.ok && next.reason !== "unavailable") || (next.ok && next.value.role !== "owner")) {
      if (uncertain?.action === memberRemovalAction) {
        setUncertain(null);
        setOutcome(null);
      }
    }
    if (refreshScope || (!next.ok && next.reason === "denied")) void refreshScopes();
  }
  const initialLoad = useRef(load);
  useEffect(() => {
    void initialLoad.current();
    return () => {
      working.current = false;
    };
  }, []);
  useEffect(() => {
    if (!view?.ok) return;
    const until = Math.min(
      ...view.value.pending.filter((row) => row.expiresAt > clock).map((row) => row.expiresAt),
    );
    if (!Number.isFinite(until)) return;
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.min(Math.max(0, until - Date.now()), 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [view, clock]);
  useEffect(() => {
    if (prepared) codeField.current?.focus();
  }, [prepared]);
  useEffect(() => {
    if (confirmation) confirmationButton.current?.focus();
  }, [confirmation]);
  useEffect(() => {
    if (removal) removalButton.current?.focus();
  }, [removal]);
  useEffect(() => {
    if (busy || !focusAfterRemoval.current) return;
    focusAfterRemoval.current = false;
    (actionNotice.current ?? refreshButton.current)?.focus();
  }, [busy]);

  async function run(command: InvitationCommand, recover = false) {
    const removing = command.action === memberRemovalAction;
    const recoveringRemoval = removing && uncertain === command;
    if (working.current || (!view?.ok && !recoveringRemoval)) return;
    if (removing && view?.ok && view.value.role !== "owner") return;
    const current = session.track();
    if (!current()) return;
    working.current = true;
    setBusy(true);
    setPrepared(null);
    setOutcome(null);
    let answer: InvitationManagement;
    if (recover) {
      answer = await recoverInvitationManagement(sessionId, scope, command).catch(unavailable);
    } else {
      let attempts = 0;
      try {
        answer = (await verify(async () => {
          if (!current()) return { ok: false, reason: "account_changed" };
          if (attempts >= 2) return { ok: false, reason: "recent_auth" };
          const canPrompt = attempts++ === 0;
          if (!canPrompt && !(await session.refreshSession()))
            return { ok: false, reason: "recent_auth" };
          if (!current()) return { ok: false, reason: "account_changed" };
          return manageInvitation(sessionId, scope, command, canPrompt);
        })) ?? { ok: false, reason: "verification_cancelled" };
      } catch (error) {
        answer = {
          ok: false,
          reason: isReverificationCancelledError(error)
            ? "verification_cancelled"
            : attempts
              ? "uncertain"
              : "unavailable",
        };
      }
    }
    if (!current()) return;

    const next = await update();
    if (!current()) return;
    working.current = false;
    setBusy(false);
    setClock(Date.now());
    setView(next);
    setConfirmation(null);
    setRemoval(null);
    focusAfterRemoval.current = removing;
    if (
      (!next.ok && next.reason !== "unavailable") ||
      (removing && next.ok && next.value.role !== "owner")
    ) {
      setUncertain(null);
      setAdult("");
      void refreshScopes();
      return;
    }
    if (!answer.ok) {
      setOutcome(answer);
      setUncertain(
        answer.reason === "uncertain" ||
          ((recover || recoveringRemoval) &&
            ["unavailable", "recent_auth", "rate_limited", "verification_cancelled"].includes(
              answer.reason,
            ))
          ? command
          : null,
      );
      return;
    }
    if (!answer.value) {
      setUncertain(command);
      setOutcome("No saved change is visible yet. Check again or retry the same request.");
      return;
    }
    setAdult("");
    setUncertain(null);
    const { receipt, code } = answer.value;
    if ("assignmentId" in receipt) {
      setOutcome("Access removed for this profile. Any affected calls are set to end.");
      return;
    }
    if (receipt.status === "revoked") {
      setOutcome("Pending invitation revoked.");
      return;
    }
    const stillPending =
      next.ok &&
      next.value.pending.some(
        (row) => row.invitationId === receipt.invitationId && row.expiresAt > Date.now(),
      );
    if (code && stillPending) {
      setPrepared({ code, expiresAt: receipt.expiresAt, invitationId: receipt.invitationId });
      setOutcome("Private invitation code prepared.");
    } else {
      setOutcome(
        "Invitation saved. Refresh the list and choose Replace code if you still need a code for a pending invitation.",
      );
    }
  }

  const activeCode =
    prepared &&
    prepared.expiresAt > clock &&
    view?.ok &&
    view.value.pending.some((row) => row.invitationId === prepared.invitationId)
      ? prepared
      : null;
  return (
    <div>
      <h3>Manage invitations for this profile</h3>
      <button
        ref={refreshButton}
        type="button"
        className="family-secondary"
        disabled={busy}
        onClick={() => void load(true)}
      >
        Refresh invitations
      </button>
      {busy ? (
        <p role="status">
          {removal || uncertain?.action === memberRemovalAction
            ? "Checking access removal…"
            : view === null
              ? "Loading invitations…"
              : "Checking invitations…"}
        </p>
      ) : null}
      {view && !view.ok ? failureNotice(view) : null}
      {outcome ? (
        <div ref={actionNotice} tabIndex={-1}>
          {typeof outcome === "string" ? <p role="status">{outcome}</p> : failureNotice(outcome)}
        </div>
      ) : null}
      {uncertain ? (
        <div className="family-actions">
          <button
            type="button"
            disabled={busy || (!view?.ok && uncertain.action !== memberRemovalAction)}
            onClick={() => void run(uncertain, true)}
          >
            Check request status
          </button>
          <button
            type="button"
            className="family-secondary"
            disabled={busy || (!view?.ok && uncertain.action !== memberRemovalAction)}
            onClick={() => void run(uncertain)}
          >
            Retry same request
          </button>
        </div>
      ) : null}
      {view?.ok ? (
        <>
          <form
            className="family-form"
            onSubmit={(event) => {
              event.preventDefault();
              const invitee = invitationId.safeParse(adult.trim());
              if (!invitee.success) {
                setOutcome({ ok: false, reason: "invalid" });
                return;
              }
              void run({
                action: "invitations:createInvitation",
                payload: {
                  profileId: scope.profileId,
                  invitedUserId: invitee.data,
                  requestId: crypto.randomUUID(),
                },
              });
            }}
          >
            <fieldset disabled={busy || Boolean(uncertain) || confirming}>
              <legend>Invite an approved adult</legend>
              <label htmlFor={adultId}>Invitee’s StoryTime adult ID</label>
              <input
                id={adultId}
                value={adult}
                onChange={(event) => setAdult(event.target.value)}
                required
                maxLength={128}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
              <p>Access is limited to this profile. The invitation expires in seven days.</p>
              <button type="submit">Prepare private code</button>
            </fieldset>
          </form>
          {activeCode ? (
            <div className="family-form family-private-code">
              <label htmlFor={codeId}>Private code for the invited adult</label>
              <input
                id={codeId}
                ref={codeField}
                readOnly
                value={activeCode.code}
                autoComplete="off"
                spellCheck={false}
                onFocus={(event) => event.target.select()}
              />
              <p>
                Copy and share this code privately with the invited adult. It expires{" "}
                {date.format(activeCode.expiresAt)} UTC.
              </p>
              <button
                type="button"
                className="family-secondary"
                onClick={() => {
                  refreshButton.current?.focus();
                  setPrepared(null);
                }}
              >
                Hide private code
              </button>
            </div>
          ) : null}
          <h4>Pending invitations</h4>
          {view.value.pending.length ? (
            <ul className="family-profile-list">
              {view.value.pending.map((item) => (
                <li key={item.invitationId}>
                  <p className="family-invitation-id">
                    <code>{item.invitedUserId}</code> · Approved adult
                  </p>
                  <p>
                    {item.expiresAt <= clock ? "Expired" : "Pending"} ·{" "}
                    <time dateTime={new Date(item.expiresAt).toISOString()}>
                      {date.format(item.expiresAt)} UTC
                    </time>
                  </p>
                  {confirmation?.item.invitationId === item.invitationId ? (
                    <div>
                      <p>
                        {confirmation.action === "invitations:resendInvitation"
                          ? "Replacement closes the previous code. Share the new code privately."
                          : "Revoking closes this pending invitation."}
                      </p>
                      <div className="family-actions">
                        <button
                          ref={confirmationButton}
                          type="button"
                          disabled={busy || item.expiresAt <= clock}
                          onClick={() =>
                            void run({
                              action: confirmation.action,
                              payload: {
                                invitationId: item.invitationId,
                                expectedVersion: confirmation.item.version,
                                requestId: crypto.randomUUID(),
                              },
                            })
                          }
                        >
                          {confirmation.action === "invitations:resendInvitation"
                            ? "Confirm replacement"
                            : "Confirm revoke"}
                        </button>
                        <button
                          type="button"
                          className="family-secondary"
                          disabled={busy}
                          onClick={() => {
                            refreshButton.current?.focus();
                            setConfirmation(null);
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="family-actions">
                      <button
                        type="button"
                        className="family-secondary"
                        disabled={
                          busy || Boolean(uncertain) || confirming || item.expiresAt <= clock
                        }
                        onClick={() => {
                          setPrepared(null);
                          setConfirmation({ item, action: "invitations:resendInvitation" });
                        }}
                      >
                        Replace code
                      </button>
                      <button
                        type="button"
                        className="family-secondary"
                        disabled={
                          busy || Boolean(uncertain) || confirming || item.expiresAt <= clock
                        }
                        onClick={() => {
                          setPrepared(null);
                          setConfirmation({ item, action: "invitations:revokeInvitation" });
                        }}
                      >
                        Revoke invitation
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p>No pending invitations for this profile.</p>
          )}
          <h4>Recent invitation history</h4>
          {view.value.history.length ? (
            <ul className="family-profile-list">
              {view.value.history.map((item) => (
                <li key={item.invitationId} className="family-invitation-id">
                  <code>{item.invitedUserId}</code> · {item.status} ·{" "}
                  <time dateTime={new Date(item.updatedAt).toISOString()}>
                    {date.format(item.updatedAt)} UTC
                  </time>
                </li>
              ))}
            </ul>
          ) : (
            <p>No recent invitation history.</p>
          )}
          {view.value.role === "owner" ? (
            <>
              <h4>Current approved adults</h4>
              {view.value.adults.length ? (
                <ul className="family-profile-list">
                  {view.value.adults.map((member) => (
                    <li key={member.assignmentId}>
                      <p className="family-invitation-id">
                        <code>{member.userId}</code> · Approved adult
                      </p>
                      <button
                        type="button"
                        className="family-secondary"
                        aria-label={`Remove access for ${member.userId}`}
                        aria-expanded={removal?.payload.assignmentId === member.assignmentId}
                        disabled={
                          busy ||
                          Boolean(uncertain) ||
                          (confirming && removal?.payload.assignmentId !== member.assignmentId)
                        }
                        onClick={(event) => {
                          if (removal) {
                            setRemoval(null);
                            return;
                          }
                          removalTrigger.current = event.currentTarget;
                          setPrepared(null);
                          setOutcome(null);
                          setRemoval({
                            action: memberRemovalAction,
                            payload: {
                              profileId: scope.profileId,
                              memberUserId: member.userId,
                              assignmentId: member.assignmentId,
                              expectedUpdatedAt: member.updatedAt,
                              requestId: crypto.randomUUID(),
                            },
                          });
                        }}
                      >
                        Remove access
                      </button>
                      {removal?.payload.assignmentId === member.assignmentId ? (
                        <div role="group" aria-labelledby={removalMessageId}>
                          <p id={removalMessageId}>
                            Remove <code>{member.userId}</code>’s access to {displayName}?
                          </p>
                          <p>
                            They’ll lose access to this profile’s calls and replays, and any calls
                            affected by the removal will end. Their access to other profiles stays
                            in place.
                          </p>
                          <div className="family-actions">
                            <button
                              type="button"
                              ref={removalButton}
                              className="family-secondary"
                              disabled={busy}
                              onClick={() => {
                                setRemoval(null);
                                removalTrigger.current?.focus();
                              }}
                            >
                              Cancel
                            </button>
                            <button type="button" disabled={busy} onClick={() => void run(removal)}>
                              Confirm removal
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No approved adults have access to this profile.</p>
              )}
            </>
          ) : null}
          {view.value.truncated ? (
            <p>Showing a limited set of invitation and access records.</p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
