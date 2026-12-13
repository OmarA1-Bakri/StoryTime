import { Link } from "expo-router";
import { ProfileManager } from "../../components/profile/ProfileManager";
import { Button } from "../../components/ui/Button";
import { Screen } from "../../components/ui/Screen";
import { Text } from "../../components/ui/Text";

export default function Dashboard() {
  return (
    <Screen>
      <Text variant="label">Adult dashboard</Text>
      <Text variant="title">Your protected family space</Text>
      <Text>Create a child profile and manage trusted family access.</Text>
      <ProfileManager />
      <Link href="/(adult)/memory-vault" asChild>
        <Button tone="secondary">Memory Vault</Button>
      </Link>
    </Screen>
  );
}
