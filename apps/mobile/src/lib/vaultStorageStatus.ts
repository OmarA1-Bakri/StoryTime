import {
  vaultStorageState,
  type ChapterVaultStorage,
} from "@storytime/validators/src/chapterVault";

const headings = {
  available: "Family storage has room",
  warning: "Family storage is nearly full",
  full: "Family storage is full",
};

export function vaultStorageStatus(storage: ChapterVaultStorage) {
  const state = vaultStorageState(storage);
  const { usedBytes, limitBytes, calculatedAt } = storage;
  if (
    state === "unavailable" ||
    usedBytes === null ||
    limitBytes === null ||
    calculatedAt === null
  ) {
    return { state: "unavailable", heading: "Family storage is unavailable" } as const;
  }

  return {
    state,
    heading: headings[state],
    usage: `${usedBytes.toLocaleString("en-US")} of ${limitBytes.toLocaleString("en-US")} bytes used by verified replays`,
    calculatedAt,
  };
}
