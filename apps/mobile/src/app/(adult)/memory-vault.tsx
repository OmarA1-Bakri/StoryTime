import { Link } from "expo-router";
import { Button } from "../../components/ui/Button";
import { VaultCollections } from "../../components/vault/VaultCollections";
import { VaultRoute } from "../../components/vault/VaultRoute";

export default function MemoryVault() {
  return (
    <VaultRoute
      title="Memory Vault"
      navigation={
        <>
          <Link href="/(adult)/storage" asChild>
            <Button tone="secondary">Family storage</Button>
          </Link>
          <Link href="/(adult)/dashboard" asChild>
            <Button tone="secondary">Back to dashboard</Button>
          </Link>
        </>
      }
    >
      {({ client, refresh }) => (
        <VaultCollections client={client} refresh={refresh} screen="chapters" />
      )}
    </VaultRoute>
  );
}
