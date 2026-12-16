import { describe, expect, it } from "vitest";
import type { ChapterTurnUsage } from "./chapterTurnProcessing";
import {
  type CompositionUsage,
  type EgressUsage,
  type ParticipantUsage,
  compositionUsageSchema,
  egressUsageSchema,
  participantUsageSchema,
  summarizeTurnUsage,
  usageEconomicsPageSchema,
} from "./index";

function usage(units: number, status: ChapterTurnUsage["status"] = "succeeded"): ChapterTurnUsage {
  return {
    stage: "stt",
    provider: "fixture",
    model: "fixture-stt",
    unit: "audio_ms",
    units,
    status,
    costMicros: 0,
  };
}

const requests: ChapterTurnUsage[] = (
  ["transcript_safety", "story", "story_safety", "image", "image_safety"] as const
).map((stage) => ({ ...usage(1), stage, unit: "request" }));

const failed = { attempt: 1, outcome: "timeout", usage: [usage(150, "failed")] };
const finished = { attempt: 3, outcome: "finished", usage: [usage(300), ...requests] };

describe("saved turn usage aggregation", () => {
  it("counts duplicate attempts once and keeps partial failed and blocked usage", () => {
    const job = {
      _id: "turn-with-retries",
      attempt: 3,
      settlements: [failed, { ...failed }, finished],
    };
    const blocked = { ...requests[0]!, status: "blocked" as const };
    const jobWithBlockedStage = {
      _id: "turn-with-block",
      attempt: 1,
      settlements: [{ attempt: 1, outcome: "blocked", usage: [usage(30), blocked] }],
    };
    const summary = summarizeTurnUsage([jobWithBlockedStage, job, { ...job }]);
    expect(summary).toEqual({
      attempts: 4,
      failedAttempts: 2,
      retries: 2,
      unmeasuredAttempts: 1,
      stages: [
        { stage: "stt", provider: "fixture", unit: "audio_ms", units: 480, failed: 1, blocked: 0 },
        ...requests.map(({ stage, provider, unit }) => ({
          stage,
          provider,
          unit,
          units: stage === "transcript_safety" ? 2 : 1,
          failed: 0,
          blocked: stage === "transcript_safety" ? 1 : 0,
        })),
      ],
      estimatedUsd: null,
      reconciledUsd: null,
    });
    expect(summarizeTurnUsage([job, jobWithBlockedStage])).toEqual(summary);
    expect(JSON.stringify(summary)).not.toMatch(/turn-with|fixture-stt|costMicros/);
  });

  it("counts missing and empty measurements while preserving a measured zero", () => {
    const summary = summarizeTurnUsage([
      {
        _id: "empty",
        attempt: 1,
        settlements: [{ attempt: 1, outcome: "source_unavailable", usage: [] }],
      },
      { _id: "missing", attempt: 1 },
      {
        _id: "measured-zero",
        attempt: 1,
        settlements: [{ ...failed, usage: [usage(0, "failed")] }],
      },
      { _id: "never-claimed", attempt: 0 },
    ]);
    expect(summary).toEqual({
      attempts: 3,
      failedAttempts: 2,
      retries: 0,
      unmeasuredAttempts: 2,
      stages: [
        { stage: "stt", provider: "fixture", unit: "audio_ms", units: 0, failed: 1, blocked: 0 },
      ],
      estimatedUsd: null,
      reconciledUsd: null,
    });
  });

  it.each([
    ["conflicting usage", [failed, { ...failed, usage: [usage(200, "failed")] }]],
    ["conflicting outcomes", [failed, { ...failed, outcome: "interrupted" }]],
    ["settlements out of order", [finished, failed]],
    ["settlements beyond the claimed attempt", [{ ...failed, attempt: 4 }]],
    ["unrecognized settlement outcomes", [{ ...failed, outcome: "unrecognized" }]],
    ["stages out of order", [{ ...failed, usage: [requests[0]!, usage(50)] }]],
    ["a measurement after a failed stage", [{ ...failed, usage: [...failed.usage, requests[0]!] }]],
    ["mixed units", [{ ...failed, usage: [{ ...usage(1), unit: "request" as const }] }]],
  ] as const)("rejects %s", (_label, settlements) => {
    expect(() => summarizeTurnUsage([{ _id: "one-job", attempt: 3, settlements }])).toThrow(
      "Invalid saved turn usage",
    );
  });

  it("rejects inconsistent job bounds for the same job", () => {
    expect(() =>
      summarizeTurnUsage([
        { _id: "same-job", attempt: 1 },
        { _id: "same-job", attempt: 2 },
      ]),
    ).toThrow("Invalid saved turn usage");
  });
});

const observedComposition = {
  attempts: 2,
  sealedAttempts: 1,
  measuredChildren: 7,
  unmeasuredChildren: 6,
  observedCpuMicros: 1_455_000,
} satisfies CompositionUsage;

describe("composition usage", () => {
  it.each([
    ["a measured zero in an unsealed attempt", { sealedAttempts: 0, observedCpuMicros: 0 }],
    ["only unmeasured children", { measuredChildren: 0, observedCpuMicros: null }],
    [
      "claims without observations or seals",
      { sealedAttempts: 0, measuredChildren: 0, unmeasuredChildren: 0, observedCpuMicros: null },
    ],
    [
      "the maximum observation count and subtotal",
      {
        attempts: 3,
        sealedAttempts: 3,
        measuredChildren: 384,
        unmeasuredChildren: 0,
        observedCpuMicros: 33_177_600_000_000,
      },
    ],
  ])("accepts %s", (_label, fields) => {
    const aggregate = { ...observedComposition, ...fields };
    expect(compositionUsageSchema.parse(aggregate)).toEqual(aggregate);
  });

  it.each([
    ["zero claims", { attempts: 0 }],
    ["too many claims", { attempts: 4 }],
    ["more seals than claims", { sealedAttempts: 3 }],
    [
      "fewer observations than seals",
      { sealedAttempts: 2, measuredChildren: 1, unmeasuredChildren: 0 },
    ],
    ["too many observations for the claimed attempts", { unmeasuredChildren: 250 }],
    ["negative counts", { unmeasuredChildren: -1 }],
    ["fractional counts", { sealedAttempts: 0.5 }],
    ["unsafe counts", { measuredChildren: Number.MAX_SAFE_INTEGER + 1 }],
    ["a subtotal without measurements", { measuredChildren: 0, observedCpuMicros: 0 }],
    ["measurements without a subtotal", { observedCpuMicros: null }],
    [
      "a subtotal above the per-child bound",
      { measuredChildren: 1, observedCpuMicros: 86_400_000_001 },
    ],
    ["negative CPU observations", { observedCpuMicros: -1 }],
    ["fractional CPU observations", { observedCpuMicros: 0.5 }],
    ["unverified prices", { estimatedUsd: 0 }],
  ])("rejects %s", (_label, fields) => {
    expect(compositionUsageSchema.safeParse({ ...observedComposition, ...fields }).success).toBe(
      false,
    );
  });
});

const observedEgress = {
  measuredRecordings: 1,
  unmeasuredRecordings: 1,
  observedRuntimeNs: "1",
} satisfies EgressUsage;

describe("egress usage", () => {
  it.each([
    ["a one-nanosecond subtotal with one missing measurement", observedEgress],
    ["a measured zero", { measuredRecordings: 1, unmeasuredRecordings: 0, observedRuntimeNs: "0" }],
    [
      "one unmeasured recording",
      { measuredRecordings: 0, unmeasuredRecordings: 1, observedRuntimeNs: null },
    ],
    [
      "the maximum unmeasured count",
      { measuredRecordings: 0, unmeasuredRecordings: 64, observedRuntimeNs: null },
    ],
    [
      "the exact single-recording limit",
      { ...observedEgress, observedRuntimeNs: "9223372036854775807" },
    ],
    [
      "the full aggregate bound",
      {
        measuredRecordings: 64,
        unmeasuredRecordings: 0,
        observedRuntimeNs: "590295810358705651648",
      },
    ],
  ])("accepts %s", (_label, fields) => {
    expect(egressUsageSchema.parse(fields)).toEqual(fields);
  });

  it.each([
    ["no dispatched recordings", { measuredRecordings: 0, unmeasuredRecordings: 0 }],
    ["a total above 64", { measuredRecordings: 33, unmeasuredRecordings: 32 }],
    ["a count above 64", { unmeasuredRecordings: 65 }],
    ["a negative count", { unmeasuredRecordings: -1 }],
    ["a fractional count", { measuredRecordings: 1.5 }],
    ["an unsafe count", { measuredRecordings: Number.MAX_SAFE_INTEGER + 1 }],
    ["a numeric string count", { unmeasuredRecordings: "1" }],
    ["a null runtime with measurements", { observedRuntimeNs: null }],
    ["a zero runtime without measurements", { measuredRecordings: 0, observedRuntimeNs: "0" }],
    ["a subtotal 1 ns above the measured capacity", { observedRuntimeNs: "9223372036854775808" }],
    [
      "a subtotal 1 ns above the full bound",
      {
        measuredRecordings: 64,
        unmeasuredRecordings: 0,
        observedRuntimeNs: "590295810358705651649",
      },
    ],
    ["a numeric runtime", { observedRuntimeNs: 1 }],
    ["an absent runtime", { observedRuntimeNs: undefined }],
    ["an unknown field", { egressId: "private-egress" }],
    ["a price", { estimatedUsd: 0 }],
  ])("rejects %s", (_label, fields) => {
    expect(egressUsageSchema.safeParse({ ...observedEgress, ...fields }).success).toBe(false);
  });

  it.each(["", "00", "01", "-1", "+1", "1.0", "1e3", "0x1", " 1", "1\n", "１", "1".repeat(22)])(
    "rejects malformed or oversized decimals (%j)",
    (observedRuntimeNs) => {
      expect(egressUsageSchema.safeParse({ ...observedEgress, observedRuntimeNs }).success).toBe(
        false,
      );
    },
  );
});

const observedParticipants = {
  measuredConnections: 1,
  unmeasuredConnections: 1,
  observedParticipantMs: 40_000,
} satisfies ParticipantUsage;

describe("participant usage", () => {
  it.each([
    ["mixed coverage", observedParticipants],
    [
      "a single measured zero",
      { measuredConnections: 1, unmeasuredConnections: 0, observedParticipantMs: 0 },
    ],
    [
      "a single unmeasured connection",
      { measuredConnections: 0, unmeasuredConnections: 1, observedParticipantMs: null },
    ],
    [
      "the exact combined connection limit",
      { ...observedParticipants, unmeasuredConnections: 511 },
    ],
    [
      "the exact observed subtotal limit",
      { ...observedParticipants, observedParticipantMs: Number.MAX_SAFE_INTEGER },
    ],
  ])("accepts %s", (_label, fields) => {
    expect(participantUsageSchema.parse(fields)).toEqual(fields);
  });

  it.each([
    [
      "no connections",
      { measuredConnections: 0, unmeasuredConnections: 0, observedParticipantMs: null },
    ],
    ["a combined total above 512", { measuredConnections: 256, unmeasuredConnections: 257 }],
    ["a count above 512", { unmeasuredConnections: 513 }],
    ["a negative count", { unmeasuredConnections: -1 }],
    ["a fractional count", { measuredConnections: 0.5 }],
    ["an unsafe count", { measuredConnections: Number.MAX_SAFE_INTEGER + 1 }],
    ["a numeric string count", { unmeasuredConnections: "1" }],
    ["a null subtotal with measurements", { observedParticipantMs: null }],
    ["a measured zero without measurements", { measuredConnections: 0, observedParticipantMs: 0 }],
    ["a missing subtotal", { observedParticipantMs: undefined }],
    ["a negative subtotal", { observedParticipantMs: -1 }],
    ["a fractional subtotal", { observedParticipantMs: 0.5 }],
    ["an unsafe subtotal", { observedParticipantMs: Number.MAX_SAFE_INTEGER + 1 }],
    ["a numeric string subtotal", { observedParticipantMs: "40000" }],
    ["a connection identifier", { connectionId: "private-connection" }],
    ["a price", { estimatedUsd: 0 }],
  ])("rejects %s", (_label, fields) => {
    expect(participantUsageSchema.safeParse({ ...observedParticipants, ...fields }).success).toBe(
      false,
    );
  });
});

describe("usage economics page", () => {
  const summary = {
    attempts: 0,
    failedAttempts: 0,
    retries: 0,
    unmeasuredAttempts: 0,
    stages: [],
    estimatedUsd: null,
    reconciledUsd: null,
  };

  it("accepts only an aggregate per chapter timestamp and an opaque or null cursor", () => {
    const chapters = [{ createdAt: 1_800_000_000_000, summary }];
    expect(usageEconomicsPageSchema.parse({ chapters, nextCursor: "opaque-cursor" })).toEqual({
      chapters,
      nextCursor: "opaque-cursor",
    });
    expect(usageEconomicsPageSchema.parse({ chapters: [], nextCursor: null })).toEqual({
      chapters: [],
      nextCursor: null,
    });
  });

  it("preserves all optional usage aggregates alongside legacy chapters", () => {
    const page = {
      chapters: [
        {
          createdAt: 1,
          summary,
          deliveryUsage: {
            tickets: 2,
            providerAccepted: 1,
            providerRejected: 1,
            unregistered: 0,
            unavailable: 0,
            foregroundAcks: 1,
            videoBytes: 4096,
            captionsBytes: 128,
            thumbnailBytes: 256,
          },
          compositionUsage: observedComposition,
          egressUsage: observedEgress,
          participantUsage: observedParticipants,
        },
        { createdAt: 0, summary },
      ],
      nextCursor: null,
    };
    expect(usageEconomicsPageSchema.parse(page)).toEqual(page);
  });

  it.each([
    ["chapter identifiers", { chapterId: "private-chapter" }],
    ["chapter titles", { title: "private-title" }],
    ["model metadata", { summary: { ...summary, model: "fixture-stt" } }],
    ["unverified estimates", { summary: { ...summary, estimatedUsd: 0 } }],
    ["unverified reconciliation", { summary: { ...summary, reconciledUsd: 0 } }],
    ["unsafe quantities", { summary: { ...summary, attempts: Number.MAX_SAFE_INTEGER + 1 } }],
    ["null composition aggregates", { compositionUsage: null }],
    ["composition history details", { compositionUsage: { ...observedComposition, history: [] } }],
    ["null egress aggregates", { egressUsage: null }],
    ["egress history details", { egressUsage: { ...observedEgress, history: [] } }],
    ["malformed egress subtotals", { egressUsage: { ...observedEgress, observedRuntimeNs: "01" } }],
    ["null participant aggregates", { participantUsage: null }],
    ["participant history details", { participantUsage: { ...observedParticipants, history: [] } }],
    [
      "mixed stage units",
      {
        summary: {
          ...summary,
          stages: [
            { stage: "stt", provider: "fixture", unit: "request", units: 1, failed: 0, blocked: 0 },
          ],
        },
      },
    ],
  ])("rejects %s", (_label, fields) => {
    expect(
      usageEconomicsPageSchema.safeParse({
        chapters: [{ createdAt: 0, summary, ...fields }],
        nextCursor: null,
      }).success,
    ).toBe(false);
  });
});
