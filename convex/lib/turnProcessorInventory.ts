import { z } from "zod";
import { chapterTurnMaxAttempts } from "../../packages/validators/src/chapterTurnProcessing";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { registerProcessorDeletionTarget } from "./processorDeletion";
import { sha256, syntheticTurnTargetDigest } from "./turnProcessorRetention";

type Request = Doc<"chapterDeletionRequests">;
type Progress = Doc<"chapterPurgeProgress">;
type Job = Doc<"chapterTurnJobs">;
type Target = Doc<"chapterProcessorDeletionTargets">;
type Context = Pick<MutationCtx, "db">;

const retentionSchema = z
  .array(
    z
      .object({
        attempt: z.number().int().min(1).max(chapterTurnMaxAttempts),
        mode: z.enum(["delete", "expiry"]),
        targetDigest: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict(),
  )
  .min(1)
  .max(chapterTurnMaxAttempts);

async function savedObligations(request: Request, job: Job) {
  if (job.processorRetention === undefined) return [];
  if (
    job.chapterId !== request.chapterId ||
    job.callId !== request.callId ||
    job.environment !== request.environment ||
    job.processingMode !== "synthetic" ||
    !Number.isSafeInteger(job.attempt)
  )
    return null;

  const retention = retentionSchema.safeParse(job.processorRetention);
  if (!retention.success) return null;
  const byAttempt = new Map<number, (typeof retention.data)[number]>();
  for (const entry of retention.data) {
    const { attempt, mode, targetDigest } = entry;
    const previous = byAttempt.get(attempt);
    if (
      attempt > job.attempt ||
      (previous && previous.mode !== mode) ||
      targetDigest !== (await syntheticTurnTargetDigest(job, attempt, mode))
    )
      return null;
    byAttempt.set(attempt, entry);
  }
  return [...byAttempt.values()];
}

async function matchingConfirmation(target: Target, now: number) {
  const { settlement, expiryDeadline } = target;
  const state = target.mode === "expiry" ? "expiry_confirmed" : "confirmed";
  if (
    target.phase !== "verify" ||
    !settlement ||
    settlement.state !== state ||
    !Number.isSafeInteger(target.attempt) ||
    target.attempt < 1 ||
    settlement.attempt !== target.attempt ||
    !Number.isSafeInteger(settlement.settledAt) ||
    settlement.settledAt > now ||
    (target.mode === "expiry" &&
      (expiryDeadline === undefined ||
        !Number.isSafeInteger(expiryDeadline) ||
        settlement.settledAt < expiryDeadline))
  )
    return false;

  const expected = await sha256(
    `storytime:synthetic-processor-deletion:v1:${target.operationDigest}:${target.targetDigest}:${state}`,
  );
  return settlement.evidenceDigest === expected;
}

async function reconcileJob(
  ctx: Context,
  request: Request,
  job: Job,
  step: "wait" | "content",
  now: number,
) {
  const obligations = await savedObligations(request, job);
  if (!obligations) return false;
  for (const { mode, targetDigest } of obligations) {
    const rows = await ctx.db
      .query("chapterProcessorDeletionTargets")
      .withIndex("by_deletion_target", (q) =>
        q.eq("deletionId", request._id).eq("targetDigest", targetDigest),
      )
      .take(2);
    const target = rows[0];
    if (
      rows.length > 1 ||
      (target && (target.mode !== mode || target.targetDigest !== targetDigest)) ||
      (step === "content" && target?.state !== "confirmed")
    )
      return false;
    // Registration validates the full deletion binding and the existing operation digest.
    const targetId = await registerProcessorDeletionTarget(
      ctx,
      { deletionId: request._id, chapterId: request.chapterId, mode, targetDigest },
      now,
    );
    if (!targetId || (target?.state === "confirmed" && !(await matchingConfirmation(target, now))))
      return false;
  }
  return true;
}

export async function inventoryTurnProcessors(
  ctx: Context,
  request: Request,
  progress: Progress,
  batch: number,
  now: number,
) {
  const page = await ctx.db
    .query("chapterTurnJobs")
    .withIndex("by_chapter", (q) => q.eq("chapterId", request.chapterId))
    .paginate({
      cursor: progress.turnProcessorCursor ?? null,
      numItems: batch,
      maximumRowsRead: batch,
    });
  let held = progress.turnProcessorCursor !== undefined && progress.turnProcessorHeld === true;
  for (const job of page.page) {
    if (!(await reconcileJob(ctx, request, job, "wait", now))) held = true;
  }
  if (!page.isDone || progress.turnProcessorCursor !== undefined || progress.turnProcessorHeld) {
    await ctx.db.patch(progress._id, {
      turnProcessorCursor: page.isDone ? undefined : page.continueCursor,
      turnProcessorHeld: !page.isDone && held ? true : undefined,
    });
  }
  return { finished: page.isDone, held };
}

export async function canEraseTurnJobs(ctx: Context, request: Request, jobs: Job[], now: number) {
  for (const job of jobs) {
    if (!(await reconcileJob(ctx, request, job, "content", now))) return false;
  }
  return true;
}
