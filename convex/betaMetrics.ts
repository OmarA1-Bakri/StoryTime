import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
import { loadBetaCohort } from "./lib/betaCohort";
import { summarizeBeta } from "./lib/betaMetrics";

export const retainedSnapshot = internalQuery({
  args: {
    familyIds: v.array(v.id("families")),
    environment: v.union(v.literal("development"), v.literal("test")),
    weekStart: v.number(),
    reportingSince: v.number(),
  },
  returns: v.union(
    v.null(),
    v.object({
      weekStart: v.number(),
      eligibleFamilies: v.number(),
      familiesWithCompletion: v.number(),
      weeklyCompletedChapters: v.number(),
      weeklyCreatingOrCompletingFamilies: v.number(),
      weeklyChaptersPerCreatingOrCompletingFamily: v.union(v.number(), v.null()),
      replayEligibleChapters: v.number(),
      replayReportedWithin7Days: v.number(),
      replayWindowOpen: v.number(),
      replayBeforeCoverage: v.number(),
      repeatEligibleFamilies: v.number(),
      secondWithin14Days: v.number(),
      repeatWindowOpen: v.number(),
    }),
  ),
  handler: async (ctx, { familyIds, environment, weekStart, reportingSince }) => {
    if (familyIds.length < 1 || familyIds.length > 20) return null;
    if (new Set(familyIds).size !== familyIds.length) return null;

    const now = Date.now();
    // The empty snapshot checks the reporting window before loading any family data.
    const emptySnapshot = summarizeBeta([], weekStart, reportingSince, now);
    if (emptySnapshot === null) return null;

    const families = await loadBetaCohort(ctx, familyIds, environment);
    if (families === null) return null;
    return families.length === 0
      ? emptySnapshot
      : summarizeBeta(families, weekStart, reportingSince, now);
  },
});
