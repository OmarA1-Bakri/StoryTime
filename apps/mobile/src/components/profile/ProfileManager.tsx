import { useAuth } from "@clerk/expo";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { Link } from "expo-router";
import { useState } from "react";
import { useChildModeHandoffPending } from "../../lib/AuthRouter";
import { isCurrentSetupAdult, type FamilyId, type ProfileId } from "../../lib/profileSetup";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { AdultReverificationProvider } from "./AdultReverification";
import { FirstProfileSetup, ProfileConsent, SlotWithdrawal } from "./ConsentSetup";
import { Invitations } from "./Invitations";
import { PrivacyExport } from "./PrivacyExport";
import { ProfileDeletion } from "./ProfileDeletion";
import { SetupCard, SetupQueryBoundary, SetupStatus, useSetupCommand } from "./SetupControls";

type Profile = {
  _id: ProfileId;
  familyId?: FamilyId;
  displayName: string;
  ageBand: "6-8" | "9-10" | "11-12";
};

const currentAdult = makeFunctionReference<
  "query",
  Record<string, never>,
  { authSubject?: string } | null
>("users:getCurrent");
const ensureAdult = makeFunctionReference<"mutation", Record<string, never>, string>(
  "users:ensureCurrentAdult",
);
const listFamilies = makeFunctionReference<"query", Record<string, never>, { _id: FamilyId }[]>(
  "families:listMine",
);
const createFamily = makeFunctionReference<"mutation", { creationRequestId: string }, FamilyId>(
  "families:createMine",
);
const listProfiles = makeFunctionReference<"query", Record<string, never>, Profile[]>(
  "profiles:listMine",
);

export function ProfileManager({ privacyOnly = false }: { privacyOnly?: boolean } = {}) {
  const { isLoaded, isSignedIn, userId, sessionId } = useAuth({ treatPendingAsSignedOut: true });
  const convex = useConvexAuth();
  const handoffPending = useChildModeHandoffPending();
  if (privacyOnly && handoffPending) return null;
  if (!isLoaded || convex.isLoading) return <SetupStatus>Checking adult sign-in…</SetupStatus>;
  if (!isSignedIn || !userId || !sessionId) {
    return (
      <SetupCard>
        <SetupStatus>
          {privacyOnly
            ? "Sign in as an adult to request a family privacy export."
            : "Sign in as an adult to set up your family."}
        </SetupStatus>
        <Link href="/(auth)/onboarding" asChild>
          <Button>Adult sign in</Button>
        </Link>
      </SetupCard>
    );
  }
  if (!convex.isAuthenticated)
    return <SetupStatus>StoryTime could not verify your adult sign-in.</SetupStatus>;

  const session = JSON.stringify([userId, sessionId]);
  const setup = (
    <SetupQueryBoundary
      key={session}
      message={
        privacyOnly
          ? "StoryTime could not load your families for privacy exports."
          : "StoryTime could not load your family setup."
      }
    >
      <AdultFamilySetup
        subject={userId}
        privacySession={privacyOnly ? session : undefined}
        showProfileRemoval={!privacyOnly && !handoffPending}
      />
    </SetupQueryBoundary>
  );
  return privacyOnly ? (
    setup
  ) : (
    <AdultReverificationProvider>
      {setup}
      <Link href="/(adult)/settings" asChild>
        <Button tone="secondary">Settings</Button>
      </Link>
    </AdultReverificationProvider>
  );
}

function AdultFamilySetup({
  subject,
  privacySession,
  showProfileRemoval,
}: {
  subject: string;
  privacySession?: string;
  showProfileRemoval: boolean;
}) {
  const adult = useQuery(currentAdult, {});
  if (adult === undefined || (adult && !isCurrentSetupAdult(subject, adult))) {
    return <SetupStatus>Checking the active adult account…</SetupStatus>;
  }
  if (!adult) return <AdultAccountRetry />;
  return (
    <>
      {privacySession ? null : <Invitations />}
      {showProfileRemoval ? <ProfileDeletion subject={subject} /> : null}
      <SetupQueryBoundary message="StoryTime could not load your families.">
        <FamilySelector privacySession={privacySession} />
      </SetupQueryBoundary>
    </>
  );
}

function AdultAccountRetry() {
  const ensure = useMutation(ensureAdult);
  const command = useSetupCommand();
  return (
    <SetupCard>
      <SetupStatus>StoryTime could not find an active adult account for this sign-in.</SetupStatus>
      {command.status.kind === "error" ? <SetupStatus>{command.status.message}</SetupStatus> : null}
      <Button
        loading={command.status.kind === "saving"}
        onPress={() => void command.run(() => ensure({}))}
      >
        Check adult account again
      </Button>
    </SetupCard>
  );
}

function FamilySelector({ privacySession }: { privacySession?: string }) {
  const families = useQuery(listFamilies, {});
  const [selected, select] = useState<FamilyId>();
  if (families === undefined) return <SetupStatus>Loading your families…</SetupStatus>;
  const index = selected ? families.findIndex(({ _id }) => _id === selected) : -1;
  if (selected && index >= 0) {
    if (privacySession) {
      return (
        <SetupCard key={selected}>
          <Text variant="label" accessibilityRole="header">
            Family {index + 1}
          </Text>
          <SetupQueryBoundary message="StoryTime could not check your privacy export status.">
            <AdultReverificationProvider>
              <PrivacyExport familyId={selected} session={privacySession} />
            </AdultReverificationProvider>
          </SetupQueryBoundary>
          <Button tone="secondary" onPress={() => select(undefined)}>
            Back to your families
          </Button>
        </SetupCard>
      );
    }
    return (
      <SelectedFamily
        key={selected}
        familyId={selected}
        title={`Family ${index + 1}`}
        leave={() => select(undefined)}
      />
    );
  }

  return (
    <SetupCard>
      <Text variant="label">Your families</Text>
      {selected ? (
        <SetupStatus>This family is unavailable. Choose an active family to continue.</SetupStatus>
      ) : null}
      {families.length === 0 ? (
        <Text>
          {privacySession
            ? "Privacy exports are available to family owners. You don’t own a family yet."
            : "Create a family to get started."}
        </Text>
      ) : null}
      {families.map(({ _id }, position) => (
        <Button key={_id} tone="secondary" onPress={() => select(_id)}>
          Family {position + 1}
        </Button>
      ))}
      {privacySession ? null : <CreateFamily onCreated={select} />}
    </SetupCard>
  );
}

function CreateFamily({ onCreated }: { onCreated: (familyId: FamilyId) => void }) {
  const [confirming, setConfirming] = useState(false);
  const create = useMutation(createFamily);
  const command = useSetupCommand();
  if (!confirming) return <Button onPress={() => setConfirming(true)}>Create a family</Button>;
  const saving = command.status.kind === "saving";
  const submitted = command.status.kind === "done";
  return (
    <>
      <Text>A new family will be linked to your adult account.</Text>
      {command.status.kind === "error" ? <SetupStatus>{command.status.message}</SetupStatus> : null}
      <Button
        loading={saving}
        disabled={submitted}
        loadingLabel="Creating family…"
        onPress={() =>
          void command.run((creationRequestId) => create({ creationRequestId }), onCreated)
        }
      >
        {submitted ? "Loading family…" : "Confirm family creation"}
      </Button>
      <Button
        tone="secondary"
        disabled={saving || submitted}
        onPress={() => {
          command.reset();
          setConfirming(false);
        }}
      >
        Cancel family creation
      </Button>
    </>
  );
}

function SelectedFamily({
  familyId,
  title,
  leave,
}: {
  familyId: FamilyId;
  title: string;
  leave: () => void;
}) {
  const profiles = useQuery(listProfiles, {});
  const visible = profiles?.filter((profile) => profile.familyId === familyId);
  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        {title}
      </Text>
      <Text variant="label" accessibilityRole="header">
        Child profiles
      </Text>
      {visible === undefined ? <SetupStatus>Loading child profiles…</SetupStatus> : null}
      {visible?.length === 0 ? (
        <>
          <Text>This family has no child profiles yet.</Text>
          <SetupQueryBoundary message="StoryTime could not load eligibility and parental verification for this family.">
            <FirstProfileSetup familyId={familyId} />
          </SetupQueryBoundary>
        </>
      ) : null}
      {visible?.map((profile) => (
        <SetupCard key={profile._id}>
          <Text variant="label">{profile.displayName}</Text>
          <Text>Age range {profile.ageBand}</Text>
          <SetupQueryBoundary message="StoryTime could not check parental consent for this profile.">
            <ProfileConsent familyId={familyId} profileId={profile._id} />
          </SetupQueryBoundary>
          <Invitations profile={{ familyId, profileId: profile._id }} />
        </SetupCard>
      ))}
      {visible === undefined ? null : (
        <SetupQueryBoundary message="StoryTime could not check unfinished parental verification for this family.">
          <SlotWithdrawal familyId={familyId} profileCount={visible.length} />
        </SetupQueryBoundary>
      )}
      <Button tone="secondary" onPress={leave}>
        Back to your families
      </Button>
    </SetupCard>
  );
}
