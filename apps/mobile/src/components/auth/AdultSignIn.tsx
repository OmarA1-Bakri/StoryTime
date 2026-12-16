import { useSSO } from "@clerk/expo";
import { makeRedirectUri } from "expo-auth-session";
import { useFocusEffect } from "expo-router";
import { useCallback, useSyncExternalStore } from "react";
import { Platform, StyleSheet, View } from "react-native";
import {
  adultSignInCallbackPath,
  createAdultSignInAttempt,
  type AdultSignInStrategy,
} from "../../lib/adultSignIn";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";

const attempt = createAdultSignInAttempt();

const statusMessages = {
  idle: null,
  connecting: null,
  activating: null,
  settling: "Finishing the previous sign-in attempt…",
  canceled: "Sign-in canceled. Choose a provider to try again.",
  incomplete: "Sign-in is incomplete. Try again or choose another sign-in method.",
  failed: "StoryTime could not sign you in. Choose a provider to try again.",
  unconfirmed: "Your session is still unconfirmed. You can try again if this screen stays open.",
};

export function AdultSignIn() {
  const { startSSOFlow } = useSSO();
  const state = useSyncExternalStore(attempt.subscribe, attempt.getState, attempt.getState);
  useFocusEffect(useCallback(() => attempt.abandon, []));

  const working = state.status === "connecting" || state.status === "activating";
  const disabled = working || state.status === "settling";
  const loadingLabel = state.status === "activating" ? "Confirming session…" : "Connecting…";
  const statusMessage = statusMessages[state.status];

  function signIn(strategy: AdultSignInStrategy) {
    const redirectUrl = makeRedirectUri({ scheme: "storytime", path: adultSignInCallbackPath });
    void attempt.start(strategy, redirectUrl, startSSOFlow);
  }

  return (
    <View style={styles.stack}>
      <Button
        testID="adult-sign-in-google"
        disabled={disabled}
        loading={working && state.strategy === "oauth_google"}
        loadingLabel={loadingLabel}
        onPress={() => signIn("oauth_google")}
      >
        Continue with Google
      </Button>
      {Platform.OS === "ios" ? (
        <Button
          tone="secondary"
          disabled={disabled}
          loading={working && state.strategy === "oauth_apple"}
          loadingLabel={loadingLabel}
          onPress={() => signIn("oauth_apple")}
        >
          Continue with Apple
        </Button>
      ) : null}
      {statusMessage ? (
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite">
          {statusMessage}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 12, width: "100%" },
});
