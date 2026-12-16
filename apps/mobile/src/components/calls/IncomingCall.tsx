import { useAuth } from "@clerk/expo";
import { useConvexAuth } from "convex/react";
import { Link, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import {
  adultAccess,
  callActions,
  incomingCallKey,
  incomingStep,
  type AdultAccess,
  type CallId,
} from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Screen } from "../ui/Screen";
import { Text } from "../ui/Text";
import { CallStatusCard } from "./CallStatusCard";
import { useForegroundCalls } from "./useForegroundCalls";

export function IncomingCall() {
  const auth = useAuth({ treatPendingAsSignedOut: true });
  const convex = useConvexAuth();
  const params = useLocalSearchParams<{ callId?: string | string[] }>();
  // Deep-link metadata is never rendered. Only this opaque key can select a server record.
  const callId = incomingCallKey(params);
  const access = adultAccess({
    authLoaded: auth.isLoaded,
    signedIn: auth.isSignedIn,
    sessionId: auth.sessionId,
    convexLoading: convex.isLoading,
    convexAuthenticated: convex.isAuthenticated,
  });

  return (
    <Screen>
      <Text variant="label">Family calls</Text>
      {access.kind === "ready" && auth.userId && auth.sessionId ? (
        <IncomingCallContent account={`${auth.userId}:${auth.sessionId}`} callId={callId} />
      ) : (
        <IncomingAccess access={access} />
      )}
    </Screen>
  );
}

export function IncomingAccess({ access }: { access: AdultAccess }) {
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
      <Text>Sign in as an adult to see this family call.</Text>
      <Link href="/(auth)/onboarding" asChild>
        <Button>Adult sign in</Button>
      </Link>
      <Link href="/(adult)/dashboard" asChild>
        <Button tone="secondary">Back to adult dashboard</Button>
      </Link>
    </>
  );
}

function IncomingCallContent({ account, callId }: { account: string; callId: CallId | null }) {
  const { coordinator, state } = useForegroundCalls(account);
  const [focused, setFocused] = useState(true);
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
    if (!callId || !state.foreground || !focused) return;
    void coordinator.refreshCall(callId);
    const timer = setInterval(() => {
      void coordinator.refreshCall(callId);
    }, 3_000);
    return () => clearInterval(timer);
  }, [callId, coordinator, focused, state.foreground]);

  useEffect(() => {
    const call = state.call.kind === "ready" ? state.call.view : null;
    if (
      !call ||
      call.callId !== callId ||
      call.role !== "recipient" ||
      !focused ||
      !state.foreground ||
      !callActions(call, Date.now()).acknowledge
    ) {
      coordinator.setIncomingVisible(null);
      return;
    }
    // This effect runs after the card has committed, so the server acknowledgement follows a real
    // foreground display rather than an intent to navigate.
    coordinator.setIncomingVisible(call.callId);
    void coordinator.acknowledge(call);
    return () => coordinator.setIncomingVisible(null);
  }, [callId, coordinator, focused, state.call, state.foreground]);

  const step = incomingStep({
    access: { kind: "ready" },
    callId,
    call: state.call,
    now,
  });

  return (
    <>
      {state.notice ? (
        <Text accessibilityLiveRegion="assertive">{state.notice.message}</Text>
      ) : null}
      {step.kind === "checking_auth" ? (
        <Text accessibilityLiveRegion="polite">Checking adult sign-in…</Text>
      ) : null}
      {step.kind === "signed_out" ? <IncomingAccess access={{ kind: "signed_out" }} /> : null}
      {step.kind === "unverified" ? <IncomingAccess access={{ kind: "unverified" }} /> : null}
      {step.kind === "invalid_link" ? (
        <>
          <Text accessibilityLiveRegion="assertive">
            This link does not point to a family call.
          </Text>
          <Link href="/(adult)/dashboard" asChild>
            <Button tone="secondary">Back to adult dashboard</Button>
          </Link>
        </>
      ) : null}
      {step.kind === "checking_call" ? (
        <Text accessibilityLiveRegion="polite">Checking this call with StoryTime…</Text>
      ) : null}
      {step.kind === "unavailable" ? (
        <>
          <Text accessibilityLiveRegion="assertive">{step.message}</Text>
          <Link href="/(adult)/calls" asChild>
            <Button tone="secondary">Open family calls</Button>
          </Link>
          <Link href="/(adult)/dashboard" asChild>
            <Button tone="secondary">Back to adult dashboard</Button>
          </Link>
        </>
      ) : null}
      {step.kind === "error" ? (
        <View>
          <Text accessibilityLiveRegion="assertive">{step.message}</Text>
          <Button
            onPress={() => {
              if (callId) void coordinator.refreshCall(callId);
            }}
          >
            Check this call again
          </Button>
          <Link href="/(adult)/calls" asChild>
            <Button tone="secondary">Open family calls</Button>
          </Link>
          <Link href="/(adult)/dashboard" asChild>
            <Button tone="secondary">Back to adult dashboard</Button>
          </Link>
        </View>
      ) : null}
      {step.kind === "incoming" ? (
        <>
          <CallStatusCard
            view={step.view}
            now={now}
            command={state.command}
            statusNote={step.ready ? null : "Preparing this call with StoryTime…"}
            onAccept={
              step.actions.accept ? () => void coordinator.answer(step.view, "accept") : undefined
            }
            onDecline={
              step.actions.decline ? () => void coordinator.answer(step.view, "decline") : undefined
            }
            onRetryAcknowledge={() => void coordinator.acknowledge(step.view)}
          />
          <Link href="/(adult)/dashboard" asChild>
            <Button tone="secondary">Back to adult dashboard</Button>
          </Link>
        </>
      ) : null}
      {step.kind === "accepted" ? (
        <>
          <CallStatusCard view={step.view} now={now} command={state.command} />
          <Link href="/(adult)/dashboard" asChild>
            <Button tone="secondary">Back to adult dashboard</Button>
          </Link>
        </>
      ) : null}
      {step.kind === "terminal" ? (
        <>
          <CallStatusCard view={step.view} now={now} command={state.command} />
          <Link href="/(adult)/calls" asChild>
            <Button>Open family calls</Button>
          </Link>
          <Link href="/(adult)/dashboard" asChild>
            <Button tone="secondary">Back to adult dashboard</Button>
          </Link>
        </>
      ) : null}
    </>
  );
}
