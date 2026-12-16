import { describe, expect, it } from "vitest";
import { summarizeBeta, type BetaFamily } from "../../../convex/lib/betaMetrics";

const day = 86_400_000;
const week = 7 * day;
const monday = Date.UTC(2026, 11, 7);
const weekEnd = monday + week;
const now = weekEnd + 3 * week;
const reportingSince = monday;

function completed(completedAt: number, firstReplayReportedAt?: number): BetaFamily[number] {
  return {
    createdAt: completedAt,
    completedAt,
    ...(firstReplayReportedAt === undefined ? {} : { firstReplayReportedAt }),
  };
}

describe("retained beta metrics", () => {
  it("returns exactly the flat aggregate contract for an empty cohort", () => {
    expect(summarizeBeta([], monday, reportingSince, weekEnd)).toEqual({
      weekStart: monday,
      eligibleFamilies: 0,
      familiesWithCompletion: 0,
      weeklyCompletedChapters: 0,
      weeklyCreatingOrCompletingFamilies: 0,
      weeklyChaptersPerCreatingOrCompletingFamily: null,
      replayEligibleChapters: 0,
      replayReportedWithin7Days: 0,
      replayWindowOpen: 0,
      replayBeforeCoverage: 0,
      repeatEligibleFamilies: 0,
      secondWithin14Days: 0,
      repeatWindowOpen: 0,
    });
  });

  it("counts weekly creation or completion once per family in a half-open UTC week", () => {
    const families: BetaFamily[] = [
      [
        { createdAt: monday - 1, completedAt: monday },
        completed(weekEnd - 1),
        { createdAt: monday + 1, completedAt: weekEnd },
      ],
      [{ createdAt: monday }],
      [{ createdAt: weekEnd - 1 }],
      [{ createdAt: monday - 1 }, { createdAt: weekEnd }, completed(monday - 1)],
      [completed(weekEnd + 1)],
      [],
    ];

    expect(summarizeBeta(families, monday, reportingSince, now)).toMatchObject({
      eligibleFamilies: 6,
      familiesWithCompletion: 3,
      weeklyCompletedChapters: 2,
      weeklyCreatingOrCompletingFamilies: 3,
      weeklyChaptersPerCreatingOrCompletingFamily: 2 / 3,
    });
  });

  it("returns a numeric zero for weekly activity consisting only of creation", () => {
    expect(summarizeBeta([[{ createdAt: monday }]], monday, reportingSince, weekEnd)).toMatchObject(
      {
        weeklyCompletedChapters: 0,
        weeklyCreatingOrCompletingFamilies: 1,
        weeklyChaptersPerCreatingOrCompletingFamily: 0,
      },
    );
  });

  it.each([-1, 0, 1])("handles a snapshot %i ms from weekly closure", (offset) => {
    const result = summarizeBeta([], monday, reportingSince, weekEnd + offset);
    if (offset < 0) expect(result).toBeNull();
    else expect(result).toMatchObject({ weekStart: monday });
  });

  it.each([-1, 1, day])("rejects a UTC week start shifted by %i ms", (offset) => {
    expect(summarizeBeta([], monday + offset, reportingSince, now)).toBeNull();
  });

  it("counts replay reporting only for mature completions within coverage", () => {
    const maturityCutoff = now - week;
    const deadline = reportingSince + week;
    const family = [
      completed(reportingSince - 1, reportingSince + 1),
      completed(reportingSince, deadline - 1),
      completed(reportingSince, deadline),
      completed(reportingSince, deadline + 1),
      completed(reportingSince + 1),
      completed(maturityCutoff - 1),
      completed(maturityCutoff, now),
      completed(maturityCutoff + 1, maturityCutoff + 1),
      completed(now),
    ];

    expect(summarizeBeta([family], monday, reportingSince, now)).toMatchObject({
      replayBeforeCoverage: 1,
      replayEligibleChapters: 6,
      replayReportedWithin7Days: 3,
      replayWindowOpen: 2,
    });
  });

  it("uses the first two retained completions, including ties and out-of-order inputs", () => {
    const repeatWindow = 2 * week;
    const cutoff = now - repeatWindow;
    const first = cutoff - day;
    const tied = Object.freeze([Object.freeze(completed(first)), Object.freeze(completed(first))]);
    const unordered = Object.freeze([
      completed(first + repeatWindow + 1),
      completed(first),
      completed(first + repeatWindow - 1),
    ]);
    const families = Object.freeze([
      tied,
      unordered,
      [completed(cutoff), completed(now)],
      [completed(cutoff + 1), completed(cutoff + 2)],
      [completed(first), completed(first + repeatWindow + 1)],
      [completed(cutoff - 1), { createdAt: cutoff }],
      [],
    ]);

    expect(summarizeBeta(families, monday, now, now)).toMatchObject({
      eligibleFamilies: 7,
      familiesWithCompletion: 6,
      repeatEligibleFamilies: 5,
      secondWithin14Days: 3,
      repeatWindowOpen: 1,
    });
    expect(unordered.map(({ completedAt }) => completedAt)).toEqual([
      first + repeatWindow + 1,
      first,
      first + repeatWindow - 1,
    ]);
  });

  it("accepts epoch zero and safe timestamps near the integer limit", () => {
    const lastSafeMs = Number.MAX_SAFE_INTEGER;
    expect(
      summarizeBeta(
        [[completed(0, 0), completed(lastSafeMs - week), completed(lastSafeMs)]],
        monday,
        0,
        lastSafeMs,
      ),
    ).toMatchObject({
      replayEligibleChapters: 2,
      replayReportedWithin7Days: 1,
      replayWindowOpen: 1,
      repeatEligibleFamilies: 1,
      secondWithin14Days: 0,
    });
  });

  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid timestamps (%s) at each position",
    (invalid) => {
      expect(summarizeBeta([], invalid, reportingSince, now)).toBeNull();
      expect(summarizeBeta([], monday, invalid, now)).toBeNull();
      expect(summarizeBeta([], monday, reportingSince, invalid)).toBeNull();
      expect(summarizeBeta([[{ createdAt: invalid }]], monday, reportingSince, now)).toBeNull();
      expect(
        summarizeBeta([[{ createdAt: monday, completedAt: invalid }]], monday, reportingSince, now),
      ).toBeNull();
      expect(summarizeBeta([[completed(monday, invalid)]], monday, reportingSince, now)).toBeNull();
    },
  );

  const invalidChapters: BetaFamily = [
    { createdAt: now + 1 },
    { createdAt: monday, completedAt: now + 1 },
    { createdAt: monday, completedAt: monday - 1 },
    { createdAt: monday, firstReplayReportedAt: monday },
    completed(monday, monday - 1),
    completed(monday, now + 1),
  ];
  it.each(invalidChapters)("rejects an impossible chapter timestamp order (%j)", (chapter) => {
    expect(summarizeBeta([[completed(monday)], [chapter]], monday, reportingSince, now)).toBeNull();
  });

  it("rejects a reporting-coverage date after the snapshot", () => {
    expect(summarizeBeta([], monday, now + 1, now)).toBeNull();
  });
});
