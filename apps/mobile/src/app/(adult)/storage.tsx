import { Link } from "expo-router";
import { Button } from "../../components/ui/Button";
import { VaultCollections } from "../../components/vault/VaultCollections";
import { VaultRoute } from "../../components/vault/VaultRoute";

export default function Storage() {
  return (
    <VaultRoute
      title="Family storage"
      navigation={
        <Link href="/(adult)/memory-vault" replace asChild>
          <Button tone="secondary">Back to Memory Vault</Button>
        </Link>
      }
    >
      {({ client, refresh }) => (
        <VaultCollections client={client} refresh={refresh} screen="storage" />
      )}
    </VaultRoute>
  );
}
