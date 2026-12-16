import type { ChapterVaultStorage } from "@storytime/validators/src/chapterVault";
import { chapterDate } from "../../lib/chapterVault";
import { vaultStorageStatus } from "../../lib/vaultStorageStatus";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";

export function VaultStorageStatus({
  storage,
  retry,
}: {
  storage: ChapterVaultStorage;
  retry: () => void;
}) {
  const status = vaultStorageStatus(storage);
  const needsSpace = status.state === "warning" || status.state === "full";

  return (
    <>
      <Text variant="label" accessibilityRole="header" accessibilityLiveRegion="polite">
        {status.heading}
      </Text>
      {status.state === "unavailable" ? (
        <Text>Current replay usage and the family limit could not be confirmed.</Text>
      ) : (
        <>
          <Text>{status.usage}</Text>
          <Text>Updated {chapterDate(status.calculatedAt)}</Text>
        </>
      )}
      {status.state === "full" ? (
        <Text>Your family needs more space to start a new chapter recording.</Text>
      ) : null}
      {needsSpace ? (
        <>
          <Text>
            To free space, go back to the Memory Vault and open a saved chapter to review deletion
            options.
          </Text>
          <Text>Space may take time to become available while a deletion is processed.</Text>
        </>
      ) : null}
      {status.state !== "available" ? (
        <Button tone="secondary" onPress={retry}>
          {status.state === "unavailable" ? "Retry storage check" : "Check storage again"}
        </Button>
      ) : null}
    </>
  );
}
