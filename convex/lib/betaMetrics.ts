export type BetaFamily = ReadonlyArray<{
  createdAt: number;
  completedAt?: number;
  firstReplayReportedAt?: number;
}>;

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const FIRST_UTC_MONDAY = 4 * DAY_MS;
const REPEAT_WINDOW_MS = 14 * DAY_MS;

function isTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function summarizeBeta(
  families: readonly BetaFamily[],
  weekStart: number,
  reportingSince: number,
  now: number,
) {
  if (
    !isTimestamp(now) ||
    !isTimestamp(reportingSince) ||
    reportingSince > now ||
    !isTimestamp(weekStart) ||
    weekStart % WEEK_MS !== FIRST_UTC_MONDAY ||
    now - weekStart < WEEK_MS
  ) {
    return null;
  }

  const inWeek = (timestamp: number) => timestamp >= weekStart && timestamp - weekStart < WEEK_MS;
  let familiesWithCompletion = 0;
  let weeklyCompletedChapters = 0;
  let weeklyCreatingOrCompletingFamilies = 0;
  let replayEligibleChapters = 0;
  let replayReportedWithin7Days = 0;
  let replayWindowOpen = 0;
  let replayBeforeCoverage = 0;
  let repeatEligibleFamilies = 0;
  let secondWithin14Days = 0;
  let repeatWindowOpen = 0;

  for (const family of families) {
    let activeThisWeek = false;
    let firstCompletion: number | undefined;
    let secondCompletion: number | undefined;

    for (const { createdAt, completedAt, firstReplayReportedAt } of family) {
      if (!isTimestamp(createdAt) || createdAt > now) return null;
      if (inWeek(createdAt)) activeThisWeek = true;
      if (completedAt === undefined) {
        if (firstReplayReportedAt !== undefined) return null;
        continue;
      }
      if (!isTimestamp(completedAt) || completedAt < createdAt || completedAt > now) {
        return null;
      }
      if (
        firstReplayReportedAt !== undefined &&
        (!isTimestamp(firstReplayReportedAt) ||
          firstReplayReportedAt < completedAt ||
          firstReplayReportedAt > now)
      ) {
        return null;
      }

      if (inWeek(completedAt)) {
        activeThisWeek = true;
        weeklyCompletedChapters++;
      }
      if (firstCompletion === undefined || completedAt < firstCompletion) {
        secondCompletion = firstCompletion;
        firstCompletion = completedAt;
      } else if (secondCompletion === undefined || completedAt < secondCompletion) {
        secondCompletion = completedAt;
      }

      if (completedAt < reportingSince) {
        replayBeforeCoverage++;
      } else if (now - completedAt < WEEK_MS) {
        replayWindowOpen++;
      } else {
        replayEligibleChapters++;
        if (firstReplayReportedAt !== undefined && firstReplayReportedAt - completedAt <= WEEK_MS) {
          replayReportedWithin7Days++;
        }
      }
    }

    if (activeThisWeek) weeklyCreatingOrCompletingFamilies++;
    if (firstCompletion === undefined) continue;
    familiesWithCompletion++;
    if (now - firstCompletion < REPEAT_WINDOW_MS) {
      repeatWindowOpen++;
    } else {
      repeatEligibleFamilies++;
      if (
        secondCompletion !== undefined &&
        secondCompletion - firstCompletion <= REPEAT_WINDOW_MS
      ) {
        secondWithin14Days++;
      }
    }
  }

  return {
    weekStart,
    eligibleFamilies: families.length,
    familiesWithCompletion,
    weeklyCompletedChapters,
    weeklyCreatingOrCompletingFamilies,
    weeklyChaptersPerCreatingOrCompletingFamily:
      weeklyCreatingOrCompletingFamilies === 0
        ? null
        : weeklyCompletedChapters / weeklyCreatingOrCompletingFamilies,
    replayEligibleChapters,
    replayReportedWithin7Days,
    replayWindowOpen,
    replayBeforeCoverage,
    repeatEligibleFamilies,
    secondWithin14Days,
    repeatWindowOpen,
  };
}
