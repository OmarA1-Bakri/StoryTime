# Retained beta metrics

Use `betaMetrics:retainedSnapshot` from trusted Convex server tooling in a synthetic development or test deployment. It is an internal query with no public client endpoint. The result contains aggregate counts, one weekly ratio, and the week start. Keep nominated IDs inside the synthetic environment.

Example arguments for a synthetic fixture (replace the placeholder with a valid fixture family ID):

```json
{
  "familyIds": ["<synthetic Convex family ID>"],
  "environment": "test",
  "weekStart": 1767571200000,
  "reportingSince": 1767571200000
}
```

Use nonnegative safe integers in UTC epoch milliseconds. `weekStart` is Monday 00:00 UTC. The weekly interval includes that instant and excludes the next Monday 00:00 UTC. The entire week must have elapsed by server time. Set `reportingSince` to the verified start of playback-report coverage for the fixture, at or before server time. Coverage applies to replay eligibility only. Every count beyond the weekly fields uses the retained cohort snapshot through server time.

| Measure                        | How to read it                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retained cohort completion     | Divide `familiesWithCompletion` by `eligibleFamilies`. The cohort consists of eligible nominated families, including those with no retained chapter or no activity. A family contributes once after its first retained completion. This denominator measures a nominated cohort and cannot establish outcomes for invitations.                                                                                   |
| Weekly chapter frequency       | Divide `weeklyCompletedChapters` by `weeklyCreatingOrCompletingFamilies`. The latter counts each family that created or completed a retained chapter that week once, including creation without completion. This is the snapshot's activity proxy for the PRD's active-family metric. The returned weekly ratio is `null` for a zero denominator.                                                                |
| Seven-day replay reports       | Divide `replayReportedWithin7Days` by `replayEligibleChapters`. A completion at or after `reportingSince` enters the denominator once its seven-day window closes. A first accepted report at exactly seven days counts. `replayWindowOpen` counts covered completions still maturing, even if they already have a report. `replayBeforeCoverage` counts earlier completions and excludes them from both groups. |
| Fourteen-day repeat completion | Divide `secondWithin14Days` by `repeatEligibleFamilies`. A family enters the denominator once 14 days elapse after its first retained completion. A second distinct retained completion at or before the 14-day deadline counts, including tied completion timestamps. `repeatWindowOpen` counts families whose first completion is still maturing, even if they already have a second.                          |

Treat any zero-denominator rate as unavailable. A valid no-activity cohort can have eligible families with no completions. If all nominations are excluded, the result has zero counts and a `null` weekly ratio.

Completion uses the immutable server timestamp of verified replay publication for a retained `READY` chapter. Retries of the same publication keep that timestamp. Replay reports use the server timestamp of the first accepted authorized player report. Missing, failed, and late reports can leave a mature chapter in the denominator without a counted report. Native player controls lack a direct seek signal, so the client infers continuous progress from position and elapsed time. A seek consistent with expected progress can be ambiguous. Treat the count as reported playback progress. It cannot establish who watched or how much they watched.

## Invalid or changing results

Nominate 1–20 distinct existing synthetic families. The loader allows up to 400 indexed chapter rows and 400 indexed publication rows per snapshot. Chapter rows count toward the budget even when they are tombstones or belong to the other environment. Publication rows count for the selected environment. Inactive or deleted families and families with inactive, disabled, or deleted owners are excluded. Deleting and deleted chapters and chapters in another environment are excluded from the counts. Quarantine and purge can change a rerun of a closed week, including which retained completion anchors repeat timing.

A top-level `null` means the snapshot failed validation and has no partial counts. Check the nominations, timestamps, environment, and budgets. An argument outside the declared schema can fail Convex validation before the query handler runs. If the arguments are valid, inspect synthetic fixtures for missing or conflicting family, owner, call, or publication records and invalid timestamp ordering. Fix the fixture or explicitly narrow the nomination for an over-budget cohort. Record any cohort change alongside the result so readers can interpret denominator changes.

## Worked example

The week and coverage both start January 5, 2026 at 00:00 UTC. Freeze server time for the arithmetic at February 2, 2026 at 00:00 UTC. The fixture below uses eligible families in cohort order A–E. C creates an unfinished chapter. D completes after the selected week. E has no retained chapters.

```js
const weekStart = Date.UTC(2026, 0, 5);
const at = (day) => weekStart + day * 86_400_000;
const reportingSince = weekStart;
const now = at(28);
const families = [
  [
    { createdAt: at(-14), completedAt: at(-13) },
    { createdAt: at(0), completedAt: at(1), firstReplayReportedAt: at(8) },
  ],
  [{ createdAt: at(2), completedAt: at(4) }],
  [{ createdAt: at(6) }],
  [{ createdAt: at(8), completedAt: at(24), firstReplayReportedAt: at(25) }],
  [],
];
```

A, B, and D have a completion, so the cohort rate is 3/5. A and B complete one chapter each during the week, and C enters the weekly denominator through creation, giving 2/3. Of the two mature, covered chapters, A's report at exactly seven days counts and B has no report, giving 1/2. A's older completion predates coverage and D's replay window is open. A and B have mature first completions and A's second comes exactly 14 days later, giving 1/2. D's repeat window is open.

```json
{
  "weekStart": 1767571200000,
  "eligibleFamilies": 5,
  "familiesWithCompletion": 3,
  "weeklyCompletedChapters": 2,
  "weeklyCreatingOrCompletingFamilies": 3,
  "weeklyChaptersPerCreatingOrCompletingFamily": 0.6666666666666666,
  "replayEligibleChapters": 2,
  "replayReportedWithin7Days": 1,
  "replayWindowOpen": 1,
  "replayBeforeCoverage": 1,
  "repeatEligibleFamilies": 2,
  "secondWithin14Days": 1,
  "repeatWindowOpen": 1
}
```
