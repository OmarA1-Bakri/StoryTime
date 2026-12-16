import { useMutation, useQuery } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { Link } from "expo-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { AdultReverificationError } from "../../lib/adultReverification";
import {
  createRenewalCommand,
  profileMediaPermissions,
  profilePermissions,
  proposeRenewalScopes,
  renewalAvailability,
  renewalCommand,
  renewalErrorMessage,
  renewalFailureMessage,
  renewalFingerprint,
  renewalIntent,
  renewalNoticeKey,
  renewalScopeLabel,
  renewalStatus,
  selectedMediaScopes,
  togglePermission,
  type BeginRenewalArgs,
  type ProfileMediaScope,
  type RenewalArgs,
  type RenewalIntent,
  type RenewalScope,
  type RenewalTicket,
} from "../../lib/profileRenewal";
import type { Consent, FamilyId, NoticeVersions, ProfileId } from "../../lib/profileSetup";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { useAdultReverification } from "./AdultReverification";
import { SetupStatus } from "./SetupControls";

type ProofRequest = { recentAuthProof?: string };

const noticeVersions = makeFunctionReference<"query", Record<string, never>, NoticeVersions>(
  "consentOps:noticeVersions",
);
const noticeReceipt = makeFunctionReference<
  "query",
  Record<string, never>,
  { acceptedAt: number } | null
>("consentOps:getCurrent");
const currentConsent = makeFunctionReference<
  "query",
  { familyId: FamilyId; profileId: ProfileId },
  Consent
>("consentOps:current");
const beginConsent = makeFunctionReference<"mutation", BeginRenewalArgs & ProofRequest, Consent>(
  "consentOps:begin",
);
const renewConsent = makeFunctionReference<"mutation", RenewalArgs & ProofRequest, Consent>(
  "consentOps:renew",
);

type RunStatus = { kind: "idle" | "saving" | "done" } | { kind: "error"; message: string };

function useExpiryClock(consent: Consent | undefined) {
  const [revision, update] = useState(0);
  const now = Date.now();
  const nextExpiry = [consent?.expiresAt, consent?.attemptExpiresAt]
    .filter((expiry): expiry is number => typeof expiry === "number" && expiry > now)
    .sort((a, b) => a - b)[0];

  useEffect(() => {
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") update((value) => value + 1);
    });
    return () => appState.remove();
  }, []);

  useEffect(() => {
    if (nextExpiry === undefined) return;
    const delay = Math.min(Math.max(nextExpiry - Date.now(), 0), 2_147_483_647);
    const timer = setTimeout(() => update((value) => value + 1), delay);
    return () => clearTimeout(timer);
  }, [nextExpiry, revision]);

  return now;
}

export function ProfileRenewal({
  familyId,
  profileId,
  consent: suppliedConsent,
  now: suppliedNow,
}: {
  familyId: FamilyId;
  profileId: ProfileId;
  consent?: Consent;
  now?: number;
}) {
  const queriedConsent = useQuery(
    currentConsent,
    suppliedConsent ? "skip" : { familyId, profileId },
  );
  const ownNow = useExpiryClock(suppliedConsent ?? queriedConsent);
  const notices = useQuery(noticeVersions, {});
  const receipt = useQuery(noticeReceipt, {});
  const consent = suppliedConsent ?? queriedConsent;
  const now = suppliedNow ?? ownNow;
  if (!consent) return <SetupStatus>Checking profile permissions…</SetupStatus>;
  return (
    <RenewalContent
      key={JSON.stringify([
        consent.grantId,
        consent.version,
        consent.status,
        consent.expiresAt,
        consent.attemptExpiresAt ?? null,
        consent.scopes,
      ])}
      familyId={familyId}
      profileId={profileId}
      consent={consent}
      notices={notices}
      receipt={receipt}
      now={now}
    />
  );
}

function RenewalContent({
  familyId,
  profileId,
  consent,
  notices,
  receipt,
  now,
}: {
  familyId: FamilyId;
  profileId: ProfileId;
  consent: Consent;
  notices: NoticeVersions | undefined;
  receipt: { acceptedAt: number } | null | undefined;
  now: number;
}) {
  const begin = useMutation(beginConsent);
  const renew = useMutation(renewConsent);
  const reverification = useAdultReverification();
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<ProfileMediaScope[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [noticeKey, setNoticeKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string>();
  const [runStatus, setRunStatus] = useState<RunStatus>({ kind: "idle" });
  const [command] = useState(() =>
    createRenewalCommand(
      () =>
        `renew_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`,
    ),
  );
  const activeTicket = useRef<RenewalTicket | null>(null);

  useLayoutEffect(
    () => () => {
      activeTicket.current = null;
      command.cancel();
    },
    [command],
  );

  const status = renewalStatus(consent, now);
  const availability = renewalAvailability(notices, receipt);
  const proposal = proposeRenewalScopes(selected) ?? (["child_session"] as RenewalScope[]);
  const permissions = profilePermissions(consent, proposal, now);
  const capture = selected.includes("chapter_capture");
  const busy = runStatus.kind === "saving";
  const submitted = runStatus.kind === "done";
  const errorMessage = localError ?? (runStatus.kind === "error" ? runStatus.message : undefined);

  function clearCommand() {
    activeTicket.current = null;
    command.cancel();
    setLocalError(undefined);
    if (runStatus.kind !== "saving") setRunStatus({ kind: "idle" });
  }

  function beginEditing() {
    setSelected(selectedMediaScopes(consent));
    setConfirmed(false);
    setNoticeKey(notices ? renewalNoticeKey(notices) : null);
    clearCommand();
    setEditing(true);
  }

  function cancelEditing() {
    command.cancel();
    setEditing(false);
    setConfirmed(false);
    setLocalError(undefined);
    setRunStatus({ kind: "idle" });
  }

  function choose(scope: ProfileMediaScope) {
    if (busy || submitted) return;
    setSelected((previous) => togglePermission(previous, scope));
    setConfirmed(false);
    clearCommand();
  }

  function confirmSupersession() {
    if (busy || submitted) return;
    setConfirmed((value) => !value);
    clearCommand();
  }

  async function run(intent: RenewalIntent, ticket: RenewalTicket) {
    setLocalError(undefined);
    setRunStatus({ kind: "saving" });
    activeTicket.current = ticket;
    const canContinue = () => activeTicket.current === ticket;
    try {
      const next = renewalCommand(intent, ticket.requestId);
      if (next.operation === "renew") {
        await reverification.runWithProof(
          { action: "consentOps:renew", payload: next.args },
          (recentAuthProof) => {
            if (!canContinue()) throw new AdultReverificationError("cancelled");
            return renew({ ...next.args, recentAuthProof });
          },
        );
      } else {
        await reverification.runWithProof(
          { action: "consentOps:begin", payload: next.args },
          (recentAuthProof) => {
            if (!canContinue()) throw new AdultReverificationError("cancelled");
            return begin({ ...next.args, recentAuthProof });
          },
        );
      }
      if (command.finish(ticket, true)) setRunStatus({ kind: "done" });
    } catch (error) {
      if (command.finish(ticket, false)) {
        setRunStatus({
          kind: "error",
          message:
            error instanceof AdultReverificationError ? error.message : renewalErrorMessage(error),
        });
      }
    } finally {
      if (activeTicket.current === ticket) activeTicket.current = null;
    }
  }

  async function startVerification() {
    if (!notices || availability !== "ready" || receipt === undefined) {
      setLocalError(
        renewalFailureMessage(
          availability === "update_required" ? "update_required" : "notices_required",
        ),
      );
      return;
    }
    if (renewalNoticeKey(notices) !== noticeKey) {
      setLocalError("The notices have changed. Review the current notices before continuing.");
      setConfirmed(false);
      setEditing(false);
      return;
    }
    const result = renewalIntent({
      familyId,
      profileId,
      notices,
      consent,
      selected,
      noticesAccepted: Boolean(receipt),
      confirmed,
      now: Date.now(),
    });
    if (!result.ok) {
      setLocalError(renewalFailureMessage(result.reason));
      return;
    }
    const ticket = command.start(renewalFingerprint(result.intent));
    if (!ticket) return;
    await run(result.intent, ticket);
  }

  return (
    <>
      <Text variant="label" accessibilityRole="header">
        Current permissions
      </Text>
      <Text>
        {renewalScopeLabel("child_session")}: {status === "verified" ? "Allowed" : "Off"}
      </Text>
      {profileMediaPermissions.map(({ scope }) => (
        <Text key={scope}>
          {renewalScopeLabel(scope)}:{" "}
          {status === "verified" && consent.scopes.includes(scope) ? "Allowed" : "Off"}
        </Text>
      ))}

      {status === "pending" ? (
        <>
          <Text variant="label" accessibilityRole="header">
            Proposed permissions awaiting verification
          </Text>
          {(
            [
              "child_session",
              ...profileMediaPermissions.map(({ scope }) => scope),
            ] as RenewalScope[]
          )
            .filter((scope) => consent.scopes.includes(scope))
            .map((scope) => (
              <Text key={scope}>{renewalScopeLabel(scope)}</Text>
            ))}
          <Text>
            When guardian verification finishes, this screen updates. You can leave and return
            later.
          </Text>
        </>
      ) : null}

      {errorMessage ? <Text accessibilityRole="alert">{errorMessage}</Text> : null}

      {permissions.canEdit ? (
        availability === "loading" ? (
          <SetupStatus>Checking current notices…</SetupStatus>
        ) : availability === "update_required" ? (
          <Text accessibilityRole="alert">
            Update StoryTime to review the current notices and change permissions.
          </Text>
        ) : availability === "notices_required" ? (
          <>
            <Text accessibilityRole="alert">
              Review and accept the current adult notices before changing permissions.
            </Text>
            <Link href="/(auth)/protected-gate" asChild>
              <Button>Review adult notices</Button>
            </Link>
          </>
        ) : !editing ? (
          <Button onPress={beginEditing}>
            {status === "verified" ? "Change permissions" : "Start guardian verification"}
          </Button>
        ) : (
          <>
            <Text variant="label" accessibilityRole="header">
              Proposed permissions
            </Text>
            <Text>
              {renewalScopeLabel("child_session")} is required for every profile. Additional
              permissions start only after guardian verification succeeds.
            </Text>
            {profileMediaPermissions.map(({ scope, label }) => {
              const checked = selected.includes(scope);
              const requiresCapture = scope !== "chapter_capture" && !capture;
              return (
                <Button
                  key={scope}
                  accessibilityRole="checkbox"
                  accessibilityState={{
                    checked,
                    disabled: busy || submitted || requiresCapture,
                  }}
                  tone={checked ? "primary" : "secondary"}
                  disabled={busy || submitted || requiresCapture}
                  onPress={() => choose(scope)}
                >
                  {requiresCapture ? `${label} (requires recording)` : label}
                </Button>
              );
            })}

            {permissions.confirm ? (
              <>
                <SetupStatus>
                  Changing permissions immediately ends the previous permission. The proposed
                  permissions stay off until guardian verification succeeds.
                </SetupStatus>
                <Button
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: confirmed, disabled: busy || submitted }}
                  tone={confirmed ? "primary" : "secondary"}
                  disabled={busy || submitted}
                  onPress={confirmSupersession}
                >
                  I understand and want to replace the previous permission.
                </Button>
              </>
            ) : null}

            {!permissions.canSubmit ? (
              <Text>Choose a different set of permissions to start verification.</Text>
            ) : permissions.confirm && !confirmed ? (
              <Text>Confirm the replacement above to continue.</Text>
            ) : null}

            {submitted ? <SetupStatus>Checking the new consent status…</SetupStatus> : null}

            <Button
              loading={busy}
              loadingLabel="Starting guardian verification…"
              disabled={!permissions.canSubmit || (permissions.confirm && !confirmed) || submitted}
              onPress={() => void startVerification()}
            >
              {submitted
                ? "Checking verification status…"
                : runStatus.kind === "error"
                  ? "Retry guardian verification"
                  : "Start guardian verification"}
            </Button>
            <Button tone="secondary" disabled={busy || submitted} onPress={cancelEditing}>
              Cancel permission change
            </Button>
          </>
        )
      ) : null}
    </>
  );
}
