import type { z } from "zod";
import {
  chapterIllustrationKey,
  chapterIllustrationLocalStoreIdSchema,
  chapterIllustrationRequests,
} from "../../packages/validators/src/chapterIllustration";
import {
  chapterTurnMaxAttempts,
  chapterTurnProcessingRequests as requests,
  chapterTurnProcessingResponses as responses,
  chapterTurnReadyLimit,
  syntheticChapterTurnEnvironment,
  type ChapterTurnLease,
} from "../../packages/validators/src/chapterTurnProcessing";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { reviewSampleScene } from "./chapterSampleScene";
import {
  blockJobAtBoundary,
  claimSampleJob,
  invalidateTurnJob,
  publishSubmittedTurn,
  readSubmittedTurn,
} from "./chapterTurns";
import { sha256, syntheticTurnTargetDigest } from "./turnProcessorRetention";

type Job = Doc<"chapterTurnJobs">;
type Command<K extends keyof typeof requests> = Omit<z.infer<(typeof requests)[K]>, "jobId"> & {
  jobId: Id<"chapterTurnJobs">;
};
type Fence = Command<"heartbeat">;
type Current = NonNullable<Awaited<ReturnType<typeof readSubmittedTurn>>>;
type Settlement = NonNullable<Job["settlements"]>[number];
type ProcessorRetention = NonNullable<Job["processorRetention"]>[number];
type Illustration = NonNullable<Job["illustration"]>;
type IllustrationReference = NonNullable<Command<"finish">["output"]["image"]["illustration"]>;
type IllustrationFence = Fence & { localStoreId?: string };
type IllustrationCommand<K extends keyof typeof chapterIllustrationRequests> = IllustrationFence &
  Pick<z.infer<(typeof chapterIllustrationRequests)[K]>, "image">;

const leaseMs = 4_000;
const retryMs = 750;

function syntheticTurnRetentionMode() {
  const mode = process.env.STORYTIME_SYNTHETIC_PROCESSOR_RETENTION;
  return mode === undefined || mode === "delete" || mode === "expiry" ? mode : null;
}

export async function listWorkerTurnJobs(ctx: QueryCtx, limit: number | undefined, now: number) {
  const environment = syntheticChapterTurnEnvironment(process.env);
  if (
    !environment ||
    syntheticTurnRetentionMode() === null ||
    !requests.listReady.safeParse({ limit }).success
  )
    return { jobIds: [] };
  const jobs = await ctx.db
    .query("chapterTurnJobs")
    .withIndex("by_mode_due", (q) =>
      q
        .eq("environment", environment)
        .eq("processingMode", "synthetic")
        .gt("dueAt", 0)
        .lte("dueAt", now),
    )
    .take(limit ?? chapterTurnReadyLimit);
  return { jobIds: jobs.map((job) => job._id) };
}

async function workerJob(ctx: MutationCtx, jobId: Job["_id"]) {
  const environment = syntheticChapterTurnEnvironment(process.env);
  if (!environment) return null;
  const job = await ctx.db.get(jobId);
  return job?.processingMode === "synthetic" && job.environment === environment ? job : null;
}

function activeFence(job: Job, fence: Fence, now: number) {
  return (
    job.status === "running" &&
    job.workerId === fence.workerId &&
    job.leaseToken === fence.leaseToken &&
    (job.leaseUntil ?? 0) > now &&
    job.fallbackAt > now
  );
}

async function recheck(ctx: MutationCtx, job: Job, now: number) {
  if (await blockJobAtBoundary(ctx, job, now)) return null;
  const current = await readSubmittedTurn(ctx, job, now);
  if (!current) await invalidateTurnJob(ctx, job, now);
  return current;
}

function leaseFor(job: Job, current: Current, fence: Fence): ChapterTurnLease {
  const { interval } = current.submitted;
  const seal = {
    status: "submitted" as const,
    turnId: job.turnId,
    sealedBatonVersion: job.batonVersion,
    authorityRevision: interval.authorityRevision,
    track: {
      environment: job.environment,
      callId: job.callId,
      chapterId: job.chapterId,
      recordingId: current.turn.recordingId,
      segmentId: interval.segmentId,
      speaker: current.turn.role,
      participantSid: interval.participantSid,
      trackSid: interval.trackSid,
    },
    startMs: interval.startOffsetMs,
    endMs: interval.endOffsetMs,
  };
  const seed = Object.fromEntries(
    current.story.setup.choices.map(({ category, optionId }) => [category, optionId]),
  );
  const { job: lease } = responses.claim.parse({
    job: {
      ...fence,
      attempt: job.attempt,
      leaseUntil: job.leaseUntil,
      fallbackAt: job.fallbackAt,
      ageBand: current.authority.profile.ageBand,
      seed,
      seal,
    },
  });
  if (!lease) throw new Error("Turn lease missing");
  return lease;
}

async function renew(
  ctx: MutationCtx,
  job: Job,
  current: Current,
  fence: Fence,
  now: number,
  retention?: ProcessorRetention,
) {
  const leaseUntil = Math.min(now + leaseMs, job.fallbackAt);
  const patch = {
    status: "running" as const,
    attempt: job.attempt,
    workerId: fence.workerId,
    leaseToken: fence.leaseToken,
    leaseUntil,
    heartbeatAt: now,
    dueAt: leaseUntil,
    ...(retention ? { processorRetention: [...(job.processorRetention ?? []), retention] } : {}),
  };
  const lease = leaseFor({ ...job, ...patch }, current, fence);
  await ctx.db.patch(job._id, patch);
  return { job: lease };
}

export async function claimWorkerTurn(ctx: MutationCtx, args: Command<"claim">, now: number) {
  if (!requests.claim.safeParse(args).success) return { job: null };
  const job = await workerJob(ctx, args.jobId);
  if (!job || (job.status !== "pending" && job.status !== "running")) return { job: null };
  if (now >= job.fallbackAt) {
    await claimSampleJob(ctx, job._id, now);
    return { job: null };
  }
  const mode = syntheticTurnRetentionMode();
  if (mode === null) return { job: null };
  if (job.status === "running" && (job.leaseUntil ?? 0) > now) {
    if (job.workerId !== args.workerId || !job.leaseToken) return { job: null };
    const current = await recheck(ctx, job, now);
    return {
      job: current ? leaseFor(job, current, { ...args, leaseToken: job.leaseToken }) : null,
    };
  }
  if (job.dueAt === undefined || job.dueAt > now) return { job: null };
  const current = await recheck(ctx, job, now);
  if (!current) return { job: null };
  if (job.attempt >= chapterTurnMaxAttempts) {
    await ctx.db.patch(job._id, {
      dueAt: job.fallbackAt,
      leaseUntil: undefined,
      workerId: undefined,
      leaseToken: undefined,
    });
    return { job: null };
  }
  const attempt = job.attempt + 1;
  // A newly issued lease creates the obligation even if its worker never reaches the processor.
  const retention: ProcessorRetention | undefined = mode
    ? { attempt, mode, targetDigest: await syntheticTurnTargetDigest(job, attempt, mode) }
    : undefined;
  return renew(
    ctx,
    { ...job, attempt },
    current,
    { ...args, leaseToken: crypto.randomUUID() },
    now,
    retention,
  );
}

export async function heartbeatWorkerTurn(ctx: MutationCtx, args: Fence, now: number) {
  if (syntheticTurnRetentionMode() === null || !requests.heartbeat.safeParse(args).success)
    return { job: null };
  const job = await workerJob(ctx, args.jobId);
  if (!job || !activeFence(job, args, now)) return { job: null };
  const current = await recheck(ctx, job, now);
  return current ? renew(ctx, job, current, args, now) : { job: null };
}

export async function illustrationKey({ environment, chapterId, turnId }: Job) {
  return chapterIllustrationKey(await sha256(JSON.stringify([environment, chapterId, turnId])));
}

export function localIllustrationStoreId() {
  const { APP_ENV, NODE_ENV, STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE: storeId } = process.env;
  if (storeId === undefined) return undefined;
  if (
    (APP_ENV !== "development" && APP_ENV !== "test") ||
    (NODE_ENV !== "development" && NODE_ENV !== "test")
  ) {
    return null;
  }
  const parsed = chapterIllustrationLocalStoreIdSchema.safeParse(storeId);
  return parsed.success ? parsed.data : null;
}

async function hasUniqueIllustrationOwner(ctx: MutationCtx, job: Job, key: string) {
  const owners = await ctx.db
    .query("chapterTurnJobs")
    .withIndex("by_illustration_key", (q) => q.eq("illustration.key", key))
    .take(2);
  return owners.length === 1 && owners[0]._id === job._id;
}

async function saveWorkerIllustration(
  ctx: MutationCtx,
  fence: IllustrationFence,
  image: Illustration,
  now: number,
): Promise<{ accepted: boolean }> {
  const job = await workerJob(ctx, fence.jobId);
  if (!job || !activeFence(job, fence, now) || syntheticTurnRetentionMode() === null)
    return { accepted: false };
  const current = await recheck(ctx, job, now);
  if (!current) return { accepted: false };

  const { localStoreId } = fence;
  const configuredStoreId = localIllustrationStoreId();
  if (configuredStoreId === null || configuredStoreId !== localStoreId) return { accepted: false };

  const key = await illustrationKey(job);
  if (image.key !== key) return { accepted: false };

  const saved = job.illustration;
  if (saved) {
    if (
      job.illustrationLocalStoreId !== localStoreId ||
      saved.key !== key ||
      saved.sha256 !== image.sha256 ||
      saved.byteLength !== image.byteLength ||
      saved.width !== image.width ||
      saved.height !== image.height ||
      saved.contentType !== image.contentType ||
      (saved.version === null && job.illustrationStoreGeneration !== undefined) ||
      (localStoreId !== undefined && !(await hasUniqueIllustrationOwner(ctx, job, key)))
    )
      return { accepted: false };
    if (image.version === null || saved.version === image.version) return { accepted: true };
    if (saved.version !== null) return { accepted: false };
  } else {
    if (
      image.version !== null ||
      job.illustrationStoreGeneration !== undefined ||
      job.illustrationLocalStoreId !== undefined
    )
      return { accepted: false };
    if (localStoreId !== undefined) {
      const owner = await ctx.db
        .query("chapterTurnJobs")
        .withIndex("by_illustration_key", (q) => q.eq("illustration.key", key))
        .first();
      if (owner) return { accepted: false };
    }
  }

  await ctx.db.patch(job._id, {
    illustration: { ...image, key },
    ...(!saved && localStoreId !== undefined ? { illustrationLocalStoreId: localStoreId } : {}),
  });
  return { accepted: true };
}

export async function reserveWorkerIllustration(
  ctx: MutationCtx,
  args: IllustrationCommand<"reserve">,
  now: number,
) {
  const parsed = chapterIllustrationRequests.reserve.safeParse(args);
  if (!parsed.success) return { accepted: false };
  return saveWorkerIllustration(ctx, args, { ...parsed.data.image, version: null }, now);
}

export async function confirmWorkerIllustration(
  ctx: MutationCtx,
  args: IllustrationCommand<"confirm">,
  now: number,
) {
  const parsed = chapterIllustrationRequests.confirm.safeParse(args);
  if (!parsed.success) return { accepted: false };
  return saveWorkerIllustration(ctx, args, parsed.data.image, now);
}

async function hasConfirmedIllustration(
  ctx: MutationCtx,
  job: Job,
  reference: IllustrationReference,
) {
  const image = chapterIllustrationRequests.confirm.shape.image.safeParse(job.illustration);
  if (
    syntheticTurnRetentionMode() === null ||
    !image.success ||
    image.data.sha256 !== reference.sha256 ||
    image.data.version !== reference.version ||
    image.data.key !== (await illustrationKey(job))
  )
    return false;

  return hasUniqueIllustrationOwner(ctx, job, image.data.key);
}

function matchesReceipt(
  job: Job,
  workerId: string,
  leaseDigest: string,
  outcome: Settlement["outcome"],
  usage: Settlement["usage"],
  sceneDigest?: string,
) {
  return (
    job.settlements?.some(
      (receipt) =>
        receipt.workerId === workerId &&
        receipt.leaseDigest === leaseDigest &&
        receipt.outcome === outcome &&
        receipt.sceneDigest === sceneDigest &&
        receipt.usage.length === usage.length &&
        receipt.usage.every((entry, index) => {
          const other = usage[index];
          return (
            entry.stage === other.stage &&
            entry.status === other.status &&
            entry.model === other.model &&
            entry.units === other.units &&
            entry.unit === other.unit
          );
        }),
    ) ?? false
  );
}

async function settle(
  ctx: MutationCtx,
  fence: Fence,
  outcome: Settlement["outcome"],
  usage: Settlement["usage"],
  now: number,
  scene?: { digest: string; illustration?: IllustrationReference },
) {
  const job = await workerJob(ctx, fence.jobId);
  if (!job) return { accepted: false } as const;
  const sceneDigest = scene?.digest;
  const leaseDigest = await sha256(fence.leaseToken);
  const replay = matchesReceipt(job, fence.workerId, leaseDigest, outcome, usage, sceneDigest);
  if (!replay && !activeFence(job, fence, now)) return { accepted: false } as const;
  if (scene?.illustration && !(await hasConfirmedIllustration(ctx, job, scene.illustration)))
    return { accepted: false } as const;
  if (replay) {
    const deletion = await ctx.db
      .query("chapterDeletionRequests")
      .withIndex("by_chapter", (q) => q.eq("chapterId", job.chapterId))
      .first();
    return { accepted: !deletion } as const;
  }
  const current = await recheck(ctx, job, now);
  if (!current) return { accepted: false } as const;
  const intervalMs =
    current.submitted.interval.endOffsetMs - current.submitted.interval.startOffsetMs;
  if (usage[0] && usage[0].units > intervalMs) return { accepted: false } as const;
  const receipt: Settlement = {
    attempt: job.attempt,
    workerId: fence.workerId,
    leaseDigest,
    outcome,
    usage,
    ...(sceneDigest ? { sceneDigest } : {}),
  };
  await ctx.db.patch(job._id, { settlements: [...(job.settlements ?? []), receipt] });
  return { job, current } as const;
}

export async function finishWorkerTurn(ctx: MutationCtx, args: Command<"finish">, now: number) {
  const parsed = requests.finish.safeParse(args);
  if (!parsed.success) return { accepted: false };
  const { output } = parsed.data;
  const scene = reviewSampleScene({
    art: output.image.art,
    caption: output.caption,
    review: "approved",
  });
  if (!scene) return { accepted: false };
  const { illustration } = output.image;
  const digest = await sha256(
    JSON.stringify([
      scene.art,
      scene.caption,
      scene.fallback,
      ...(illustration ? [[illustration.sha256, illustration.version]] : []),
    ]),
  );
  const result = await settle(ctx, args, "finished", output.usage, now, { digest, illustration });
  if ("accepted" in result) return result;
  const illustrationJobId = illustration && !scene.fallback ? result.job._id : undefined;
  await publishSubmittedTurn(ctx, result.job, result.current, scene, now, illustrationJobId);
  return { accepted: true };
}

export async function failWorkerTurn(ctx: MutationCtx, args: Command<"fail">, now: number) {
  const parsed = requests.fail.safeParse(args);
  if (!parsed.success) return { accepted: false };
  const { code, usage } = parsed.data;
  const result = await settle(ctx, args, code, usage, now);
  if ("accepted" in result) return result;
  const { job, current } = result;
  const retryable =
    code === "provider_unavailable" || code === "source_unavailable" || code === "timeout";
  if (retryable && job.attempt < chapterTurnMaxAttempts && now + retryMs < job.fallbackAt) {
    await ctx.db.patch(job._id, {
      status: "pending",
      dueAt: now + retryMs,
      leaseUntil: undefined,
      workerId: undefined,
      leaseToken: undefined,
    });
    return { accepted: true };
  }
  const fallback = reviewSampleScene({ art: "stars", caption: "", review: "blocked" });
  if (!fallback) throw new Error("Turn fallback unavailable");
  await publishSubmittedTurn(ctx, job, current, fallback, now);
  return { accepted: true };
}
