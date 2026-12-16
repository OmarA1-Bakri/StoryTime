import { useConvex, useMutation, useQuery } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { Link } from "expo-router";
import { useEffect, useState } from "react";
import { AppState } from "react-native";
import {
  AdultReverificationError,
  recoverCommittedActivation,
  type ActivateFirstPayload,
  type ActivationStatusArgs,
} from "../../lib/adultReverification";
import { renewalStatus, type RenewalStatus } from "../../lib/profileRenewal";
import {
  currentGrant,
  displayNameMaxLength,
  firstProfileScopes,
  normalizeDisplayName,
  setupStep,
  slotWithdrawal,
  verificationKey,
  withdrawalKey,
  type AgeBand,
  type Consent,
  type FamilyId,
  type NoticeVersions,
  type ProfileId,
} from "../../lib/profileSetup";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { useAdultReverification } from "./AdultReverification";
import { ProfileRenewal } from "./ProfileRenewal";
import {
  SetupCard,
  SetupField,
  SetupQueryBoundary,
  SetupStatus,
  useSetupCommand,
} from "./SetupControls";

type Slot = { expiresAt: number };
type Target = { familyId: FamilyId; profileId?: ProfileId };
type Grant = NonNullable<ReturnType<typeof currentGrant>>;
type VersionedRequest = Grant & { requestId: string };
type ProofRequest = { recentAuthProof?: string };

const noticeVersions = makeFunctionReference<"query", Record<string, never>, NoticeVersions>(
  "consentOps:noticeVersions",
);
const noticeReceipt = makeFunctionReference<
  "query",
  Record<string, never>,
  { acceptedAt: number } | null
>("consentOps:getCurrent");
const currentSlot = makeFunctionReference<"query", { familyId: FamilyId }, Slot | null>(
  "childSlots:current",
);
const beginSlot = makeFunctionReference<
  "mutation",
  { familyId: FamilyId; jurisdiction: string; ageBand: AgeBand },
  Slot
>("childSlots:begin");
const currentConsent = makeFunctionReference<"query", Target, Consent>("consentOps:current");
const beginConsent = makeFunctionReference<
  "mutation",
  Target & NoticeVersions & { scopes: Consent["scopes"]; requestId: string } & ProofRequest,
  Consent
>("consentOps:begin");
const withdrawConsent = makeFunctionReference<
  "mutation",
  Target & VersionedRequest & ProofRequest,
  Consent
>("consentOps:withdraw");
const activateFirst = makeFunctionReference<
  "mutation",
  ActivateFirstPayload & ProofRequest,
  { profileId: ProfileId }
>("profiles:activateFirst");
const activationStatus = makeFunctionReference<
  "query",
  ActivationStatusArgs,
  { profileId: ProfileId } | null
>("profiles:activationStatus");

function useExpiryClock(slot?: Slot | null, consent?: Consent) {
  const [revision, update] = useState(0);
  const now = Date.now();
  const nextExpiry = [slot?.expiresAt, consent?.expiresAt, consent?.attemptExpiresAt]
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

export function FirstProfileSetup({ familyId }: { familyId: FamilyId }) {
  const slot = useQuery(currentSlot, { familyId });
  const consent = useQuery(currentConsent, slot ? { familyId } : "skip");
  const now = useExpiryClock(slot, consent);
  return (
    <SetupQueryBoundary message="StoryTime could not check the current notices. Try again to continue setup.">
      <FirstProfileSteps familyId={familyId} slot={slot} consent={consent} now={now} />
    </SetupQueryBoundary>
  );
}

/**
 * Withdrawal of an unfinished provisional verification, rendered beside the family's profiles
 * instead of inside the first-profile-only flow. A family that already has a child profile, stale
 * notices or an unavailable verification provider must still be able to end the verified grant.
 */
export function SlotWithdrawal({
  familyId,
  profileCount,
}: {
  familyId: FamilyId;
  profileCount: number;
}) {
  const slot = useQuery(currentSlot, { familyId });
  const consent = useQuery(currentConsent, slot ? { familyId } : "skip");
  const now = useExpiryClock(slot, consent);
  const withdrawal = slotWithdrawal({ profileCount, slot, consent, now });
  if (withdrawal.kind === "loading" || withdrawal.kind === "hidden") return null;
  if (withdrawal.kind === "withdrawn") {
    return (
      <SetupStatus>Parental consent for the unfinished child profile was withdrawn.</SetupStatus>
    );
  }
  if (!consent) return null;
  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Unfinished parental verification
      </Text>
      <SetupStatus>
        {withdrawal.hasProfiles
          ? "Parental consent is verified for an unfinished child profile. This family already has a child profile."
          : "Parental consent is verified and no child profile has been created yet."}
      </SetupStatus>
      <Text>You can withdraw this consent without creating or changing a child profile.</Text>
      <Withdrawal
        key={withdrawalKey(familyId, withdrawal.grant)}
        target={{ familyId }}
        consent={consent}
      />
    </SetupCard>
  );
}

function FirstProfileSteps({
  familyId,
  slot,
  consent,
  now,
}: {
  familyId: FamilyId;
  slot: Slot | null | undefined;
  consent: Consent | undefined;
  now: number;
}) {
  const notices = useQuery(noticeVersions, {});
  const receipt = useQuery(noticeReceipt, {});
  const step = setupStep({ notices, receipt, slot, consent, now });
  switch (step.kind) {
    case "loading":
      return <SetupStatus>Checking family setup…</SetupStatus>;
    case "update_required":
      return (
        <SetupStatus>
          Update StoryTime to review the current notices and continue setup.
        </SetupStatus>
      );
    case "notices_required":
      return (
        <>
          <SetupStatus>
            Review the current adult notices before starting parental verification.
          </SetupStatus>
          <Link href="/(auth)/protected-gate" asChild>
            <Button>Review adult notices</Button>
          </Link>
        </>
      );
    case "eligibility":
      return (
        <Eligibility key={slot?.expiresAt ?? "new"} familyId={familyId} expired={step.expired} />
      );
    case "pending":
      return (
        <>
          <SetupStatus>Parental verification is pending.</SetupStatus>
          <Text>
            Return to this family to check again. Leaving setup keeps the attempt open until it
            expires.
          </Text>
        </>
      );
    case "start_verification":
      return notices && slot && consent ? (
        <VerificationStart
          key={verificationKey(familyId, slot, notices, consent, step.status)}
          familyId={familyId}
          notices={notices}
          slot={slot}
          status={step.status}
        />
      ) : null;
    case "activate":
      return slot && consent ? (
        <Activation
          key={JSON.stringify([
            slot.expiresAt,
            notices,
            step.grant.grantId,
            step.grant.expectedVersion,
          ])}
          familyId={familyId}
          grant={step.grant}
          expiresAt={Math.min(slot.expiresAt, consent.expiresAt ?? Infinity)}
        />
      ) : null;
  }
}

function Eligibility({ familyId, expired }: { familyId: FamilyId; expired: boolean }) {
  const begin = useMutation(beginSlot);
  const command = useSetupCommand();
  const [jurisdiction, setJurisdiction] = useState("");
  const [ageBand, setAgeBand] = useState<AgeBand>();
  const saving = command.status.kind === "saving";
  const submitted = command.status.kind === "done";
  return (
    <>
      <Text variant="label">Eligibility</Text>
      <Text>
        {expired
          ? "This eligibility check expired. Start a new check to continue."
          : "Enter the country code and age range. Unfinished checks expire."}
      </Text>
      <SetupField
        accessibilityLabel="Two-letter country code"
        placeholder="Country code, e.g. US"
        value={jurisdiction}
        maxLength={2}
        autoCapitalize="characters"
        autoCorrect={false}
        editable={!saving && !submitted}
        onChangeText={(value) => {
          setJurisdiction(value.toUpperCase());
          command.reset();
        }}
      />
      {(["6-8", "9-10"] as const).map((age) => (
        <Button
          key={age}
          accessibilityRole="radio"
          accessibilityState={{ checked: ageBand === age }}
          tone={ageBand === age ? "primary" : "secondary"}
          disabled={saving || submitted}
          onPress={() => {
            setAgeBand(age);
            command.reset();
          }}
        >
          Ages {age}
        </Button>
      ))}
      {command.status.kind === "error" ? <SetupStatus>{command.status.message}</SetupStatus> : null}
      <Button
        disabled={!/^[A-Z]{2}$/.test(jurisdiction) || !ageBand || submitted}
        loading={saving}
        loadingLabel="Checking eligibility…"
        onPress={() => {
          if (ageBand) void command.run(() => begin({ familyId, jurisdiction, ageBand }));
        }}
      >
        {submitted ? "Loading next step…" : "Continue to parental verification"}
      </Button>
    </>
  );
}

function VerificationStart({
  familyId,
  notices,
  slot,
  status,
}: {
  familyId: FamilyId;
  notices: NoticeVersions;
  slot: Slot;
  status: Consent["status"] | "ATTEMPT_EXPIRED";
}) {
  const begin = useMutation(beginConsent);
  const reverification = useAdultReverification();
  const command = useSetupCommand();
  const submitted = command.status.kind === "done";
  const description =
    status === "ATTEMPT_EXPIRED"
      ? "The verification attempt expired. You can start a new attempt."
      : status === "NOT_STARTED"
        ? "A parent or guardian must complete parental verification before adding a child profile."
        : `${consentStatus[status]} Start a new verification attempt to continue.`;
  return (
    <>
      <Text variant="label">Parental verification</Text>
      <SetupStatus>{description}</SetupStatus>
      {command.status.kind === "error" ? <SetupStatus>{command.status.message}</SetupStatus> : null}
      <Button
        disabled={submitted}
        loading={command.status.kind === "saving"}
        loadingLabel="Starting verification…"
        onPress={() => {
          if (Date.now() >= slot.expiresAt) return;
          void command.run(async (requestId, canContinue) => {
            const args = {
              familyId,
              ...notices,
              scopes: [...firstProfileScopes],
              requestId,
            };
            return reverification.runWithProof(
              { action: "consentOps:begin", payload: args },
              (recentAuthProof) => {
                if (!canContinue()) throw new AdultReverificationError("cancelled");
                return begin({ ...args, recentAuthProof });
              },
            );
          });
        }}
      >
        {submitted ? "Checking verification status…" : "Start parental verification"}
      </Button>
    </>
  );
}

function Activation({
  familyId,
  grant,
  expiresAt,
}: {
  familyId: FamilyId;
  grant: Grant;
  expiresAt: number;
}) {
  const activate = useMutation(activateFirst);
  const reverification = useAdultReverification();
  const convex = useConvex();
  const command = useSetupCommand();
  const [displayName, setDisplayName] = useState("");
  const name = normalizeDisplayName(displayName);
  const saving = command.status.kind === "saving";
  const submitted = command.status.kind === "done";
  return (
    <>
      <Text variant="label">Create the first child profile</Text>
      <SetupStatus>Parental consent is verified.</SetupStatus>
      <SetupField
        accessibilityLabel="Child display name"
        placeholder="Child display name"
        autoComplete="off"
        autoCorrect={false}
        maxLength={displayNameMaxLength}
        value={displayName}
        editable={!saving && !submitted}
        onChangeText={(value) => {
          setDisplayName(value);
          command.reset();
        }}
      />
      {displayName && !name ? (
        <SetupStatus>Enter a name of 1–40 characters without control characters.</SetupStatus>
      ) : null}
      {command.status.kind === "error" ? <SetupStatus>{command.status.message}</SetupStatus> : null}
      <Button
        loading={saving}
        loadingLabel="Creating profile…"
        disabled={!name || submitted}
        onPress={() => {
          if (Date.now() >= expiresAt || !name) return;
          void command.run(
            async (requestId, canContinue) => {
              const args: ActivateFirstPayload = {
                familyId,
                ...grant,
                requestId,
                displayName: name,
              };
              let sent = false;
              try {
                return await reverification.runWithProof(
                  { action: "profiles:activateFirst", payload: args },
                  (recentAuthProof) => {
                    if (!canContinue()) throw new AdultReverificationError("cancelled");
                    sent = true;
                    return activate({ ...args, recentAuthProof });
                  },
                );
              } catch (error) {
                // A lost response may hide a committed activation. Resolve the original request
                // through the content-free status query before this name could be sent again.
                if (sent) {
                  const recovery = await recoverCommittedActivation({
                    error,
                    command: args,
                    readStatus: (statusArgs) => convex.query(activationStatus, statusArgs),
                  });
                  if (recovery.kind === "recovered") return { profileId: recovery.profileId };
                }
                throw error;
              }
            },
            () => setDisplayName(""),
          );
        }}
      >
        {submitted ? "Loading child profile…" : "Create child profile"}
      </Button>
    </>
  );
}

const consentStatus: Record<Consent["status"], string> = {
  NOT_STARTED: "Parental verification has not started.",
  PENDING: "Parental verification is pending.",
  VERIFIED: "Consent needs to be verified again.",
  REJECTED: "Parental verification was unsuccessful.",
  EXPIRED: "Parental consent has expired.",
  REVOKED: "Parental consent was withdrawn.",
  SUPERSEDED: "Parental consent needs to be updated.",
};

const renewalStatusMessage: Record<RenewalStatus, string> = {
  not_started: consentStatus.NOT_STARTED,
  pending: consentStatus.PENDING,
  verified: "Parental consent is verified.",
  rejected: consentStatus.REJECTED,
  superseded: consentStatus.SUPERSEDED,
  expired: consentStatus.EXPIRED,
  withdrawn: consentStatus.REVOKED,
  unavailable: consentStatus.VERIFIED,
};

export function ProfileConsent({
  familyId,
  profileId,
}: {
  familyId: FamilyId;
  profileId: ProfileId;
}) {
  const target = { familyId, profileId };
  const consent = useQuery(currentConsent, target);
  const now = useExpiryClock(null, consent);
  if (!consent) return <SetupStatus>Checking parental consent…</SetupStatus>;
  const message = renewalStatusMessage[renewalStatus(consent, now)];
  return (
    <>
      <SetupStatus>{message}</SetupStatus>
      <ProfileRenewal familyId={familyId} profileId={profileId} consent={consent} now={now} />
      {consent.status === "VERIFIED" ? <Withdrawal target={target} consent={consent} /> : null}
    </>
  );
}

function Withdrawal({ target, consent }: { target: Target; consent: Consent }) {
  const grant = currentGrant(consent);
  return grant ? (
    <WithdrawalConfirmation
      key={withdrawalKey(target.familyId, grant)}
      target={target}
      grant={grant}
    />
  ) : null;
}

function WithdrawalConfirmation({ target, grant }: { target: Target; grant: Grant }) {
  const [confirming, setConfirming] = useState(false);
  const withdraw = useMutation(withdrawConsent);
  const reverification = useAdultReverification();
  const command = useSetupCommand();
  if (!confirming)
    return (
      <Button tone="danger" onPress={() => setConfirming(true)}>
        Withdraw parental consent
      </Button>
    );
  const saving = command.status.kind === "saving";
  const submitted = command.status.kind === "done";
  return (
    <>
      <Text>
        {target.profileId
          ? "Withdrawing consent removes authorization for this child to join StoryTime sessions."
          : "Withdrawing consent ends this unfinished verification. Existing child profiles are unchanged."}
      </Text>
      {command.status.kind === "error" ? <SetupStatus>{command.status.message}</SetupStatus> : null}
      <Button
        tone="danger"
        disabled={submitted}
        loading={saving}
        loadingLabel="Withdrawing consent…"
        onPress={() =>
          void command.run(async (requestId, canContinue) => {
            const args = { ...target, ...grant, requestId };
            return reverification.runWithProof(
              { action: "consentOps:withdraw", payload: args },
              (recentAuthProof) => {
                if (!canContinue()) throw new AdultReverificationError("cancelled");
                return withdraw({ ...args, recentAuthProof });
              },
            );
          })
        }
      >
        {submitted ? "Checking consent status…" : "Confirm withdrawal"}
      </Button>
      <Button
        tone="secondary"
        disabled={saving || submitted}
        onPress={() => {
          command.reset();
          setConfirming(false);
        }}
      >
        Cancel withdrawal
      </Button>
    </>
  );
}
