import { describe, expect, it } from "vitest";
import {
  BETA_VAULT_LIMIT_BYTES,
  vaultStorageState,
  type ChapterVaultStorage,
} from "./chapterVault";

const snapshot = { usedBytes: 0, limitBytes: BETA_VAULT_LIMIT_BYTES, calculatedAt: 0 };

describe("vaultStorageState", () => {
  it("uses decimal bytes for the 10 GB beta limit", () => {
    expect(BETA_VAULT_LIMIT_BYTES).toBe(10_000_000_000);
  });

  it.each([
    { usedBytes: null, limitBytes: null, calculatedAt: null },
    { ...snapshot, usedBytes: null },
    { ...snapshot, limitBytes: null },
    { ...snapshot, limitBytes: 0 },
    { ...snapshot, calculatedAt: null },
  ])("returns unavailable for an unknown snapshot or limit %j", (storage) => {
    expect(vaultStorageState(storage)).toBe("unavailable");
  });

  it.each([
    { ...snapshot, usedBytes: -1 },
    { ...snapshot, usedBytes: Number.NaN },
    { ...snapshot, usedBytes: Number.MAX_SAFE_INTEGER + 1 },
    { ...snapshot, limitBytes: -1 },
    { ...snapshot, limitBytes: 1.5 },
    { ...snapshot, limitBytes: Number.POSITIVE_INFINITY },
    { ...snapshot, limitBytes: Number.MAX_SAFE_INTEGER + 1 },
    { ...snapshot, calculatedAt: -1 },
  ])("returns unavailable for an invalid snapshot %j", (storage) => {
    expect(vaultStorageState(storage)).toBe("unavailable");
  });

  it("returns unavailable for a malformed runtime value", () => {
    const storage = { ...snapshot, usedBytes: "0" } as unknown as ChapterVaultStorage;
    expect(vaultStorageState(storage)).toBe("unavailable");
  });

  it.each([
    [0, "available"],
    [8_999_999_999, "available"],
    [9_000_000_000, "warning"],
    [9_000_000_001, "warning"],
    [9_999_999_999, "warning"],
    [10_000_000_000, "full"],
    [10_000_000_001, "full"],
  ])("classifies %i bytes against the beta limit as %s", (usedBytes, state) => {
    expect(vaultStorageState({ ...snapshot, usedBytes })).toBe(state);
  });

  it.each([
    [8_106_479_329_266_890, "available"],
    [8_106_479_329_266_891, "warning"],
    [8_106_479_329_266_892, "warning"],
    [Number.MAX_SAFE_INTEGER - 3, "warning"],
    [Number.MAX_SAFE_INTEGER - 2, "full"],
    [Number.MAX_SAFE_INTEGER - 1, "full"],
  ])("classifies %i bytes against a near-maximum limit as %s", (usedBytes, state) => {
    const limitBytes = Number.MAX_SAFE_INTEGER - 2;
    expect(vaultStorageState({ ...snapshot, usedBytes, limitBytes })).toBe(state);
  });
});
