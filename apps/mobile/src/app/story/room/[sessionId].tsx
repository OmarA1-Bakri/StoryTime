import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useAuth } from "@clerk/expo";
import { useLayoutEffect, useState } from "react";
import { Pressable, SafeAreaView, StyleSheet, Text, View } from "react-native";
import { isStoryRoomSessionId, LiveKitCredentialError } from "../../../lib/livekitCredentials";
import { createRoomAttempt, type RoomAttemptState } from "../../../lib/roomAttempt";

export default function StoryRoomScreen() {
  const { sessionId } = useLocalSearchParams<{ sessionId?: string | string[] }>();
  const id = isStoryRoomSessionId(sessionId) ? sessionId : null;
  const auth = useAuth();
  const signedIn = auth.isSignedIn === true && Boolean(auth.userId && auth.sessionId);

  return (
    <RoomAccess
      key={JSON.stringify([id, auth.isLoaded, signedIn, auth.userId, auth.sessionId])}
      sessionId={id}
      authLoaded={auth.isLoaded}
      signedIn={signedIn}
      getToken={auth.getToken}
    />
  );
}

function RoomAccess({
  sessionId,
  authLoaded,
  signedIn,
  getToken,
}: {
  sessionId: string | null;
  authLoaded: boolean;
  signedIn: boolean;
  getToken: () => Promise<string | null>;
}) {
  const navigation = useNavigation();
  const router = useRouter();
  const [state, setState] = useState<RoomAttemptState>({ status: "idle" });
  const [attempt] = useState(() => createRoomAttempt(setState));

  useLayoutEffect(() => {
    if (navigation.isFocused()) attempt.activate();
    const removeFocus = navigation.addListener("focus", attempt.activate);
    const removeBlur = navigation.addListener("blur", attempt.cancel);
    return () => {
      attempt.cancel();
      removeFocus();
      removeBlur();
    };
  }, [attempt, navigation]);

  const joining = state.status === "joining";
  const canJoin = Boolean(sessionId && authLoaded && signedIn && !joining);
  const error = !sessionId
    ? new LiveKitCredentialError("invalid_session").message
    : authLoaded && !signedIn
      ? new LiveKitCredentialError("missing_authentication").message
      : state.status === "failed"
        ? state.message
        : null;

  function leaveRoom() {
    attempt.cancel();
    router.replace(signedIn ? "/(adult)/dashboard" : "/(auth)/onboarding");
  }

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.card}>
        <Text style={styles.eyebrow}>Story room</Text>
        <Text style={styles.title}>Shared adventure session</Text>
        {sessionId && !authLoaded ? (
          <Text accessibilityLiveRegion="polite" style={styles.body}>
            Checking sign-in…
          </Text>
        ) : null}
        {error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: !canJoin, busy: joining }}
            style={styles.button}
            onPress={() => {
              if (canJoin) void attempt.join(sessionId, getToken);
            }}
            disabled={!canJoin}
          >
            <Text style={styles.buttonText}>
              {joining
                ? "Checking room access…"
                : state.status === "failed"
                  ? "Try again"
                  : "Join live room"}
            </Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.secondaryButton} onPress={leaveRoom}>
            <Text style={styles.secondaryButtonText}>Leave</Text>
          </Pressable>
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0f172a", padding: 24, justifyContent: "center" },
  card: { backgroundColor: "#111827", borderRadius: 24, padding: 24, gap: 12 },
  eyebrow: { color: "#93c5fd", fontSize: 13, fontWeight: "700", textTransform: "uppercase" },
  title: { color: "white", fontSize: 28, fontWeight: "800" },
  body: { color: "#cbd5e1", fontSize: 16, lineHeight: 24 },
  row: { flexDirection: "row", gap: 12, marginTop: 12 },
  button: {
    backgroundColor: "#f8fafc",
    borderRadius: 999,
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  buttonText: { color: "#111827", fontWeight: "800" },
  secondaryButton: {
    borderColor: "#475569",
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  secondaryButtonText: { color: "#f8fafc", fontWeight: "800" },
  error: { color: "#fda4af", fontSize: 14, lineHeight: 20 },
});
