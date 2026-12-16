import { describe, expect, it } from "vitest";
import {
  chapterCompositionCommandSchema,
  compositionObservationSchema,
} from "./chapterComposition";

const observation = { stage: "render", cpuMicros: 0 };
const command = {
  op: "compute",
  lease: { jobId: "job", attemptId: "attempt", leaseId: "lease" },
  observations: [observation],
  sealed: false,
};

describe("composition compute commands", () => {
  it("accepts cumulative observations in close order, including repeated stages and unknown CPU", () => {
    const observations = [
      observation,
      { stage: "thumbnail", cpuMicros: 86_400_000_000 },
      { stage: "replayProbe", cpuMicros: null },
      { stage: "replayDecode", cpuMicros: 1 },
      { stage: "thumbnailVerify", cpuMicros: 2 },
      observation,
    ];
    expect(chapterCompositionCommandSchema.parse(command)).toEqual(command);
    const sealed = { ...command, observations, sealed: true };
    expect(chapterCompositionCommandSchema.parse(sealed)).toEqual(sealed);
    const full = { ...command, observations: Array.from({ length: 128 }, () => observation) };
    expect(chapterCompositionCommandSchema.parse(full)).toEqual(full);
  });

  it.each([-1, 1.5, 86_400_000_001, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, "1", undefined])(
    "rejects invalid CPU microseconds %s",
    (cpuMicros) => {
      expect(compositionObservationSchema.safeParse({ ...observation, cpuMicros }).success).toBe(
        false,
      );
    },
  );

  it.each([
    { observations: [] },
    { observations: Array.from({ length: 129 }, () => observation) },
    { observations: [{ ...observation, stage: "other" }] },
    { observations: [{ ...observation, stderr: "synthetic diagnostics" }] },
    { sealed: "false" },
    { sealed: undefined },
    { lease: { ...command.lease, unexpected: true } },
    { unexpected: true },
  ])("rejects invalid command fields %j", (fields) => {
    expect(chapterCompositionCommandSchema.safeParse({ ...command, ...fields }).success).toBe(
      false,
    );
  });
});
