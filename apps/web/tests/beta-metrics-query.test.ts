import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BetaFamily } from "../../../convex/lib/betaMetrics";

vi.mock("./_generated/server", async () => {
  const { internalQueryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalQuery: internalQueryGeneric };
});

const { loadBetaCohort } = vi.hoisted(() => ({
  loadBetaCohort: vi.fn<() => Promise<BetaFamily[] | null>>(),
}));

vi.mock("../../../convex/lib/betaCohort", () => ({ loadBetaCohort }));

type SnapshotArgs = {
  familyIds: string[];
  environment: "development" | "test";
  weekStart: number;
  reportingSince: number;
};

const query = await vi.importActual<{
  retainedSnapshot: {
    _handler: (ctx: object, args: SnapshotArgs) => Promise<unknown>;
    isQuery: boolean;
    isInternal: boolean;
    isPublic?: boolean;
    exportArgs: () => string;
    exportReturns: () => string;
  };
}>("../../../convex/betaMetrics");
const { retainedSnapshot } = query;

const day = 86_400_000;
const weekStart = Date.UTC(2026, 0, 5);
const now = weekStart + 28 * day;
const args: SnapshotArgs = {
  familyIds: ["synthetic_family_one", "synthetic_family_two"],
  environment: "test",
  weekStart,
  reportingSince: weekStart,
};
const ctx = {};
const snapshot = {
  weekStart,
  eligibleFamilies: 2,
  familiesWithCompletion: 1,
  weeklyCompletedChapters: 2,
  weeklyCreatingOrCompletingFamilies: 2,
  weeklyChaptersPerCreatingOrCompletingFamily: 1,
  replayEligibleChapters: 2,
  replayReportedWithin7Days: 1,
  replayWindowOpen: 0,
  replayBeforeCoverage: 0,
  repeatEligibleFamilies: 1,
  secondWithin14Days: 1,
  repeatWindowOpen: 0,
};

beforeEach(() => {
  loadBetaCohort.mockReset();
  vi.spyOn(Date, "now").mockReturnValue(now);
});

afterEach(() => vi.restoreAllMocks());

it("registers only the internal query with closed argument and return shapes", () => {
  expect(Object.keys(query)).toEqual(["retainedSnapshot"]);
  expect(retainedSnapshot.isQuery).toBe(true);
  expect(retainedSnapshot.isInternal).toBe(true);
  expect(retainedSnapshot.isPublic).toBeUndefined();

  const numeric = { type: "number" };
  const nullableNumeric = { type: "union", value: [numeric, { type: "null" }] };
  const required = (fieldType: object) => ({ fieldType, optional: false });
  expect(JSON.parse(retainedSnapshot.exportArgs())).toEqual({
    type: "object",
    value: {
      familyIds: required({ type: "array", value: { type: "id", tableName: "families" } }),
      environment: required({
        type: "union",
        value: [
          { type: "literal", value: "development" },
          { type: "literal", value: "test" },
        ],
      }),
      weekStart: required(numeric),
      reportingSince: required(numeric),
    },
  });
  expect(JSON.parse(retainedSnapshot.exportReturns())).toEqual({
    type: "union",
    value: [
      { type: "null" },
      {
        type: "object",
        value: Object.fromEntries(
          Object.keys(snapshot).map((key) => [
            key,
            required(
              key === "weeklyChaptersPerCreatingOrCompletingFamily" ? nullableNumeric : numeric,
            ),
          ]),
        ),
      },
    ],
  });
});

it("loads the nominated cohort once and returns only aggregates using one server timestamp", async () => {
  loadBetaCohort.mockResolvedValue([
    [
      {
        createdAt: weekStart,
        completedAt: weekStart + day,
        firstReplayReportedAt: weekStart + 8 * day,
      },
      { createdAt: weekStart, completedAt: weekStart + 2 * day },
    ],
    [{ createdAt: weekStart }],
  ]);
  const result = await retainedSnapshot._handler(ctx, args);
  expect(Date.now).toHaveBeenCalledTimes(1);
  expect(loadBetaCohort.mock.calls).toEqual([[ctx, args.familyIds, "test"]]);
  expect(result).toStrictEqual(snapshot);
});

it.each([
  { name: "no nominations", changes: { familyIds: [] } },
  { name: "duplicate nominations", changes: { familyIds: [args.familyIds[0], args.familyIds[0]] } },
  {
    name: "more than twenty nominations",
    changes: { familyIds: Array.from({ length: 21 }, (_, index) => `synthetic_family_${index}`) },
  },
  { name: "a non-Monday week start", changes: { weekStart: weekStart + day } },
  { name: "an open week", changes: { weekStart: now } },
  { name: "a non-finite week start", changes: { weekStart: Number.NaN } },
  { name: "future replay reporting coverage", changes: { reportingSince: now + 1 } },
  { name: "a fractional coverage timestamp", changes: { reportingSince: weekStart + 0.5 } },
])("rejects $name before cohort reads", async ({ changes }) => {
  expect(await retainedSnapshot._handler(ctx, { ...args, ...changes })).toBeNull();
  expect(loadBetaCohort).not.toHaveBeenCalled();
});

it("returns null for an ineligible nomination or a cohort read budget overflow", async () => {
  loadBetaCohort.mockResolvedValue(null);
  expect(await retainedSnapshot._handler(ctx, args)).toBeNull();
  expect(loadBetaCohort.mock.calls).toEqual([[ctx, args.familyIds, "test"]]);
});

it("accepts twenty distinct nominations and returns a zero snapshot for an empty eligible cohort", async () => {
  loadBetaCohort.mockResolvedValue([]);
  const familyIds = Array.from({ length: 20 }, (_, index) => `synthetic_family_${index}`);
  const result = await retainedSnapshot._handler(ctx, {
    ...args,
    familyIds,
    environment: "development",
  });
  expect(loadBetaCohort.mock.calls).toEqual([[ctx, familyIds, "development"]]);
  expect(result).toStrictEqual({
    ...Object.fromEntries(Object.keys(snapshot).map((key) => [key, 0])),
    weekStart,
    weeklyChaptersPerCreatingOrCompletingFamily: null,
  });
});
