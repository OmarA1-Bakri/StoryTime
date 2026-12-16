import { useConvexAuth } from "convex/react";
import { Link, useRouter } from "expo-router";
import { ProfileManager } from "../../components/profile/ProfileManager";
import { Button } from "../../components/ui/Button";
import { Screen } from "../../components/ui/Screen";
import { Text } from "../../components/ui/Text";

export default function Dashboard() {
  const router = useRouter();
  const account = useConvexAuth();
  return (
    <Screen>
      <Text variant="label">Adult dashboard</Text>
      <Text variant="title">Your protected family space</Text>
      <Text>
        Set up your family, start a foreground call, or open your Memory Vault. Calls never record
        audio or video in this step.
      </Text>
      {account.isLoading || !account.isAuthenticated ? (
        <Text
          variant="label"
          accessibilityRole="link"
          onPress={() => router.navigate("/(adult)/settings")}
          style={{ paddingVertical: 16, textDecorationLine: "underline" }}
        >
          Account and privacy settings
        </Text>
      ) : null}
      <ProfileManager />
      <Link href="/(adult)/calls" asChild>
        <Button>Family calls</Button>
      </Link>
      <Link href="/(adult)/memory-vault" asChild>
        <Button tone="secondary">Memory Vault</Button>
      </Link>
    </Screen>
  );
}
