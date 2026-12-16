import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CostInput } from "./jobs/costInput";
import { MAX_COST_INPUT_BYTES } from "./reconcileCosts";
import { runStorageCostReconciliation } from "./reconcileStorageCosts";

const entrypoint = new URL("./reconcileStorageCosts.ts", import.meta.url);
const month = "2026-07";
const environment = "test";
const monthStart = Date.UTC(2026, 6, 1);
const monthEnd = Date.UTC(2026, 7, 1);
const raw = { provider: "storage-fixture", category: "rawStorage" } as const;
const replay = { provider: "storage-fixture", category: "replayStorage" } as const;
const stt = { provider: "speech-fixture", category: "stt" } as const;
const rawVersion = {
  ...raw,
  environment,
  rateVersion: "v1",
  versionDigest: "a".repeat(64),
  chapterDigest: "b".repeat(64),
  bytes: 100,
  createdAt: monthStart - 4_000,
  removedAt: monthStart + 1_000,
  presentThrough: null,
};
const replayVersion = {
  ...rawVersion,
  ...replay,
  versionDigest: "c".repeat(64),
  bytes: 200,
  createdAt: monthEnd - 1_000,
  removedAt: null,
  presentThrough: monthEnd,
};
const speechUsage = {
  ...stt,
  eventDigest: "d".repeat(64),
  chapterDigest: rawVersion.chapterDigest,
  occurredAt: monthStart,
  units: 5,
  rateVersion: "v1",
  unit: "seconds",
};
const cost: CostInput = {
  month,
  environment,
  currency: "USD",
  expected: [raw, replay, stt],
  usage: [speechUsage],
  rates: [
    { ...raw, rateVersion: "v1", unit: "byte_ms", usdMicros: 19, perUnits: 1_000 },
    { ...replay, rateVersion: "v1", unit: "byte_ms", usdMicros: 10, perUnits: 1_000 },
    { ...stt, rateVersion: "v1", unit: "seconds", usdMicros: 100, perUnits: 1 },
  ],
  invoices: [
    { ...raw, month, environment, lineDigest: "e".repeat(64), usdMicros: 2_000 },
    { ...replay, month, environment, lineDigest: "f".repeat(64), usdMicros: 2_000 },
    { ...stt, month, environment, lineDigest: "0".repeat(64), usdMicros: 500 },
  ],
};
const fixture = { cost, versions: [rawVersion, replayVersion] };
const invalid = { exitCode: 3, line: '{"status":"invalid"}\n' };

function invoke(input: string | Buffer) {
  const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(entrypoint)], {
    input,
    encoding: "utf8",
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.stdout.split("\n")).toHaveLength(2);
  return result;
}

async function* chunks(...input: Uint8Array[]) {
  yield* input;
}

describe("offline storage cost reconciliation CLI", () => {
  it("clips storage lifetimes to the UTC month and reconciles all supplied categories", () => {
    const result = invoke(JSON.stringify(fixture));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "within_tolerance",
      evidence: "supplied_records_only",
      month,
      environment,
      currency: "USD",
      scopes: [
        { ...stt, estimatedUsdMicros: "500", invoicedUsdMicros: "500" },
        { ...raw, estimatedUsdMicros: "1900", invoicedUsdMicros: "2000" },
        { ...replay, estimatedUsdMicros: "2000", invoicedUsdMicros: "2000" },
      ],
      total: { estimatedUsdMicros: "4400", invoicedUsdMicros: "4500" },
    });
    for (const digest of [
      rawVersion.versionDigest,
      rawVersion.chapterDigest,
      replayVersion.versionDigest,
      speechUsage.eventDigest,
      ...cost.invoices.map((invoice) => invoice.lineDigest),
    ]) {
      expect(result.stdout).not.toContain(digest);
    }
  }, 10_000);

  it("exits 1 when a storage scope falls outside the exact 5 percent tolerance", () => {
    const invoices = cost.invoices.map((invoice) =>
      invoice.category === "rawStorage" ? { ...invoice, usdMicros: 2_001 } : invoice,
    );
    const result = invoke(JSON.stringify({ ...fixture, cost: { ...cost, invoices } }));
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "outside_tolerance",
      total: { status: "within_tolerance" },
      discrepancies: { scopesOutsideTolerance: 1 },
    });
  }, 10_000);

  it("keeps byte-millisecond totals exact beyond the safe integer limit", () => {
    const bytes = Number.MAX_SAFE_INTEGER;
    const version = { ...rawVersion, bytes, removedAt: monthStart + 3 };
    const result = invoke(
      JSON.stringify({
        cost: {
          ...cost,
          expected: [raw],
          usage: [],
          rates: [{ ...raw, rateVersion: "v1", unit: "byte_ms", usdMicros: 1, perUnits: 1 }],
          invoices: ["1", "2", "3"].map((digit) => ({
            ...raw,
            month,
            environment,
            lineDigest: digit.repeat(64),
            usdMicros: bytes,
          })),
        },
        versions: [version],
      }),
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "within_tolerance",
      total: { estimatedUsdMicros: "27021597764222973", invoicedUsdMicros: "27021597764222973" },
    });
  }, 10_000);

  it("exits 2 when an open version lacks evidence through the end of the month", () => {
    const result = invoke(
      JSON.stringify({
        ...fixture,
        versions: [rawVersion, { ...replayVersion, presentThrough: monthEnd - 1 }],
      }),
    );
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "incomplete",
      total: { estimatedUsdMicros: null },
      discrepancies: { usageWithUnknownUnits: 1 },
    });
  }, 10_000);

  it("exits 3 without echoing a manually supplied storage usage row", () => {
    const usage = [...cost.usage, { ...speechUsage, ...raw, unit: "byte_ms" }];
    const result = invoke(JSON.stringify({ ...fixture, cost: { ...cost, usage } }));
    expect(result.status).toBe(3);
    expect(result.stdout).toBe(invalid.line);
  }, 10_000);

  it.each([
    ["malformed JSON", Buffer.from('{"private-fixture":')],
    ["unexpected envelope field", Buffer.from(JSON.stringify({ ...fixture, extra: "private" }))],
    ["malformed UTF-8", Buffer.from([0xc3, 0x28])],
    ["truncated UTF-8", Buffer.from([0xf0, 0x9f, 0xa6])],
  ])("returns one sanitized invalid line for %s", async (_name, body) => {
    await expect(runStorageCostReconciliation(chunks(body))).resolves.toEqual(invalid);
  });

  it("accepts exactly 8 MiB and rejects one extra byte", async () => {
    const body = Buffer.from(JSON.stringify(fixture));
    const padding = Buffer.alloc(MAX_COST_INPUT_BYTES - body.length, 0x20);
    await expect(runStorageCostReconciliation(chunks(body, padding))).resolves.toMatchObject({
      exitCode: 0,
    });
    await expect(
      runStorageCostReconciliation(chunks(body, padding, Buffer.from(" "))),
    ).resolves.toEqual(invalid);
  });

  it("can be imported without consuming stdin or writing a result", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `await import(${JSON.stringify(entrypoint.href)});`,
      ],
      { input: JSON.stringify(fixture), encoding: "utf8", timeout: 5_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  }, 10_000);
});
