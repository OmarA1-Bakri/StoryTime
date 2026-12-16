import { useAuth } from "@clerk/expo";
import { useNetInfo } from "@react-native-community/netinfo";
import { makeFunctionReference } from "convex/server";
import { useConvexAuth, useQuery } from "convex/react";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { isAdultLobbyStatus } from "../../lib/adultLobby";
import { ChildModeHandoffCall } from "../../lib/AuthRouter";
import {
  adultAccess,
  callActions,
  callPresentation,
  callsEntryStep,
  type AdultAccess,
  type AdultId,
  type CallEnvironment,
  type CallId,
  type CallPlatform,
  type CallView,
} from "../../lib/foregroundCalls";
import type { FamilyId, ProfileId } from "../../lib/profileSetup";
import { ChapterEntryPanel } from "../chapter/ChapterEntryPanel";
import { AdultLobbyPanel } from "../lobby/AdultLobbyPanel";
import { SetupQueryBoundary } from "../profile/SetupControls";
import { Button } from "../ui/Button";
import { Screen } from "../ui/Screen";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";
import { CallStatusCard } from "./CallStatusCard";
import { callsPlatform, useForegroundCalls } from "./useForegroundCalls";

type Profile = {
  _id: ProfileId;
  familyId?: FamilyId;
  displayName: string;
  ageBand: string;
};

const listFamilies = makeFunctionReference<"query", Record<string, never>, { _id: FamilyId }[]>(
  "families:listMine",
);
const listProfiles = makeFunctionReference<"query", Record<string, never>, Profile[]>(
  "profiles:listMine",
);

export function CallsJourney() {
  const auth = useAuth({ treatPendingAsSignedOut: true });
  const convex = useConvexAuth();
  const net = useNetInfo();
  const access = adultAccess({
    authLoaded: auth.isLoaded,
    signedIn: auth.isSignedIn,
    sessionId: auth.sessionId,
    convexLoading: convex.isLoading,
    convexAuthenticated: convex.isAuthenticated,
  });
  const { platform, environment } = callsPlatform(Platform.OS, process.env.EXPO_PUBLIC_APP_ENV);

  return (
    <Screen>
      <Text variant="label">Family calls</Text>
      <Text variant="title">A private call for your family</Text>
      <Text>
        Start a foreground call with another trusted adult. This step sets up the call only; it does
        not record audio or video.
      </Text>
      {access.kind === "ready" && auth.userId && auth.sessionId ? (
        <SetupQueryBoundary message="StoryTime could not load your family calls.">
          <CallsJourneyContent
            account={`${auth.userId}:${auth.sessionId}`}
            platform={platform}
            environment={environment}
            online={net.isConnected}
          />
        </SetupQueryBoundary>
      ) : (
        <AccessPanel access={access} />
      )}
    </Screen>
  );
}

function AccessPanel({ access }: { access: AdultAccess }) {
  if (access.kind === "checking") {
    return <Text accessibilityLiveRegion="polite">Checking adult sign-in…</Text>;
  }
  if (access.kind === "unverified") {
    return (
      <>
        <Text accessibilityLiveRegion="assertive">
          StoryTime could not verify your adult sign-in.
        </Text>
        <Link href="/(adult)/dashboard" asChild>
          <Button tone="secondary">Back to adult dashboard</Button>
        </Link>
      </>
    );
  }
  return (
    <>
      <Text>Sign in as an adult to start a family call.</Text>
      <Link href="/(auth)/onboarding" asChild>
        <Button>Adult sign in</Button>
      </Link>
    </>
  );
}

function CallsJourneyContent({
  account,
  platform,
  environment,
  online,
}: {
  account: string;
  platform: CallPlatform | null;
  environment: CallEnvironment;
  online: boolean | null;
}) {
  const palette = useContext(PaletteContext);
  const { coordinator, state } = useForegroundCalls(account);
  const families = useQuery(listFamilies, {});
  const profiles = useQuery(listProfiles, {});
  const [focused, setFocused] = useState(true);
  const [familyId, setFamilyId] = useState<FamilyId>();
  const [profileId, setProfileId] = useState<ProfileId>();
  const [recipientId, setRecipientId] = useState<AdultId>();
  const [now, setNow] = useState(() => Date.now());

  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!state.foreground || state.device.kind !== "ready" || !familyId || !profileId) return;
    void coordinator.loadRecipients({ familyId, profileId });
  }, [coordinator, state.foreground, state.device.kind, familyId, profileId]);

  const view = state.call.kind === "ready" ? state.call.view : null;
  const activeCallId = view?.callId ?? null;
  const latestCallId = useRef<CallId | null>(activeCallId);
  latestCallId.current = activeCallId;

  useEffect(() => {
    if (!state.foreground) return;
    void coordinator.refreshCall(latestCallId.current);
    const timer = setInterval(() => {
      void coordinator.refreshCall(latestCallId.current);
    }, 3_000);
    return () => clearInterval(timer);
  }, [coordinator, state.foreground]);

  useEffect(() => {
    const call = state.call.kind === "ready" ? state.call.view : null;
    if (
      !call ||
      call.role !== "recipient" ||
      !callActions(call, Date.now()).acknowledge ||
      !focused ||
      !state.foreground
    ) {
      coordinator.setIncomingVisible(null);
      return;
    }
    coordinator.setIncomingVisible(call.callId);
    void coordinator.acknowledge(call);
    return () => coordinator.setIncomingVisible(null);
  }, [coordinator, focused, state.foreground, state.call]);

  const step = callsEntryStep({
    access: { kind: "ready" },
    platform,
    online,
    device: state.device,
    recipients: state.recipients,
    hasProfile: Boolean(profileId),
  });
  const visibleProfiles = profiles?.filter((profile) => profile.familyId === familyId);
  const terminal = view ? callPresentation(view, now).terminal : false;
  const canShowSetup = !view || terminal;
  const cancelling = state.command.kind === "running" && state.command.action === "cancel";
  const chapterRunning = view?.status === "ACTIVE" || view?.status === "RECONNECTING";
  const chapterEnding = view?.status === "ENDING";
  const inChapter = view?.status === "HANDOFF_CONFIRMED" || chapterRunning || chapterEnding;
  const chapterEnabled =
    inChapter && !terminal && focused && state.foreground && online !== false && !cancelling;

  return (
    <>
      {state.notice ? (
        <Text accessibilityLiveRegion="assertive">{state.notice.message}</Text>
      ) : null}
      {online === false ? (
        <Text accessibilityLiveRegion="polite">
          You are offline. StoryTime will retry when this phone reconnects.
        </Text>
      ) : null}

      {state.call.kind === "loading" ? (
        <Text accessibilityLiveRegion="polite">Checking for a family call…</Text>
      ) : null}
      {state.call.kind === "error" ? (
        <View
          style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
        >
          <Text accessibilityLiveRegion="assertive">{state.call.message}</Text>
          <Button
            tone="secondary"
            onPress={() => void coordinator.refreshCall(latestCallId.current)}
          >
            Check the call again
          </Button>
        </View>
      ) : null}
      {view ? (
        <>
          {isAdultLobbyStatus(view.status) ? (
            <ChildModeHandoffCall.Provider value={focused && state.foreground ? view.callId : null}>
              <AdultLobbyPanel
                account={account}
                callId={view.callId}
                callStatus={view.status}
                onCancelCall={
                  callActions(view, now).cancel
                    ? () => void coordinator.cancelCall(view)
                    : undefined
                }
              />
            </ChildModeHandoffCall.Provider>
          ) : (
            <CallStatusCard
              view={view}
              now={now}
              command={state.command}
              statusNote={
                view.role === "recipient" && callActions(view, now).acknowledge
                  ? "Preparing this call with StoryTime…"
                  : null
              }
              onAccept={
                callActions(view, now).accept
                  ? () => void coordinator.answer(view, "accept")
                  : undefined
              }
              onDecline={
                callActions(view, now).decline
                  ? () => void coordinator.answer(view, "decline")
                  : undefined
              }
              onCancel={
                callActions(view, now).cancel ? () => void coordinator.cancelCall(view) : undefined
              }
              onRetryAcknowledge={
                view.role === "recipient" ? () => void coordinator.acknowledge(view) : undefined
              }
            />
          )}
          {terminal ? (
            <Button tone="secondary" onPress={() => coordinator.startAnother()}>
              Start another call
            </Button>
          ) : null}
          {inChapter ? (
            <ChapterEntryPanel
              key={view.callId}
              account={account}
              callId={view.callId}
              enabled={chapterEnabled}
              cancelling={cancelling}
              active={chapterRunning || chapterEnding}
              authorityRevision={view.authorityRevision}
              ending={chapterEnding}
            />
          ) : null}
        </>
      ) : null}
      {state.call.kind === "ready" && !view ? (
        <Text accessibilityLiveRegion="polite">No family call is active on this phone.</Text>
      ) : null}

      {canShowSetup ? (
        <View style={styles.section}>
          <Text variant="label" accessibilityRole="header">
            Set up a call
          </Text>
          <DeviceSetup
            step={step}
            state={state}
            platform={platform}
            registering={state.device.kind === "registering"}
            onRegister={() => {
              if (platform) void coordinator.register({ environment, platform });
            }}
          />
          {step.kind === "choose_profile" ||
          step.kind === "loading_recipients" ||
          step.kind === "no_recipients" ||
          step.kind === "ready" ||
          step.kind === "recipients_error" ? (
            <FamilyAndProfileChoice
              families={families}
              profiles={visibleProfiles}
              familyId={familyId}
              profileId={profileId}
              onChooseFamily={(next) => {
                setFamilyId(next);
                setProfileId(undefined);
                setRecipientId(undefined);
              }}
              onChooseProfile={(next) => {
                setProfileId(next);
                setRecipientId(undefined);
              }}
            />
          ) : null}
          {step.kind === "loading_recipients" ? (
            <Text accessibilityLiveRegion="polite">Looking for other trusted adults…</Text>
          ) : null}
          {step.kind === "recipients_error" ? (
            <>
              <Text accessibilityLiveRegion="assertive">{step.message}</Text>
              {familyId && profileId ? (
                <Button
                  tone="secondary"
                  onPress={() => void coordinator.loadRecipients({ familyId, profileId })}
                >
                  Try recipients again
                </Button>
              ) : null}
            </>
          ) : null}
          {step.kind === "no_recipients" ? (
            <>
              <Text>No other trusted adult can receive this profile's calls yet.</Text>
              <Link href="/(adult)/dashboard" asChild>
                <Button tone="secondary">Manage family access</Button>
              </Link>
            </>
          ) : null}
          {step.kind === "ready" && state.recipients.kind === "ready" ? (
            <>
              <Text variant="label" accessibilityRole="header">
                Choose the other adult
              </Text>
              {state.recipients.items.map((recipient) => (
                <Button
                  key={recipient.adultId}
                  tone={recipientId === recipient.adultId ? "primary" : "secondary"}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: recipientId === recipient.adultId }}
                  onPress={() => setRecipientId(recipient.adultId)}
                >
                  {recipient.label}
                </Button>
              ))}
              <Button
                loading={state.command.kind === "running" && state.command.action === "start"}
                loadingLabel="Starting call…"
                disabled={!recipientId || state.device.kind !== "ready"}
                onPress={() => {
                  if (!familyId || !profileId || !recipientId) return;
                  void coordinator.start({
                    familyId,
                    profileId,
                    recipientAdultId: recipientId,
                  });
                }}
              >
                Start family call
              </Button>
              {state.command.kind === "error" && state.command.action === "start" ? (
                <Text accessibilityLiveRegion="assertive">{state.command.message}</Text>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}
    </>
  );
}

function DeviceSetup({
  step,
  state,
  platform,
  registering,
  onRegister,
}: {
  step: ReturnType<typeof callsEntryStep>;
  state: ReturnType<typeof useForegroundCalls>["state"];
  platform: CallPlatform | null;
  registering: boolean;
  onRegister: () => void;
}) {
  if (step.kind === "checking_auth") {
    return <Text accessibilityLiveRegion="polite">Checking adult sign-in…</Text>;
  }
  if (step.kind === "signed_out") {
    return <Text>Sign in as an adult to set up calls.</Text>;
  }
  if (step.kind === "unverified") {
    return <Text>StoryTime could not verify your adult sign-in.</Text>;
  }
  if (step.kind === "unsupported") {
    return <Text>Family calls are available in the StoryTime iOS and Android app.</Text>;
  }
  if (step.kind === "offline") {
    return (
      <Text accessibilityLiveRegion="polite">
        Connect this phone to the internet to set up family calls.
      </Text>
    );
  }
  if (state.device.kind === "ready") {
    return (
      <Text accessibilityLiveRegion="polite">
        Family calls are set up on this {platform === "ios" ? "iPhone" : "Android phone"}.
      </Text>
    );
  }
  if (registering) {
    return (
      <Button loading loadingLabel="Setting up calls…">
        Set up family calls
      </Button>
    );
  }
  return (
    <>
      <Text>
        Calls are tied to this adult sign-in and this phone. Turn them on to see incoming calls and
        answer from StoryTime.
      </Text>
      {state.device.kind === "error" ? (
        <Text accessibilityLiveRegion="assertive">{state.device.message}</Text>
      ) : null}
      <Button onPress={onRegister} loadingLabel="Setting up calls…" disabled={!platform}>
        {state.device.kind === "error" ? "Try phone setup again" : "Set up family calls"}
      </Button>
    </>
  );
}

function FamilyAndProfileChoice({
  families,
  profiles,
  familyId,
  profileId,
  onChooseFamily,
  onChooseProfile,
}: {
  families: { _id: FamilyId }[] | undefined;
  profiles: Profile[] | undefined;
  familyId: FamilyId | undefined;
  profileId: ProfileId | undefined;
  onChooseFamily: (familyId: FamilyId) => void;
  onChooseProfile: (profileId: ProfileId) => void;
}) {
  if (families === undefined) {
    return <Text accessibilityLiveRegion="polite">Loading your families…</Text>;
  }
  if (families.length === 0) {
    return (
      <>
        <Text>Create a family before starting a family call.</Text>
        <Link href="/(adult)/dashboard" asChild>
          <Button tone="secondary">Open adult dashboard</Button>
        </Link>
      </>
    );
  }
  return (
    <>
      <Text variant="label" accessibilityRole="header">
        Choose a family
      </Text>
      {families.map((family, index) => (
        <Button
          key={family._id}
          tone={familyId === family._id ? "primary" : "secondary"}
          accessibilityRole="radio"
          accessibilityState={{ checked: familyId === family._id }}
          onPress={() => onChooseFamily(family._id)}
        >
          Family {index + 1}
        </Button>
      ))}
      {familyId ? (
        <>
          <Text variant="label" accessibilityRole="header">
            Choose a child profile
          </Text>
          {profiles === undefined ? (
            <Text accessibilityLiveRegion="polite">Loading child profiles…</Text>
          ) : profiles.length === 0 ? (
            <>
              <Text>This family has no child profiles yet.</Text>
              <Link href="/(adult)/dashboard" asChild>
                <Button tone="secondary">Add a child profile</Button>
              </Link>
            </>
          ) : (
            profiles.map((profile) => (
              <Button
                key={profile._id}
                tone={profileId === profile._id ? "primary" : "secondary"}
                accessibilityRole="radio"
                accessibilityState={{ checked: profileId === profile._id }}
                onPress={() => onChooseProfile(profile._id)}
              >
                {profile.displayName} · ages {profile.ageBand}
              </Button>
            ))
          )}
        </>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 20, padding: 16, gap: 12 },
  section: { gap: 12 },
});
