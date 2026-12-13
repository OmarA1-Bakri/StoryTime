import { useAuth } from "@clerk/expo";
import { useRouter } from "expo-router";
import { Button } from "./ui/Button";
import { Screen } from "./ui/Screen";
import { Text } from "./ui/Text";

export function CallUnavailable() {
  const { isLoaded, isSignedIn } = useAuth();
  const router = useRouter();

  if (!isLoaded) {
    return (
      <Screen>
        <Text variant="title">Checking adult sign-in…</Text>
      </Screen>
    );
  }

  const exit = isSignedIn ? "/(adult)/dashboard" : "/(auth)/onboarding";

  return (
    <Screen>
      <Text variant="title">Adventure Call unavailable</Text>
      <Text>Calls require a session confirmed by StoryTime.</Text>
      <Button onPress={() => router.replace(exit)}>
        {isSignedIn ? "Back to adult dashboard" : "Adult sign in"}
      </Button>
    </Screen>
  );
}
