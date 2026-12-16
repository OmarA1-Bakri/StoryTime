import { z } from "zod";
import {
  type ChapterTurnUsage,
  chapterTurnProcessingRequests,
  chapterTurnStages,
} from "./chapterTurnProcessing";
import { deliveryUsageSchema } from "./deliveryUsage";

export type ChapterTurnStage = (typeof chapterTurnStages)[number];

const count = z.number().int().safe().nonnegative();
const stageUsageSummarySchema = z
  .object({
    stage: z.enum(chapterTurnStages),
    provider: z.literal("fixture"),
    unit: z.enum(["audio_ms", "request"]),
    units: count,
    failed: count,
    blocked: count,
  })
  .strict()
  .refine(({ stage, unit }) => unit === (stage === "stt" ? "audio_ms" : "request"));

export const turnUsageSummarySchema = z
  .object({
    attempts: count,
    failedAttempts: count,
    retries: count,
    unmeasuredAttempts: count,
    stages: z.array(stageUsageSummarySchema).max(chapterTurnStages.length),
    estimatedUsd: z.null(),
    reconciledUsd: z.null(),
  })
  .strict()
  .refine(({ attempts, failedAttempts, retries, unmeasuredAttempts, stages }) => {
    const measuredAttempts = attempts - unmeasuredAttempts;
    return (
      failedAttempts <= attempts &&
      retries <= attempts &&
      measuredAttempts >= 0 &&
      stages.every(({ stage, failed, blocked }, index) => {
        const previous = stages[index - 1];
        return (
          failed + blocked <= measuredAttempts &&
          (!previous ||
            chapterTurnStages.indexOf(previous.stage) < chapterTurnStages.indexOf(stage))
        );
      })
    );
  });

export const compositionUsageSchema = z
  .object({
    attempts: count.min(1).max(3),
    sealedAttempts: count,
    measuredChildren: count,
    unmeasuredChildren: count,
    observedCpuMicros: count.nullable(),
  })
  .strict()
  .refine(
    ({ attempts, sealedAttempts, measuredChildren, unmeasuredChildren, observedCpuMicros }) => {
      const children = measuredChildren + unmeasuredChildren;
      return (
        sealedAttempts <= attempts &&
        children >= sealedAttempts &&
        children <= 128 * attempts &&
        (measuredChildren === 0
          ? observedCpuMicros === null
          : observedCpuMicros !== null && observedCpuMicros <= 86_400_000_000 * measuredChildren)
      );
    },
  );

export type CompositionUsage = z.infer<typeof compositionUsageSchema>;

const maxTrackRecordings = 64;
const maxTrackRuntimeNs = 9_223_372_036_854_775_807n;

export const egressUsageSchema = z
  .object({
    measuredRecordings: count.max(maxTrackRecordings),
    unmeasuredRecordings: count.max(maxTrackRecordings),
    observedRuntimeNs: z
      .string()
      .regex(/^(?:0|[1-9][0-9]{0,20})$/)
      .nullable(),
  })
  .strict()
  .transform((usage, context) => {
    const { measuredRecordings, unmeasuredRecordings, observedRuntimeNs } = usage;
    const recordings = measuredRecordings + unmeasuredRecordings;
    if (recordings < 1 || recordings > maxTrackRecordings) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Expected between 1 and 64 track recordings",
      });
    }
    const validRuntime =
      measuredRecordings === 0
        ? observedRuntimeNs === null
        : observedRuntimeNs !== null &&
          BigInt(observedRuntimeNs) <= BigInt(measuredRecordings) * maxTrackRuntimeNs;
    if (!validRuntime) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["observedRuntimeNs"],
        message: "Observed runtime must match the measured recording count",
      });
    }
    return usage;
  });

export type EgressUsage = z.infer<typeof egressUsageSchema>;

const maxParticipantConnections = 512;

export const participantUsageSchema = z
  .object({
    measuredConnections: count.max(maxParticipantConnections),
    unmeasuredConnections: count.max(maxParticipantConnections),
    observedParticipantMs: count.nullable(),
  })
  .strict()
  .refine(
    ({ measuredConnections, unmeasuredConnections }) => {
      const total = measuredConnections + unmeasuredConnections;
      return total >= 1 && total <= maxParticipantConnections;
    },
    { message: "Expected between 1 and 512 participant connections" },
  )
  .refine(
    ({ measuredConnections, observedParticipantMs }) =>
      (measuredConnections === 0) === (observedParticipantMs === null),
    {
      path: ["observedParticipantMs"],
      message: "Observed milliseconds must match the measured connection count",
    },
  );

export type ParticipantUsage = z.infer<typeof participantUsageSchema>;

export const usageEconomicsPageSchema = z
  .object({
    chapters: z.array(
      z
        .object({
          createdAt: count,
          summary: turnUsageSummarySchema,
          deliveryUsage: deliveryUsageSchema.optional(),
          compositionUsage: compositionUsageSchema.optional(),
          egressUsage: egressUsageSchema.optional(),
          participantUsage: participantUsageSchema.optional(),
        })
        .strict(),
    ),
    nextCursor: z.string().min(1).nullable(),
  })
  .strict();

export type TurnUsageSummary = z.infer<typeof turnUsageSummarySchema>;
export type UsageEconomicsPage = z.infer<typeof usageEconomicsPageSchema>;

type SavedTurnJob = {
  _id: string;
  attempt: number;
  settlements?: readonly {
    attempt: number;
    outcome: string;
    usage: readonly ChapterTurnUsage[];
  }[];
};

const failedTurn = chapterTurnProcessingRequests.fail.shape;
const finishedUsage = chapterTurnProcessingRequests.finish.shape.output.shape.usage;
const settlementOutcome = z.union([z.literal("finished"), failedTurn.code]);
type SettlementOutcome = z.infer<typeof settlementOutcome>;
type SavedSettlement = { outcome: SettlementOutcome; usage: ChapterTurnUsage[] };

function invalidSavedUsage(): never {
  throw new Error("Invalid saved turn usage");
}

function collectAttempts(jobs: readonly SavedTurnJob[]) {
  const byJob = new Map<string, { claimed: number; settlements: Map<number, SavedSettlement> }>();
  for (const job of jobs) {
    if (!count.safeParse(job.attempt).success) invalidSavedUsage();
    const saved = byJob.get(job._id) ?? {
      claimed: job.attempt,
      settlements: new Map<number, SavedSettlement>(),
    };
    if (saved.claimed !== job.attempt) invalidSavedUsage();
    byJob.set(job._id, saved);

    let previous = 0;
    for (const settlement of job.settlements ?? []) {
      const { attempt } = settlement;
      if (
        !Number.isSafeInteger(attempt) ||
        attempt <= 0 ||
        attempt < previous ||
        attempt > saved.claimed
      ) {
        invalidSavedUsage();
      }
      previous = attempt;
      const outcome = settlementOutcome.safeParse(settlement.outcome);
      if (!outcome.success) invalidSavedUsage();
      const usageSchema = outcome.data === "finished" ? finishedUsage : failedTurn.usage;
      const usage = usageSchema.safeParse(settlement.usage);
      if (!usage.success) invalidSavedUsage();

      const receipt = { outcome: outcome.data, usage: usage.data };
      const existing = saved.settlements.get(attempt);
      if (existing && JSON.stringify(existing) !== JSON.stringify(receipt)) invalidSavedUsage();
      saved.settlements.set(attempt, receipt);
    }
  }
  return byJob;
}

export function summarizeTurnUsage(jobs: readonly SavedTurnJob[]): TurnUsageSummary {
  let attempts = 0;
  let retries = 0;
  let failedAttempts = 0;
  let measuredAttempts = 0;
  const stages = new Map<ChapterTurnStage, TurnUsageSummary["stages"][number]>();

  for (const { claimed, settlements } of collectAttempts(jobs).values()) {
    attempts += claimed;
    retries += Math.max(0, claimed - 1);
    for (const { outcome, usage } of settlements.values()) {
      if (outcome !== "finished") failedAttempts += 1;
      if (usage.length > 0) measuredAttempts += 1;
      for (const { stage, provider, unit, units, status } of usage) {
        const stageSummary = stages.get(stage) ?? {
          stage,
          provider,
          unit,
          units: 0,
          failed: 0,
          blocked: 0,
        };
        stageSummary.units += units;
        if (status === "failed") stageSummary.failed += 1;
        if (status === "blocked") stageSummary.blocked += 1;
        stages.set(stage, stageSummary);
      }
    }
  }

  const summary = turnUsageSummarySchema.safeParse({
    attempts,
    failedAttempts,
    retries,
    unmeasuredAttempts: attempts - measuredAttempts,
    stages: chapterTurnStages.flatMap((stage) => stages.get(stage) ?? []),
    estimatedUsd: null,
    reconciledUsd: null,
  });
  if (!summary.success) invalidSavedUsage();
  return summary.data;
}
