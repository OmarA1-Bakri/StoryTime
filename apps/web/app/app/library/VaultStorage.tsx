import {
  vaultStorageState,
  type ChapterVaultScope,
  type ChapterVaultStorage,
} from "@storytime/validators/src/chapterVault";

const byteCount = new Intl.NumberFormat("en");

type Props = {
  scope?: ChapterVaultScope;
  storage?: ChapterVaultStorage;
};

export function VaultStorage({ scope, storage }: Props) {
  if (!scope || scope.profileId !== undefined) return null;

  const state = storage ? vaultStorageState(storage) : "unavailable";
  const usage =
    state !== "unavailable" && storage?.usedBytes != null && storage.limitBytes !== null
      ? `${byteCount.format(storage.usedBytes)} of ${byteCount.format(storage.limitBytes)} bytes used`
      : null;

  return (
    <section aria-labelledby="vault-storage-heading">
      <h2 id="vault-storage-heading">Family storage</h2>
      <div role="status" aria-atomic="true">
        {usage && <p>{usage}</p>}
        {state === "unavailable" && (
          <p>Storage usage or limit is unavailable. This page refreshes automatically.</p>
        )}
        {state === "warning" && <p>Family storage is nearly full.</p>}
        {state === "full" && (
          <p>Family storage is full. You can start a new chapter once usage is below the limit.</p>
        )}
        {(state === "warning" || state === "full") && (
          <p>
            To free space, open a saved chapter to review it and choose Delete chapter. Storage
            usage may take time to update after the replay is removed.
          </p>
        )}
      </div>
    </section>
  );
}
