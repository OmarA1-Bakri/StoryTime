import { Link } from "expo-router";
import { StoryWelcome } from "../components/StoryWelcome";
import { Button } from "../components/ui/Button";

export default function Index() {
  return (
    <StoryWelcome>
      <Link href="/(auth)/onboarding" asChild>
        <Button testID="welcome-begin-adult-setup">Begin adult setup</Button>
      </Link>
    </StoryWelcome>
  );
}
