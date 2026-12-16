import { describe, expect, it } from "vitest";
import { parseCostInput, type CostInput, type Scope } from "./costInput";

const scope = { provider: "fixture-stt", category: "stt" } satisfies Scope;
const start = Date.UTC(2024, 1, 1);
const end = Date.UTC(2024, 2, 1);
const versionedUnit = { rateVersion: "fixture-v1.0", unit: "audio_ms" };
const usage = {
  ...scope,
  ...versionedUnit,
  eventDigest: "a".repeat(64),
  chapterDigest: "b".repeat(64),
  occurredAt: start,
  units: 2,
};
const rate = { ...scope, ...versionedUnit, usdMicros: 4, perUnits: 1 };
const invoice = {
  ...scope,
  lineDigest: "c".repeat(64),
  month: "2024-02",
  environment: "test",
  usdMicros: 8,
} satisfies CostInput["invoices"][number];
const input = {
  month: invoice.month,
  environment: invoice.environment,
  currency: "USD",
  expected: [scope],
  usage: [usage],
  rates: [rate],
  invoices: [invoice],
} satisfies CostInput;

describe("parseCostInput", () => {
  it("accepts normalized evidence at UTC leap-month boundaries", () => {
    const leapMonth = {
      ...input,
      usage: [usage, { ...usage, eventDigest: "d".repeat(64), occurredAt: end - 1 }],
    };
    expect(parseCostInput(leapMonth)).toEqual(leapMonth);
  });

  it("accepts zero, unmeasured quantities, and the largest safe count", () => {
    const measured = {
      ...input,
      usage: [
        { ...usage, units: 0 },
        { ...usage, units: null },
        { ...usage, units: Number.MAX_SAFE_INTEGER },
      ],
      rates: [{ ...rate, usdMicros: 0, perUnits: Number.MAX_SAFE_INTEGER }],
      invoices: [{ ...invoice, usdMicros: 0 }],
    };
    expect(parseCostInput(measured)).toEqual(measured);
  });

  it("allows missing evidence and retains repeated usage and invoice rows for reconciliation", () => {
    const partial = { ...input, usage: [], rates: [], invoices: [] };
    expect(parseCostInput(partial)).toEqual(partial);
    const repeated = { ...input, usage: [usage, usage], invoices: [invoice, invoice] };
    expect(parseCostInput(repeated)).toEqual(repeated);
  });

  it("allows distinct keys for providers, categories, versions and units", () => {
    const distinct = {
      ...input,
      expected: [
        scope,
        { ...scope, category: "rawStorage" },
        { ...scope, provider: "a".repeat(64) },
      ],
      rates: [
        rate,
        { ...rate, category: "llm" },
        { ...rate, provider: "fixture-alt" },
        { ...rate, unit: "seconds" },
        { ...rate, rateVersion: "fixture-v2" },
      ],
    };
    expect(parseCostInput(distinct)).toEqual(distinct);
  });

  it("uses calendar months across years, non-leap Februaries, and the Unix epoch", () => {
    for (const [month, occurredAt] of [
      ["2023-02", Date.UTC(2023, 2, 1) - 1],
      ["2024-12", Date.UTC(2025, 0, 1) - 1],
      ["1970-01", 0],
    ] as const) {
      const monthly = {
        ...input,
        month,
        usage: [{ ...usage, occurredAt }],
        invoices: [{ ...invoice, month }],
      };
      expect(parseCostInput(monthly)).toEqual(monthly);
    }
  });

  it.each([
    ["nonobject root", null],
    ["nonobject scope", { ...input, expected: [null] }],
    ["missing root field", { ...input, usage: undefined }],
    ["unknown root field", { ...input, transcript: "synthetic text" }],
    ["unknown scope field", { ...input, expected: [{ ...scope, extra: 1 }] }],
    ["unknown usage field", { ...input, usage: [{ ...usage, environment: "development" }] }],
    ["unknown rate field", { ...input, rates: [{ ...rate, extra: 1 }] }],
    ["unknown invoice field", { ...input, invoices: [{ ...invoice, extra: 1 }] }],
    ["malformed month", { ...input, month: "2024-2" }],
    ["invalid month", { ...input, month: "2024-13" }],
    ["unknown environment", { ...input, environment: "preview" }],
    ["unsupported currency", { ...input, currency: "EUR" }],
    ["unrecognized category", { ...input, expected: [{ ...scope, category: "token" }] }],
    ["invalid provider", { ...input, expected: [{ ...scope, provider: "https://example.test" }] }],
    ["oversized provider", { ...input, expected: [{ ...scope, provider: "a".repeat(65) }] }],
    ["invalid rate version", { ...input, usage: [{ ...usage, rateVersion: "" }] }],
    ["invalid unit", { ...input, rates: [{ ...rate, unit: "requests\n" }] }],
    ["uppercase digest", { ...input, usage: [{ ...usage, eventDigest: "A".repeat(64) }] }],
    ["short digest", { ...input, usage: [{ ...usage, chapterDigest: "b".repeat(63) }] }],
    ["nonhex digest", { ...input, invoices: [{ ...invoice, lineDigest: "g".repeat(64) }] }],
    ["previous month usage", { ...input, usage: [{ ...usage, occurredAt: start - 1 }] }],
    ["next month usage", { ...input, usage: [{ ...usage, occurredAt: end }] }],
    ["fractional timestamp", { ...input, usage: [{ ...usage, occurredAt: start + 0.5 }] }],
    ["invoice period mismatch", { ...input, invoices: [{ ...invoice, month: "2024-03" }] }],
    [
      "invoice environment mismatch",
      { ...input, invoices: [{ ...invoice, environment: "production" }] },
    ],
    ["unsafe quantity", { ...input, usage: [{ ...usage, units: Number.MAX_SAFE_INTEGER + 1 }] }],
    ["negative quantity", { ...input, usage: [{ ...usage, units: -1 }] }],
    ["string quantity", { ...input, usage: [{ ...usage, units: "1" }] }],
    ["fractional rate", { ...input, rates: [{ ...rate, usdMicros: 0.5 }] }],
    ["zero denominator", { ...input, rates: [{ ...rate, perUnits: 0 }] }],
    ["nonfinite invoice", { ...input, invoices: [{ ...invoice, usdMicros: Infinity }] }],
    ["NaN usage", { ...input, usage: [{ ...usage, units: NaN }] }],
    ["sparse usage", { ...input, usage: Array(1) }],
    ["no active scopes", { ...input, expected: [] }],
    ["duplicate scope", { ...input, expected: [scope, scope] }],
    ["duplicate rate", { ...input, rates: [rate, rate] }],
    ["conflicting rate", { ...input, rates: [rate, { ...rate, perUnits: 2 }] }],
  ])("rejects %s with a generic error", (_description, invalid) => {
    expect(() => parseCostInput(invalid)).toThrow(/^Invalid cost input$/);
  });

  it("rejects accessor fields without reading them or exposing their contents", () => {
    let read = false;
    const unsafe = Object.defineProperty({ ...input }, "expected", {
      get() {
        read = true;
        throw new Error("synthetic-sensitive-value");
      },
    });
    expect(() => parseCostInput(unsafe)).toThrow(/^Invalid cost input$/);
    expect(read).toBe(false);
  });
});
