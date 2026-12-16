"use client";

import { useClerk, useReverification } from "@clerk/nextjs";
import { isReverificationCancelledError } from "@clerk/nextjs/errors";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { sameSession } from "./model";
import {
  readProfileDeletionOptions,
  readProfileDeletionStatus,
  submitProfileDeletion,
} from "./profile-deletion-actions";
import { distinguishingSuffix } from "./profile-deletion-model";
import type {
  ProfileDeletionFailure,
  ProfileDeletionOptions,
  ProfileDeletionPayload,
  ProfileDeletionReceipt,
  ProfileDeletionResult,
  ProfileDeletionStatus,
} from "./profile-deletion-model";

const messages: Record<ProfileDeletionFailure, string> = {
  account_changed: "Your adult account changed. Reload family setup to continue.",
  cancelled: "Adult verification was cancelled.",
  denied: "This adult account can’t remove that child profile.",
  invalid: "The removal request was invalid. Reopen the confirmation to try again.",
  locked: "Return to adult mode to manage child profile removal.",
  rate_limited: "Too many verification attempts. Wait a moment and try again.",
  recent_auth: "Recent adult verification is required. Try again to verify.",
  unavailable: "Child profile removal is temporarily unavailable. Try again.",
  uncertain:
    "We couldn’t confirm the request. Try again to check the same profile’s removal status.",
};
const statusText = {
  quarantined: "Removal requested. Access to the profile and its replays is blocked.",
  partial: "Some data is still awaiting removal. Access remains blocked.",
};
const updatedDate = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

export type PendingRemoval = ProfileDeletionPayload & { familyId: string };

export function ProfileDeletion({
  sessionId,
  onRemoved,
  uncertain,
  setUncertain,
  removedProfiles,
}: {
  sessionId: string;
  onRemoved: (profiles: readonly string[]) => void;
  uncertain: PendingRemoval[];
  setUncertain: Dispatch<SetStateAction<PendingRemoval[]>>;
  removedProfiles: readonly string[];
}) {
  const clerk = useClerk();
  const router = useRouter();
  const verify = useReverification((attempt: () => Promise<Submission>) => attempt());
  const id = useId();
  const control = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const openedBy = useRef<HTMLButtonElement | null>(null);
  const focusOnClose = useRef(false);
  const loadVersion = useRef(0);
  const requestInFlight = useRef(false);
  const acknowledged = useRef(new Map<string, ProfileDeletionReceipt>());
  const retries = useRef(new Map<string, ProfileDeletionPayload>());
  const [checking, setChecking] = useState<string>();
  const checkFocus = useRef<string | undefined>(undefined);
  const [options, setOptions] = useState<ProfileDeletionOptions>();
  const [loadFailure, setLoadFailure] = useState<ProfileDeletionFailure>();
  const [actionFailure, setActionFailure] = useState<ProfileDeletionFailure>();
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [selection, setSelection] = useState<ProfileDeletionPayload>();
  const visible = options?.profiles.filter(
    ({ profileId }) =>
      !removedProfiles.includes(profileId) &&
      !uncertain.some((item) => item.profileId === profileId),
  );
  const selected = visible?.find(({ profileId }) => profileId === selection?.profileId);
  const confirming = Boolean(selected);

  const loadOptions = useCallback(
    async (recheck?: PendingRemoval) => {
      const element = control.current;
      const current = () => element?.isConnected && sameSession(sessionId, clerk.session?.id);
      if (!current()) return;
      const version = ++loadVersion.current;
      setLoading(true);
      setLoadFailure(undefined);
      const reply = await readProfileDeletionOptions(sessionId).catch(
        () => ({ ok: false, reason: "unavailable" }) as const,
      );
      if (!current() || version !== loadVersion.current) return;
      setLoading(false);
      if (!reply.ok) {
        if (!recheck) setOptions(undefined);
        setLoadFailure(reply.reason);
        setSelection(undefined);
        return;
      }

      const receipts = [...reply.value.receipts];
      const profiles = reply.value.profiles.filter((profile) => {
        const known = acknowledged.current.get(profile.profileId);
        if (!known) return true;
        // Keep the checked receipt if a refresh still returns the pre-quarantine profile.
        if (known.familyId === profile.familyId) receipts.push(known);
        return false;
      });
      for (const receipt of receipts) {
        acknowledged.current.set(receipt.profileId, receipt);
        retries.current.delete(receipt.profileId);
      }
      // Only a fresh, authorized listing following an empty status can reopen a request.
      const active =
        recheck &&
        profiles.some(
          (row) => row.profileId === recheck.profileId && row.familyId === recheck.familyId,
        );
      if (active)
        retries.current.set(recheck.profileId, {
          profileId: recheck.profileId,
          requestId: recheck.requestId,
        });
      setUncertain((previous) =>
        previous.filter(
          (item) =>
            !(active && item.profileId === recheck.profileId) &&
            !receipts.some((receipt) => receipt.profileId === item.profileId),
        ),
      );
      onRemoved(receipts.map(({ profileId }) => profileId));
      setOptions({ profiles, receipts });
      setSelection((previous) =>
        profiles.some(({ profileId }) => profileId === previous?.profileId) ? previous : undefined,
      );
    },
    [clerk, onRemoved, sessionId, setUncertain],
  );

  useEffect(() => {
    void loadOptions();
  }, [loadOptions]);

  useLayoutEffect(() => {
    if (confirming) cancel.current?.focus();
    else if (focusOnClose.current) {
      focusOnClose.current = false;
      if (openedBy.current?.isConnected) openedBy.current.focus();
      else heading.current?.focus();
    }
  }, [confirming]);

  useLayoutEffect(() => {
    if (actionFailure && !pending && confirming) submitButton.current?.focus();
  }, [actionFailure, confirming, pending]);

  useLayoutEffect(() => {
    if (!checkFocus.current || checking || pending || loading) return;
    const button = Array.from(
      control.current?.querySelectorAll<HTMLButtonElement>("[data-check]") ?? [],
    ).find((item) => item.dataset.check === checkFocus.current);
    checkFocus.current = undefined;
    (button ?? heading.current)?.focus();
  }, [checking, pending, loading]);

  async function checkStatus(target: PendingRemoval) {
    const element = control.current;
    const current = () => element?.isConnected && sameSession(sessionId, clerk.session?.id);
    if (!current() || checking || loading) return;
    const { profileId, familyId } = target;
    checkFocus.current = profileId;
    setChecking(profileId);
    setActionFailure(undefined);
    const result = await readProfileDeletionStatus(sessionId, profileId).catch(
      () => ({ ok: false, reason: "uncertain" }) as const,
    );
    if (!current()) return;
    if (result.ok && result.value) {
      confirmRemoval({ profileId, familyId, ...result.value });
    } else if (result.ok) {
      await loadOptions(target);
    } else if (result.reason !== "uncertain" && result.reason !== "unavailable") {
      setActionFailure(result.reason);
    }
    if (current()) setChecking(undefined);
  }

  async function submit() {
    if (!selection || !selected || checking || loading || requestInFlight.current) return;
    const element = control.current;
    const current = () => element?.isConnected && sameSession(sessionId, clerk.session?.id);
    if (!current()) return;
    requestInFlight.current = true;
    setPending(true);
    setActionFailure(undefined);
    let outcome: Submission;
    let attempts = 0;
    let needsVerification = false;
    let sent = false;
    try {
      outcome = (await verify(async () => {
        if (!current()) return { ok: false, reason: "account_changed" };
        const first = attempts++ === 0;
        if (!first) {
          if (!needsVerification) return { ok: false, reason: "recent_auth" };
          needsVerification = false;
          if (!(await clerk.session?.getToken({ skipCache: true }).catch(() => null))) {
            return { ok: false, reason: "recent_auth" };
          }
          if (!current()) return { ok: false, reason: "account_changed" };
        }
        sent = true;
        const result = await submitProfileDeletion(sessionId, selection, first);
        needsVerification = first && !result.ok && result.reason === "recent_auth";
        return result;
      })) ?? { ok: false, reason: "cancelled" };
    } catch (error) {
      outcome = {
        ok: false,
        reason: isReverificationCancelledError(error)
          ? "cancelled"
          : sent
            ? "uncertain"
            : "unavailable",
      };
    }
    requestInFlight.current = false;
    if (element?.isConnected) setPending(false);
    if (!current()) return;
    if (!outcome.ok && outcome.reason === "uncertain") {
      const target = { ...selection, familyId: selected.familyId };
      setUncertain((previous) => [...previous, target]);
      setSelection(undefined);
      await checkStatus(target);
    } else if (outcome.ok) {
      confirmRemoval({
        profileId: selected.profileId,
        familyId: selected.familyId,
        ...outcome.value,
      });
    } else {
      setActionFailure(outcome.reason);
      if (outcome.reason === "denied") {
        focusOnClose.current = true;
        setSelection(undefined);
        void loadOptions();
      } else if (outcome.reason === "account_changed" || outcome.reason === "locked") {
        focusOnClose.current = true;
        setSelection(undefined);
        setOptions(undefined);
        router.refresh();
      }
    }
  }

  function confirmRemoval(receipt: ProfileDeletionReceipt) {
    acknowledged.current.set(receipt.profileId, receipt);
    retries.current.delete(receipt.profileId);
    setUncertain((previous) => previous.filter((item) => item.profileId !== receipt.profileId));
    onRemoved([receipt.profileId]);
    setOptions(
      (previous) =>
        previous && {
          profiles: previous.profiles.filter(({ profileId }) => profileId !== receipt.profileId),
          receipts: [
            ...previous.receipts.filter(({ profileId }) => profileId !== receipt.profileId),
            receipt,
          ],
        },
    );
    focusOnClose.current = confirming;
    setSelection(undefined);
    router.refresh();
    void loadOptions();
  }

  const allRows = [...(visible ?? []), ...(options?.receipts ?? []), ...uncertain];
  const profileIds = allRows.map(({ profileId }) => profileId);
  const familyIds = allRows.map(({ familyId }) => familyId);
  const reloadRequired = loadFailure === "account_changed" || actionFailure === "account_changed";
  const context = (row: { familyId: string; profileId: string }) =>
    `Family ${distinguishingSuffix(row.familyId, familyIds)} · Profile ${distinguishingSuffix(row.profileId, profileIds)}`;

  return (
    <section ref={control} className="family-panel family-profile-removal" aria-labelledby={id}>
      <h2 id={id} ref={heading} tabIndex={-1}>
        Child profile removal
      </h2>
      <p role="status">
        {pending
          ? "Verifying and requesting profile removal…"
          : loading
            ? "Checking child profile removal…"
            : ""}
      </p>
      {loadFailure ? <p role="alert">{messages[loadFailure]}</p> : null}
      {actionFailure ? <p role="alert">{messages[actionFailure]}</p> : null}
      {uncertain.map((target) => (
        <div key={target.profileId}>
          <p>{context(target)}</p>
          <p role="status" id={id + target.profileId}>
            {checking === target.profileId ? "Checking removal status…" : messages.uncertain}
          </p>
          <button
            type="button"
            data-check={target.profileId}
            aria-describedby={id + target.profileId}
            disabled={Boolean(checking) || pending || confirming || loading || reloadRequired}
            onClick={() => void checkStatus(target)}
          >
            Try again
          </button>
        </div>
      ))}
      {!loading && visible?.length === 0 && !uncertain.length ? (
        <p>No child profiles are available to remove.</p>
      ) : null}
      {visible?.length ? (
        <ul className="family-profile-list">
          {visible.map((profile) => {
            const description = `${profile.role === "owner" ? "Owner" : "Assigned guardian"} · ${context(profile)}`;
            const targetLabel = `${profile.displayName} · ${description}`;
            return (
              <li key={profile.profileId}>
                <h3>{profile.displayName}</h3>
                <p>{description}</p>
                <button
                  type="button"
                  className="family-secondary"
                  aria-label={`Review removal for ${targetLabel}`}
                  hidden={selected?.profileId === profile.profileId}
                  disabled={confirming || pending || loading || Boolean(checking)}
                  onClick={(event) => {
                    openedBy.current = event.currentTarget;
                    setActionFailure(undefined);
                    setSelection(
                      retries.current.get(profile.profileId) ?? {
                        profileId: profile.profileId,
                        requestId: crypto.randomUUID(),
                      },
                    );
                  }}
                >
                  Review removal
                </button>
                {selected?.profileId === profile.profileId ? (
                  <div
                    className="profile-removal-confirmation"
                    role="group"
                    aria-labelledby={id + "-target"}
                  >
                    <h4 id={id + "-target"}>Remove {targetLabel}</h4>
                    <p id={id + "-details"}>
                      When the request is accepted, this child profile and its replays will become
                      inaccessible and any active calls for this profile will end. StoryTime will
                      start removing its data. Other child profiles stay available.
                    </p>
                    <div className="family-actions">
                      <button
                        type="button"
                        ref={cancel}
                        className="family-secondary"
                        disabled={pending}
                        onClick={() => {
                          focusOnClose.current = true;
                          setSelection(undefined);
                          setActionFailure(undefined);
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        ref={submitButton}
                        type="button"
                        aria-describedby={id + "-details"}
                        disabled={pending || loading}
                        onClick={() => void submit()}
                      >
                        {pending
                          ? "Requesting removal…"
                          : actionFailure
                            ? "Try again"
                            : "Verify and request removal"}
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <div aria-live="polite">
        {options?.receipts.length ? (
          <>
            <h3>Removal requests</h3>
            <ul className="family-profile-list">
              {options.receipts.map((receipt) => (
                <li key={receipt.profileId}>
                  <p>{context(receipt)}</p>
                  <p>{statusText[receipt.status]}</p>
                  <p>
                    Updated{" "}
                    <time dateTime={new Date(receipt.updatedAt).toISOString()}>
                      {updatedDate.format(receipt.updatedAt)} UTC
                    </time>
                  </p>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
      {reloadRequired ? (
        <a href="/app/family">Reload family setup</a>
      ) : (
        <button
          type="button"
          className="family-secondary"
          disabled={loading || pending || confirming || Boolean(checking)}
          onClick={() => {
            setActionFailure(undefined);
            void loadOptions();
            router.refresh();
          }}
        >
          {loadFailure ? "Retry loading removal status" : "Refresh removal status"}
        </button>
      )}
    </section>
  );
}

type Submission = ProfileDeletionResult<ProfileDeletionStatus>;
