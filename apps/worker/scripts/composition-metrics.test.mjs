import { describe, expect, it } from "vitest";

import { summarizeComposition } from "./composition-metrics.mjs";

function sample(index, overrides = {}) {
  return {
    id: `manifest-${index}`,
    ready: true,
    elapsedMs: 10,
    maxAbsSyncMs: 0,
    storedBytes: 10,
    computeMs: 2.5,
    ...overrides,
  };
}

function batch(count = 100) {
  return Array.from({ length: count }, (_, index) => sample(index));
}

describe("summarizeComposition", () => {
  it("passes at the sample-count, success-rate, p95, and sync limits", () => {
    const samples = batch().map((entry) => ({ ...entry, elapsedMs: 300_000, maxAbsSyncMs: 250 }));
    samples[99] = sample(99, {
      ready: false,
      elapsedMs: 900_000,
      maxAbsSyncMs: null,
      storedBytes: 17,
      computeMs: 13.5,
    });

    expect(summarizeComposition(samples)).toEqual({
      attempts: 100,
      successes: 99,
      successRate: 0.99,
      p95ReadyMs: 300_000,
      maxAbsSyncMs: 250,
      storedBytes: 1007,
      computeMs: 261,
      passes: true,
    });
  });

  it.each([
    ["sample count", batch(99)],
    [
      "success rate",
      batch().map((entry, index) => (index < 2 ? { ...entry, ready: false } : entry)),
    ],
    ["ready latency", batch().map((entry) => ({ ...entry, elapsedMs: 300_000.01 }))],
    ["sync offset", [...batch(99), sample(99, { maxAbsSyncMs: 250.01 })]],
    ["missing ready sync", [...batch(99), sample(99, { maxAbsSyncMs: null })]],
    [
      "measured sync offset from a failed attempt",
      [...batch(99), sample(99, { ready: false, maxAbsSyncMs: 250.01 })],
    ],
  ])("fails for %s", (_reason, samples) => {
    expect(summarizeComposition(samples).passes).toBe(false);
  });

  it("uses the nearest rank over ready times and preserves the input order", () => {
    const samples = [
      sample(20, { ready: false, elapsedMs: 0, maxAbsSyncMs: null }),
      ...Array.from({ length: 20 }, (_, index) =>
        Object.freeze(sample(index, { elapsedMs: 20 - index })),
      ),
    ];
    Object.freeze(samples);

    expect(summarizeComposition(samples).p95ReadyMs).toBe(19);
    expect(summarizeComposition(samples.slice(0, 20)).p95ReadyMs).toBe(20);
    expect(samples[1].elapsedMs).toBe(20);
  });

  it("keeps all failed attempts and their costs when nothing becomes ready", () => {
    expect(
      summarizeComposition([
        sample(1, { ready: false, maxAbsSyncMs: null }),
        sample(2, { ready: false, maxAbsSyncMs: null, storedBytes: 2, computeMs: 1 }),
      ]),
    ).toEqual({
      attempts: 2,
      successes: 0,
      successRate: 0,
      p95ReadyMs: null,
      maxAbsSyncMs: null,
      storedBytes: 12,
      computeMs: 3.5,
      passes: false,
    });
  });

  it("reports an empty benchmark without any latency or sync measurement", () => {
    expect(summarizeComposition([])).toEqual({
      attempts: 0,
      successes: 0,
      successRate: 0,
      p95ReadyMs: null,
      maxAbsSyncMs: null,
      storedBytes: 0,
      computeMs: 0,
      passes: false,
    });
  });

  it("rejects duplicate IDs even when the duplicated attempt failed", () => {
    expect(() => summarizeComposition([sample(1), sample(1, { ready: false })])).toThrow(
      "Duplicate composition sample ID at index 1",
    );
  });

  it.each([
    ["empty ID", { id: "" }],
    ["whitespace-only ID", { id: " " }],
    ["padded ID", { id: " manifest-1" }],
    ["numeric ID", { id: 1 }],
    ["nonfinite ID", { id: Number.NaN }],
    ["non-boolean ready flag", { ready: "true" }],
    ["numeric string latency", { elapsedMs: "10" }],
    ["negative latency", { elapsedMs: -1 }],
    ["NaN latency", { elapsedMs: Number.NaN }],
    ["infinite sync", { maxAbsSyncMs: Infinity }],
    ["negative sync magnitude", { maxAbsSyncMs: -1 }],
    ["unreported sync field", { maxAbsSyncMs: undefined }],
    ["fractional bytes", { storedBytes: 1.5 }],
    ["unsafe bytes", { storedBytes: Number.MAX_SAFE_INTEGER + 1 }],
    ["negative bytes", { storedBytes: -1 }],
    ["infinite bytes", { storedBytes: Infinity }],
    ["infinite occupancy", { computeMs: Infinity }],
    ["negative occupancy", { computeMs: -1 }],
    ["extra field", { extra: true }],
  ])("rejects %s", (_reason, overrides) => {
    expect(() => summarizeComposition([sample(1, overrides)])).toThrow(TypeError);
  });

  it("rejects a missing field, sparse samples, and non-array input", () => {
    const incomplete = sample(1);
    delete incomplete.maxAbsSyncMs;
    expect(() => summarizeComposition([incomplete])).toThrow(TypeError);
    expect(() => summarizeComposition(Array(1))).toThrow(TypeError);
    expect(() => summarizeComposition({})).toThrow(TypeError);
  });

  it.each([
    ["bytes", { storedBytes: Number.MAX_SAFE_INTEGER }],
    ["occupancy", { computeMs: Number.MAX_VALUE }],
  ])("rejects aggregate overflow for %s", (_reason, overrides) => {
    expect(() => summarizeComposition([sample(1, overrides), sample(2, overrides)])).toThrow(
      RangeError,
    );
  });
});
