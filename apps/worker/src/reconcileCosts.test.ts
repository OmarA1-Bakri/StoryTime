import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_COST_INPUT_BYTES, runCostReconciliation } from "./reconcileCosts";

const eventDigest = "a".repeat(64);
const chapterDigest = "b".repeat(64);
const lineDigest = "c".repeat(64);
const scope = { provider: "fixture", category: "stt" };
const rateKey = { ...scope, rateVersion: "v1", unit: "seconds" };
const fixture = {
  month: "2026-07",
  environment: "test",
  currency: "USD",
  expected: [scope],
  usage: [
    {
      ...rateKey,
      eventDigest,
      chapterDigest,
      occurredAt: Date.UTC(2026, 6, 1),
      units: 10,
    },
  ],
  rates: [{ ...rateKey, usdMicros: 100, perUnits: 1 }],
  invoices: [{ ...scope, lineDigest, month: "2026-07", environment: "test", usdMicros: 1_000 }],
};

const invalid = { exitCode: 3, line: '{"status":"invalid"}\n' };
const entrypoint = new URL("./reconcileCosts.ts", import.meta.url);

async function* stdin(...chunks: (string | Uint8Array)[]) {
  for (const chunk of chunks) yield typeof chunk === "string" ? Buffer.from(chunk) : chunk;
}

describe("offline cost reconciliation CLI", () => {
  it.each([
    { status: "within_tolerance", exitCode: 0, input: fixture },
    {
      status: "outside_tolerance",
      exitCode: 1,
      input: { ...fixture, invoices: [{ ...fixture.invoices[0], usdMicros: 2_000 }] },
    },
    { status: "incomplete", exitCode: 2, input: { ...fixture, usage: [] } },
  ])("emits sanitized aggregates and exits $exitCode for $status", async (testCase) => {
    const body = JSON.stringify(testCase.input);
    const result = await runCostReconciliation(stdin(body.slice(0, 100), body.slice(100)));

    expect(result.exitCode).toBe(testCase.exitCode);
    expect(JSON.parse(result.line)).toMatchObject({ status: testCase.status });
    expect(result.line.split("\n")).toHaveLength(2);
    for (const digest of [eventDigest, chapterDigest, lineDigest]) {
      expect(result.line).not.toContain(digest);
    }
  });

  it.each([
    ["empty input", ""],
    ["malformed JSON", '{"private-fixture":'],
    ["schema-invalid JSON", JSON.stringify({ ...fixture, private: "private-fixture" })],
    ["malformed UTF-8", Uint8Array.from([0xc3, 0x28])],
    ["truncated UTF-8", Uint8Array.from([0xf0, 0x9f, 0xa6])],
  ])("emits the same sanitized error for %s", async (_name, body) => {
    await expect(runCostReconciliation(stdin(body))).resolves.toEqual(invalid);
  });

  it("accepts exactly the byte limit", async () => {
    const body = JSON.stringify(fixture);
    const padding = Buffer.alloc(MAX_COST_INPUT_BYTES - Buffer.byteLength(body), 0x20);
    const result = await runCostReconciliation(stdin(body, padding));
    expect(result.exitCode).toBe(0);
  });

  it("stops consuming input as soon as the byte limit is exceeded", async () => {
    let readAfterLimit = false;
    let closed = false;
    async function* oversized() {
      try {
        yield Buffer.alloc(MAX_COST_INPUT_BYTES, 0x20);
        yield Buffer.from(" ");
        readAfterLimit = true;
        yield Buffer.from("private-fixture");
      } finally {
        closed = true;
      }
    }

    await expect(runCostReconciliation(oversized())).resolves.toEqual(invalid);
    expect(readAfterLimit).toBe(false);
    expect(closed).toBe(true);
  });

  it("suppresses stream error messages", async () => {
    async function* failedInput() {
      yield Buffer.from("{");
      throw new Error("private-fixture");
    }

    await expect(runCostReconciliation(failedInput())).resolves.toEqual(invalid);
  });

  it("sets the process exit code and uses stdout for the JSON result", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(entrypoint)], {
      input: '{"private-fixture":',
      encoding: "utf8",
      timeout: 5_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(3);
    expect(result.stdout).toBe(invalid.line);
    expect(result.stderr).toBe("");
  }, 10_000);

  it("can be imported without consuming stdin, writing output, or setting an exit code", () => {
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
