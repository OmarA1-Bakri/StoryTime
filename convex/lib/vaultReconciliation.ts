import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { publicationObjects } from "./vaultInventory";

export type VaultEnvironment = Doc<"vaultInventories">["environment"];
type RecountJob = Extract<Doc<"jobs">, { kind: "RECONCILE_STORAGE" }>;
type Progress = Doc<"vaultReconciliationProgress">;
export type RecountFence = { jobId: Id<"jobs">; version: number };

const familyPageSize = 16;
const dispatchLimit = 8;
const publicationPageSize = 32;
const maxAttempts = 4;
const leaseMs = 2 * 60_000;
const retryMs = 60_000;
const failedSweepMs = 15 * 60_000;
const sweepMs = 24 * 60 * 60_000;
const workerId = "vault-reconciliation";
const kind = "RECONCILE_STORAGE";
const advanceRef = makeFunctionReference<"mutation", RecountFence>("vaultReconciliation:advance");

export function vaultEnvironment(): VaultEnvironment | null {
  const environment = process.env.APP_ENV;
  return environment === "development" || environment === "test" ? environment : null;
}

function partitionKey(environment: VaultEnvironment, familyId: Id<"families">) {
  return `reconcile-storage:${environment}:${familyId}`;
}

function partitionJobs(ctx: MutationCtx, key: string) {
  return ctx.db
    .query("jobs")
    .withIndex("by_idempotency_key_kind", (q) => q.eq("idempotencyKey", key).eq("kind", kind))
    .take(2);
}

function progressRows(ctx: MutationCtx, jobId: Id<"jobs">) {
  return ctx.db
    .query("vaultReconciliationProgress")
    .withIndex("by_job", (q) => q.eq("jobId", jobId))
    .take(2);
}

async function clearProgress(ctx: MutationCtx, rows: readonly Progress[]) {
  for (const row of rows) await ctx.db.delete(row._id);
}

function safeCount(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function canAdvance(job: RecountJob) {
  return (
    safeCount(job.version + 1) &&
    job.version >= 1 &&
    safeCount(job.attempt) &&
    job.maxAttempts === maxAttempts
  );
}

export async function discoverVaultRecounts(
  ctx: MutationCtx,
  environment: VaultEnvironment,
  now: number,
) {
  const sweeps = await ctx.db
    .query("vaultReconciliationSweeps")
    .withIndex("by_environment", (q) => q.eq("environment", environment))
    .take(2);
  if (sweeps.length > 1) return 0;
  const sweep = sweeps[0];
  const page = await ctx.db
    .query("families")
    .withIndex("by_status", (q) => q.eq("status", "active"))
    .paginate({
      cursor: sweep?.cursor ?? null,
      numItems: familyPageSize,
      maximumRowsRead: familyPageSize,
    });

  let queued = 0;
  for (const { _id: familyId } of page.page) {
    const idempotencyKey = partitionKey(environment, familyId);
    const jobs = await partitionJobs(ctx, idempotencyKey);
    const job = jobs[0];
    if (jobs.length === 0) {
      await ctx.db.insert("jobs", {
        schemaVersion: 1,
        version: 1,
        kind,
        payloadVersion: 1,
        payload: { familyId },
        environment,
        idempotencyKey,
        status: "QUEUED",
        priority: 0,
        attempt: 0,
        maxAttempts,
        notBefore: now,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      if (
        jobs.length !== 1 ||
        job.kind !== kind ||
        job.environment !== environment ||
        job.payload.familyId !== familyId ||
        !canAdvance(job) ||
        job.notBefore > now ||
        (job.status !== "COMPLETE" && job.status !== "DEAD_LETTER" && job.status !== "CANCELLED")
      )
        continue;
      await clearProgress(ctx, await progressRows(ctx, job._id));
      await ctx.db.patch(job._id, {
        version: job.version + 1,
        status: "QUEUED",
        attempt: 0,
        notBefore: now,
        lease: undefined,
        startedAt: undefined,
        completedAt: undefined,
        updatedAt: now,
      });
    }
    queued++;
  }
  const cursor = page.isDone ? null : page.continueCursor;
  if (sweep) await ctx.db.patch(sweep._id, { cursor });
  else await ctx.db.insert("vaultReconciliationSweeps", { environment, cursor });
  return queued;
}

async function finish(
  ctx: MutationCtx,
  job: RecountJob,
  rows: readonly Progress[],
  status: "COMPLETE" | "CANCELLED" | "DEAD_LETTER",
  now: number,
) {
  await clearProgress(ctx, rows);
  await ctx.db.patch(job._id, {
    version: job.version + 1,
    status,
    lease: undefined,
    notBefore: now + (status === "COMPLETE" ? sweepMs : failedSweepMs),
    completedAt: now,
    updatedAt: now,
  });
}

async function retry(ctx: MutationCtx, job: RecountJob, rows: readonly Progress[], now: number) {
  if (job.attempt >= job.maxAttempts) {
    await finish(ctx, job, rows, "DEAD_LETTER", now);
    return "dead_letter";
  }
  await ctx.db.patch(job._id, {
    version: job.version + 1,
    status: "RETRY_WAIT",
    lease: undefined,
    notBefore: now + retryMs * 2 ** Math.max(0, job.attempt - 1),
    updatedAt: now,
  });
  return "retry_wait";
}

export async function dispatchVaultRecounts(
  ctx: MutationCtx,
  environment: VaultEnvironment,
  now: number,
) {
  const due = await Promise.all(
    (["QUEUED", "RETRY_WAIT", "CLAIMED"] as const).map((status) =>
      ctx.db
        .query("jobs")
        .withIndex("by_environment_kind_status_due", (q) =>
          q
            .eq("environment", environment)
            .eq("kind", kind)
            .eq("status", status)
            .lte("notBefore", now),
        )
        .take(dispatchLimit),
    ),
  );
  const candidates = due.flat().filter((job): job is RecountJob => job.kind === kind);
  candidates.sort((a, b) => a.notBefore - b.notBefore || a._creationTime - b._creationTime);
  let dispatched = 0;
  for (const job of candidates.slice(0, dispatchLimit)) {
    if (!canAdvance(job)) {
      // An unusable fence cannot safely grant a lease. Move it out of the due window.
      await clearProgress(ctx, await progressRows(ctx, job._id));
      await ctx.db.patch(job._id, {
        status: "DEAD_LETTER",
        lease: undefined,
        completedAt: now,
        notBefore: now + failedSweepMs,
        updatedAt: now,
      });
      continue;
    }
    if (job.status === "CLAIMED") {
      if (job.lease && job.lease.expiresAt > now) {
        await ctx.db.patch(job._id, { notBefore: job.lease.expiresAt });
        continue;
      }
      await retry(ctx, job, await progressRows(ctx, job._id), now);
      continue;
    }
    if (job.attempt >= job.maxAttempts) {
      await finish(ctx, job, await progressRows(ctx, job._id), "DEAD_LETTER", now);
      continue;
    }
    const version = job.version + 1;
    const expiresAt = now + leaseMs;
    await ctx.db.patch(job._id, {
      version,
      status: "CLAIMED",
      attempt: job.attempt + 1,
      lease: { workerId, expiresAt, heartbeatAt: now, phase: "starting" },
      notBefore: expiresAt,
      startedAt: job.startedAt ?? now,
      updatedAt: now,
    });
    await ctx.scheduler.runAfter(0, advanceRef, { jobId: job._id, version });
    dispatched++;
  }
  return dispatched;
}

export async function advanceVaultRecount(
  ctx: MutationCtx,
  environment: VaultEnvironment,
  { jobId, version }: RecountFence,
  now: number,
) {
  const job = await ctx.db.get(jobId);
  if (
    job?.kind !== kind ||
    job.environment !== environment ||
    job.version !== version ||
    job.status !== "CLAIMED" ||
    !canAdvance(job) ||
    job.lease?.workerId !== workerId ||
    job.lease.phase !== "starting" ||
    job.lease.expiresAt <= now ||
    job.lease.expiresAt !== job.notBefore ||
    job.lease.heartbeatAt > now
  )
    return "stale";

  const { familyId } = job.payload;
  const jobs = await partitionJobs(ctx, partitionKey(environment, familyId));
  const rows = await progressRows(ctx, jobId);
  const family = await ctx.db.get(familyId);
  if (jobs.length !== 1 || jobs[0]._id !== jobId || family?.status !== "active") {
    await finish(ctx, job, rows, "CANCELLED", now);
    return "cancelled";
  }

  const inventories = await ctx.db
    .query("vaultInventories")
    .withIndex("by_family_environment", (q) =>
      q.eq("familyId", familyId).eq("environment", environment),
    )
    .take(2);
  const inventory = inventories[0];
  if (inventories.length > 1 || (inventory && !safeCount(inventory.generation))) {
    for (const entry of inventories) await ctx.db.patch(entry._id, { snapshot: undefined });
    await finish(ctx, job, rows, "DEAD_LETTER", now);
    return "invalid_inventory";
  }
  const generation = inventory?.generation ?? 0;
  const inventoryId =
    inventory?._id ??
    (await ctx.db.insert("vaultInventories", {
      schemaVersion: 1,
      familyId,
      environment,
      generation,
    }));
  const progress = rows[0];
  if (
    progress &&
    (rows.length !== 1 ||
      progress.inventoryId !== inventoryId ||
      progress.generation !== generation ||
      !safeCount(progress.usedBytes))
  ) {
    await clearProgress(ctx, rows);
    return retry(ctx, job, [], now);
  }

  const page = await ctx.db
    .query("chapterReplayPublications")
    .withIndex("by_family_environment_chapter", (q) =>
      q.eq("familyId", familyId).eq("environment", environment),
    )
    .paginate({
      cursor: progress?.cursor ?? null,
      numItems: publicationPageSize,
      maximumRowsRead: publicationPageSize,
    });
  let lastChapterId = progress?.lastChapterId;
  let usedBytes = progress?.usedBytes ?? 0;
  for (const publication of page.page) {
    const objects = publicationObjects(publication);
    if (
      lastChapterId === publication.chapterId ||
      !objects ||
      !safeCount(objects.sizeBytes) ||
      !safeCount(usedBytes + objects.sizeBytes)
    ) {
      if (inventory?.snapshot?.generation === generation) {
        await ctx.db.patch(inventoryId, { snapshot: undefined });
      }
      await finish(ctx, job, rows, "DEAD_LETTER", now);
      return "invalid_publication";
    }
    lastChapterId = publication.chapterId;
    usedBytes += objects.sizeBytes;
  }
  if (page.isDone) {
    await ctx.db.patch(inventoryId, { snapshot: { generation, usedBytes, calculatedAt: now } });
    await finish(ctx, job, rows, "COMPLETE", now);
    return "complete";
  }
  if (page.continueCursor === progress?.cursor) return retry(ctx, job, rows, now);

  const next = { inventoryId, generation, cursor: page.continueCursor, lastChapterId, usedBytes };
  if (progress) await ctx.db.patch(progress._id, next);
  else await ctx.db.insert("vaultReconciliationProgress", { jobId, ...next });
  // Each committed page is a heartbeat. Yield the lease and place the next page behind work already due.
  await ctx.db.patch(job._id, {
    version: job.version + 1,
    status: "QUEUED",
    attempt: 0,
    lease: undefined,
    notBefore: now + 1,
    updatedAt: now,
  });
  return "pending";
}
