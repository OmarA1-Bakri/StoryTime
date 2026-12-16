import { describe, expect, it } from "vitest";
import type { CostInput, Usage } from "./costInput";
import { reconcileCosts } from "./costReconciliation";
import { withStorageUsage } from "./storageUsage";

const february = Date.UTC(2024, 1, 1);
const march = Date.UTC(2024, 2, 1);
const april = Date.UTC(2024, 3, 1);
const raw = { provider: "storage", category: "rawStorage" } as const;
const replay = { ...raw, category: "replayStorage" } as const;
const byteRate = { rateVersion: "v1", unit: "byte_ms", usdMicros: 1, perUnits: 1 };

const version = {
  ...raw,
  versionDigest: "a".repeat(64),
  chapterDigest: "b".repeat(64),
  environment: "test",
  rateVersion: byteRate.rateVersion,
  bytes: 2,
  createdAt: february,
  removedAt: february + 1,
  presentThrough: null,
};

function cost(
  month = "2024-02",
  invoices = [2],
  scope: CostInput["expected"][number] = raw,
): CostInput {
  return {
    month,
    environment: "test",
    currency: "USD",
    expected: [scope],
    usage: [],
    rates: [{ ...scope, ...byteRate }],
    invoices: invoices.map((usdMicros, index) => ({
      ...scope,
      lineDigest: (index + 1).toString(16).padStart(64, "0"),
      month,
      environment: "test",
      usdMicros,
    })),
  };
}

describe("withStorageUsage", () => {
  it("uses physical removals to distinguish both months across a UTC boundary", () => {
    const early = { ...version, createdAt: march - 100, removedAt: march - 100 };
    const late = { ...early, removedAt: march + 30_000_000 };
    const febCost = cost("2024-02", [200]);
    const marCost = cost("2024-03", [60_000_000]);
    const feb = withStorageUsage({ cost: febCost, versions: [late] });
    const mar = withStorageUsage({ cost: marCost, versions: [late] });
    expect(feb.usage).toMatchObject([{ units: 200, occurredAt: march - 100 }]);
    expect(mar.usage).toMatchObject([{ units: 60_000_000, occurredAt: march }]);
    expect(feb.usage[0]?.eventDigest).not.toBe(mar.usage[0]?.eventDigest);
    expect(reconcileCosts(feb).status).toBe("within_tolerance");
    expect(reconcileCosts(mar).status).toBe("within_tolerance");
    expect(reconcileCosts(withStorageUsage({ cost: febCost, versions: [early] })).status).toBe(
      "outside_tolerance",
    );
    expect(reconcileCosts(withStorageUsage({ cost: marCost, versions: [early] })).status).toBe(
      "incomplete",
    );
  });

  it("counts a full leap February from presence evidence through the next UTC month", () => {
    const units = 29 * 86_400_000 * version.bytes;
    const output = withStorageUsage({
      cost: cost("2024-02", [units]),
      versions: [{ ...version, createdAt: february - 1, removedAt: null, presentThrough: march }],
    });
    expect(output.usage).toMatchObject([{ units, occurredAt: february, unit: "byte_ms" }]);
    expect(reconcileCosts(output).status).toBe("within_tolerance");
  });

  it("sums separate storage versions across raw, staging or orphan, and published replay", () => {
    const input = cost();
    input.expected.push(replay);
    input.rates.push({ ...replay, ...byteRate });
    input.invoices.push({
      ...cost("2024-02", [7], replay).invoices[0]!,
      lineDigest: "c".repeat(64),
    });
    const staging = { ...version, ...replay, versionDigest: "d".repeat(64), bytes: 3 };
    const published = { ...staging, versionDigest: "e".repeat(64), bytes: 4 };
    const output = withStorageUsage({ cost: input, versions: [staging, version, published] });
    expect(output.usage.map(({ units }) => units)).toEqual([2, 3, 4]);
    expect(reconcileCosts(output).status).toBe("within_tolerance");
  });

  it.each([
    { bytes: null },
    { createdAt: null },
    { removedAt: null, presentThrough: null },
    { removedAt: null, presentThrough: march - 1 },
  ])("leaves insufficient monthly evidence incomplete for %j", (partial) => {
    const output = withStorageUsage({
      cost: cost("2024-02", [0]),
      versions: [{ ...version, ...partial }],
    });
    expect(output.usage).toMatchObject([{ units: null }]);
    expect(reconcileCosts(output)).toMatchObject({
      status: "incomplete",
      discrepancies: { usageWithUnknownUnits: 1 },
    });
  });

  it("excludes nonoverlapping records at both half-open month boundaries", () => {
    const output = withStorageUsage({
      cost: cost("2024-02", [0]),
      versions: [
        { ...version, createdAt: february - 1, removedAt: february },
        { ...version, versionDigest: "d".repeat(64), createdAt: march, removedAt: april },
      ],
    });
    expect(output.usage).toEqual([]);
    expect(reconcileCosts(output)).toMatchObject({ status: "incomplete" });
  });

  it("leaves a missing approved rate incomplete", () => {
    const output = withStorageUsage({
      cost: cost(),
      versions: [{ ...version, rateVersion: "v2" }],
    });
    expect(reconcileCosts(output)).toMatchObject({
      status: "incomplete",
      discrepancies: { usageMissingRate: 1 },
    });
  });

  it("preserves non-storage usage and deduplicates identical versions regardless of ordering", () => {
    const stt = { provider: "speech", category: "stt" } as const;
    const usage: Usage = {
      ...stt,
      eventDigest: "e".repeat(64),
      chapterDigest: version.chapterDigest,
      occurredAt: february,
      rateVersion: "v1",
      units: 4,
      unit: "seconds",
    };
    const input = cost("2024-02", [7]);
    input.expected.push(stt);
    input.usage.push(usage);
    const second = { ...version, versionDigest: "c".repeat(64), bytes: 5 };
    const output = withStorageUsage({ cost: input, versions: [version, second] });
    expect(withStorageUsage({ cost: input, versions: [second, { ...version }, version] })).toEqual(
      output,
    );
    expect(output.usage).toEqual([
      usage,
      expect.objectContaining({ units: 2 }),
      expect.objectContaining({ units: 5 }),
    ]);
    expect(input.usage).toEqual([usage]);
  });

  it("reconciles an exact total above the safe integer limit by chunking", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const input = cost("2024-02", [max, max, 6]);
    const versions = [{ ...version, bytes: (max + 1) / 2 + 1, removedAt: february + 4 }];
    const output = withStorageUsage({ cost: input, versions });
    expect(output.usage.map(({ units }) => units)).toEqual([max, max, 6]);
    expect(new Set(output.usage.map(({ eventDigest }) => eventDigest)).size).toBe(3);
    expect(withStorageUsage({ cost: input, versions })).toEqual(output);
    expect(reconcileCosts(output)).toMatchObject({
      status: "within_tolerance",
      total: { estimatedUsdMicros: (2n * BigInt(max) + 6n).toString() },
    });
  });

  it("rejects a lifetime that would expand beyond the row budget", () => {
    expect(() =>
      withStorageUsage({
        cost: cost(),
        versions: [{ ...version, removedAt: march, bytes: Number.MAX_SAFE_INTEGER }],
      }),
    ).toThrow("Invalid cost input");
  });

  it.each([
    { versionDigest: "A".repeat(64) },
    { chapterDigest: "invalid" },
    { provider: "undeclared" },
    { category: "bandwidth" },
    { environment: "production" },
    { rateVersion: "bad unit" },
    { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { createdAt: -1 },
    { removedAt: february - 1 },
    { presentThrough: february - 1 },
    { presentThrough: february + 2 },
    { removedAt: february + 0.5 },
    { removedAt: 8_640_000_000_000_001 },
    { sourceUrl: "sensitive-fixture" },
  ])("rejects invalid version evidence for %j", (invalid) => {
    expect(() =>
      withStorageUsage({ cost: cost(), versions: [{ ...version, ...invalid }] }),
    ).toThrow("Invalid cost input");
  });

  it("rejects a conflicting duplicate even when both versions are outside the month", () => {
    const future = { ...version, createdAt: march, removedAt: march + 5 };
    expect(() =>
      withStorageUsage({ cost: cost(), versions: [future, { ...future, bytes: 3 }] }),
    ).toThrow("Invalid cost input");
  });

  it("rejects a malformed envelope, manual storage, and alternative storage rate units", () => {
    const output = withStorageUsage({ cost: cost(), versions: [version] });
    const ambiguous = cost();
    ambiguous.rates.push({ ...raw, ...byteRate, unit: "byte_days" });
    for (const invalid of [
      { cost: cost(), versions: [version], source: "extra" },
      { cost: cost(), versions: Array(1) },
      { cost: output, versions: [version] },
      { cost: ambiguous, versions: [version] },
    ]) {
      expect(() => withStorageUsage(invalid)).toThrow("Invalid cost input");
    }
  });
});
