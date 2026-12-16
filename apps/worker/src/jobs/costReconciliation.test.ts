import { describe, expect, it } from "vitest";
import type { CostInput, Invoice, Rate, Scope, Usage } from "./costInput";
import { reconcileCosts } from "./costReconciliation";

const stt = { provider: "provider-a", category: "stt" } satisfies Scope;
const llm = { provider: "provider-a", category: "llm" } satisfies Scope;
const otherStt = { provider: "provider-b", category: "stt" } satisfies Scope;
const eventDigest = "a".repeat(64);
const chapterDigest = "b".repeat(64);
const lineDigest = "c".repeat(64);
const rateFor = (scope: Scope, changes: Partial<Rate> = {}): Rate => ({
  ...scope,
  rateVersion: "v1",
  unit: "unit",
  usdMicros: 1,
  perUnits: 1,
  ...changes,
});
const usageFor = (scope: Scope, changes: Partial<Usage> = {}): Usage => ({
  ...scope,
  eventDigest,
  chapterDigest,
  occurredAt: Date.UTC(2026, 6, 1),
  rateVersion: "v1",
  unit: "unit",
  units: 100,
  ...changes,
});
const invoiceFor = (scope: Scope, changes: Partial<Invoice> = {}): Invoice => ({
  ...scope,
  month: "2026-07",
  environment: "test",
  lineDigest,
  usdMicros: 100,
  ...changes,
});

function evidence(changes: Partial<CostInput> = {}): CostInput {
  return {
    month: "2026-07",
    environment: "test",
    currency: "USD",
    expected: [stt],
    usage: [usageFor(stt)],
    rates: [rateFor(stt)],
    invoices: [invoiceFor(stt)],
    ...changes,
  };
}

describe("reconcileCosts", () => {
  it.each([
    [95, "within_tolerance"],
    [105, "within_tolerance"],
    [94, "outside_tolerance"],
    [106, "outside_tolerance"],
  ])("compares %i estimated micros against a 100-micro invoice", (units, status) => {
    const result = reconcileCosts(evidence({ usage: [usageFor(stt, { units })] }));
    expect(result.status).toBe(status);
    expect(result.total).toEqual({
      status,
      estimatedUsdMicros: String(units),
      invoicedUsdMicros: "100",
    });
    expect(result.scopes).toEqual([{ ...stt, ...result.total }]);
  });

  it("compares before rounding the estimate or percentage", () => {
    const result = reconcileCosts(
      evidence({
        usage: [usageFor(stt, { units: 10501 })],
        rates: [rateFor(stt, { perUnits: 100 })],
      }),
    );
    expect(result.total.estimatedUsdMicros).toBe("105");
    expect(result.status).toBe("outside_tolerance");
  });

  it.each([llm, otherStt])("does not let opposing scope errors cancel for %j", (scope) => {
    const result = reconcileCosts(
      evidence({
        expected: [stt, scope],
        usage: [
          usageFor(stt, { units: 110 }),
          usageFor(scope, { eventDigest: "d".repeat(64), units: 90 }),
        ],
        rates: [rateFor(stt), rateFor(scope)],
        invoices: [invoiceFor(stt), invoiceFor(scope, { lineDigest: "e".repeat(64) })],
      }),
    );
    expect(result.total).toEqual({
      status: "within_tolerance",
      estimatedUsdMicros: "200",
      invoicedUsdMicros: "200",
    });
    expect(result.status).toBe("outside_tolerance");
    expect(result.discrepancies.scopesOutsideTolerance).toBe(2);
  });

  it.each([
    [{ usage: [] }, { scopesMissingUsage: 1 }, null, "100"],
    [{ invoices: [] }, { scopesMissingInvoice: 1 }, "100", null],
    [{ rates: [] }, { usageMissingRate: 1 }, null, "100"],
    [{ rates: [rateFor(stt, { unit: "other" })] }, { usageMissingRate: 1 }, null, "100"],
    [{ rates: [rateFor(stt, { rateVersion: "v2" })] }, { usageMissingRate: 1 }, null, "100"],
    [
      { usage: [usageFor(stt), usageFor(stt, { eventDigest: "d".repeat(64), units: null })] },
      { usageWithUnknownUnits: 1 },
      null,
      "100",
    ],
  ] satisfies Array<[Partial<CostInput>, object, string | null, string | null]>)(
    "reports incomplete evidence for %j",
    (changes, discrepancies, estimated, invoiced) => {
      const result = reconcileCosts(evidence({ ...changes }));
      expect(result.status).toBe("incomplete");
      expect(result.discrepancies).toMatchObject(discrepancies);
      expect(result.total.estimatedUsdMicros).toBe(estimated);
      expect(result.total.invoicedUsdMicros).toBe(invoiced);
    },
  );

  it("counts and omits unexpected scopes", () => {
    const result = reconcileCosts(
      evidence({
        usage: [usageFor(stt), usageFor(otherStt, { eventDigest: "d".repeat(64) })],
        rates: [rateFor(stt), rateFor(otherStt)],
        invoices: [invoiceFor(stt), invoiceFor(otherStt, { lineDigest: "e".repeat(64) })],
      }),
    );
    expect(result.status).toBe("incomplete");
    expect(result.discrepancies).toMatchObject({
      unexpectedUsage: 1,
      unexpectedRates: 1,
      unexpectedInvoiceLines: 1,
    });
    expect(result.total.estimatedUsdMicros).toBeNull();
    expect(result.total.invoicedUsdMicros).toBeNull();
    expect(JSON.stringify(result)).not.toContain(otherStt.provider);
  });

  it("blocks reconciliation when only a rate has an unexpected scope", () => {
    const result = reconcileCosts(evidence({ rates: [rateFor(stt), rateFor(otherStt)] }));
    expect(result.status).toBe("incomplete");
    expect(result.discrepancies.unexpectedRates).toBe(1);
  });

  it("deduplicates reordered exact replays and counts distinct attempts and invoice lines", () => {
    const event = usageFor(stt, { units: 50 });
    const { units, ...fields } = event;
    const reorderedEvent = { units, ...fields };
    const line = invoiceFor(stt, { usdMicros: 50 });
    const input = evidence({
      expected: [stt, llm],
      usage: [
        event,
        reorderedEvent,
        usageFor(stt, { eventDigest: "d".repeat(64), units: 50 }),
        usageFor(llm, { eventDigest: "e".repeat(64) }),
      ],
      rates: [rateFor(stt), rateFor(llm)],
      invoices: [
        line,
        { ...line },
        invoiceFor(stt, { lineDigest: "f".repeat(64), usdMicros: 50 }),
        invoiceFor(llm, { lineDigest: "0".repeat(64) }),
      ],
    });
    const result = reconcileCosts(input);
    expect(result.status).toBe("within_tolerance");
    expect(result.total.estimatedUsdMicros).toBe("200");
    expect(result.total.invoicedUsdMicros).toBe("200");
    expect(
      reconcileCosts({
        ...input,
        expected: [...input.expected].reverse(),
        usage: [...input.usage].reverse(),
        rates: [...input.rates].reverse(),
        invoices: [...input.invoices].reverse(),
      }),
    ).toEqual(result);
    const serialized = JSON.stringify(result);
    for (const digest of [eventDigest, chapterDigest, lineDigest]) {
      expect(serialized).not.toContain(digest);
    }
  });

  it.each([
    { usage: [usageFor(stt), usageFor(stt, { units: 99 })] },
    { usage: [usageFor(stt), usageFor(otherStt)] },
    { usage: [usageFor(stt), usageFor(stt, { chapterDigest: "f".repeat(64) })] },
    { invoices: [invoiceFor(stt), invoiceFor(stt, { usdMicros: 99 })] },
    { invoices: [invoiceFor(stt), invoiceFor(otherStt)] },
  ])("rejects conflicting digest reuse with a generic error", (changes) => {
    expect(() => reconcileCosts(evidence(changes))).toThrow(/^Invalid cost input$/);
  });

  it.each([
    [0, "within_tolerance"],
    [1, "outside_tolerance"],
  ])("requires exact equality against an explicit zero invoice for %i units", (units, status) => {
    const result = reconcileCosts(
      evidence({
        usage: [usageFor(stt, { units })],
        invoices: [invoiceFor(stt, { usdMicros: 0 })],
      }),
    );
    expect(result.status).toBe(status);
  });

  it("does not interpret absent usage as zero for a zero invoice", () => {
    const result = reconcileCosts(
      evidence({ usage: [], invoices: [invoiceFor(stt, { usdMicros: 0 })] }),
    );
    expect(result.status).toBe("incomplete");
    expect(result.total.estimatedUsdMicros).toBeNull();
  });

  it("retains fractional charges across rates and scopes before half-up display rounding", () => {
    const result = reconcileCosts(
      evidence({
        expected: [stt, llm],
        usage: [
          usageFor(stt, { units: 1 }),
          usageFor(stt, { eventDigest: "d".repeat(64), units: 1, rateVersion: "v2" }),
          usageFor(llm, { eventDigest: "e".repeat(64), units: 1 }),
        ],
        rates: [
          rateFor(stt, { perUnits: 3 }),
          rateFor(stt, { perUnits: 6, rateVersion: "v2" }),
          rateFor(llm, { perUnits: 2 }),
        ],
        invoices: [invoiceFor(stt), invoiceFor(llm, { lineDigest: "e".repeat(64) })],
      }),
    );
    expect(result.scopes.map((scope) => scope.estimatedUsdMicros)).toEqual(["1", "1"]);
    expect(result.total.estimatedUsdMicros).toBe("1");
  });

  it("serializes sums and products above the safe integer limit exactly", () => {
    const large = Number.MAX_SAFE_INTEGER;
    const result = reconcileCosts(
      evidence({
        usage: [
          usageFor(stt, { units: large }),
          usageFor(stt, { eventDigest: "d".repeat(64), units: large }),
        ],
        rates: [rateFor(stt, { usdMicros: large, perUnits: large })],
        invoices: [
          invoiceFor(stt, { usdMicros: large }),
          invoiceFor(stt, { lineDigest: "e".repeat(64), usdMicros: large }),
        ],
      }),
    );
    expect(result.status).toBe("within_tolerance");
    expect(result.total.estimatedUsdMicros).toBe("18014398509481982");
    expect(result.total.invoicedUsdMicros).toBe("18014398509481982");
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it("rejects invalid input at the public entry point without echoing it", () => {
    expect(() => reconcileCosts({ ...evidence(), unexpected: "fixture marker" })).toThrow(
      /^Invalid cost input$/,
    );
  });
});
