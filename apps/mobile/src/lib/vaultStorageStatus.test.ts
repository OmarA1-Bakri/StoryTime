import { BETA_VAULT_LIMIT_BYTES } from "@storytime/validators/src/chapterVault";
import { describe, expect, it } from "vitest";
import { vaultStorageStatus } from "./vaultStorageStatus";

const snapshot = {
  usedBytes: 0,
  limitBytes: BETA_VAULT_LIMIT_BYTES,
  calculatedAt: 1_800_000_000_000,
};

describe("mobile Vault storage status", () => {
  it.each([
    [0, "available"],
    [8_999_999_999, "available"],
    [9_000_000_000, "warning"],
    [9_999_999_999, "warning"],
    [10_000_000_000, "full"],
    [10_000_000_001, "full"],
  ])("reports %i bytes used as %s", (usedBytes, state) => {
    expect(vaultStorageStatus({ ...snapshot, usedBytes }).state).toBe(state);
  });

  it.each([
    { usedBytes: null },
    { limitBytes: null },
    { calculatedAt: null },
    { limitBytes: 0 },
    { usedBytes: -1 },
  ])("withholds figures when storage is unavailable (%o)", (fields) => {
    expect(vaultStorageStatus({ ...snapshot, ...fields })).toEqual({
      state: "unavailable",
      heading: "Family storage is unavailable",
    });
  });

  it("shows the exact usage and assigned limit without rounding", () => {
    expect(
      vaultStorageStatus({ ...snapshot, usedBytes: 999_999_999, limitBytes: 1_000_000_000 }),
    ).toEqual({
      state: "warning",
      heading: "Family storage is nearly full",
      usage: "999,999,999 of 1,000,000,000 bytes used by verified replays",
      calculatedAt: snapshot.calculatedAt,
    });
  });

  it("reports space available again when a new snapshot reflects reclaimed bytes", () => {
    expect(vaultStorageStatus({ ...snapshot, usedBytes: BETA_VAULT_LIMIT_BYTES }).state).toBe(
      "full",
    );
    expect(vaultStorageStatus({ ...snapshot, calculatedAt: snapshot.calculatedAt + 1 }).state).toBe(
      "available",
    );
  });
});
