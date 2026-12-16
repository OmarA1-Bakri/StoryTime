import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { intentFor, requireCurrentAuthority } from "./calls";
import { DomainError } from "./errors";

type Job = Extract<Doc<"jobs">, { kind: "CALL_NOTIFICATION" }>;
type Call = Doc<"callSessions">;
type Device = Doc<"trustedDevices">;
type Context = QueryCtx | MutationCtx;
type Fence = { jobId: Id<"jobs">; version: number };
type WorkerFence = Fence & { workerId: string };
type ScopedCall = Pick<
  Call,
  "_id" | "environment" | "recipientAdultId" | "authorityRevision" | "expiresAt"
>;
type JobTarget = { jobId: Id<"jobs"> };
type Receipt = "accepted" | "unknown" | "retryable";
export type CallPromptDispatchBinding = JobTarget & {
  environment: Job["environment"];
  dispatchKey: string;
  pushTokenRef: string;
  expiresAt: number;
};

const fanoutLimit = 25;
const dueLimit = 16;
const leaseMs = 10_000;
const retryMs = 2_000;
const receiptRetentionMs = 60_000;
const referencePattern = /^pushref_[a-f0-9]{32}$/;
const maintainMutation = makeFunctionReference<"mutation", JobTarget>(
  "callNotificationJobs:maintain",
);
const purgeMutation = makeFunctionReference<"mutation", JobTarget>("callNotificationJobs:purge");
const waiting = new Set<Call["status"]>(["CREATED", "NOTIFYING", "RINGING"]);

function environment() {
  const value = process.env.APP_ENV;
  return value === "development" || value === "test" ? value : null;
}

function isNative(device: Device) {
  return device.platform === "ios" || device.platform === "android";
}

function hasChildLock(ctx: Context, device: Device) {
  return ctx.db
    .query("childModeLocks")
    .withIndex("by_session_release", (q) =>
      q.eq("sessionHash", device.sessionBindingHash).eq("releasedAt", undefined),
    )
    .first();
}

function jobsForCall(ctx: Context, callId: Call["_id"]) {
  return ctx.db
    .query("jobs")
    .withIndex("by_kind_notification_call", (q) =>
      q.eq("kind", "CALL_NOTIFICATION").eq("payload.callId", callId),
    );
}

function pending(job: Job) {
  return job.status === "QUEUED" || job.status === "RETRY_WAIT" || job.status === "CLAIMED";
}

export async function enqueueCallPrompts(ctx: MutationCtx, call: ScopedCall, now: number) {
  if (call.environment !== environment() || now >= call.expiresAt) return;
  const devices = await ctx.db
    .query("trustedDevices")
    .withIndex("by_adult_environment_status", (q) =>
      q
        .eq("adultUserId", call.recipientAdultId)
        .eq("environment", call.environment)
        .eq("status", "active"),
    )
    .order("desc")
    .take(fanoutLimit);

  for (const device of devices) {
    const pushTokenRef = device.pushTokenRef;
    if (!isNative(device) || !pushTokenRef || !referencePattern.test(pushTokenRef)) continue;
    if (await hasChildLock(ctx, device)) continue;
    const idempotencyKey = `call_notification:${call._id}:${device._id}`;
    const existing = await ctx.db
      .query("jobs")
      .withIndex("by_idempotency_key_kind", (q) =>
        q.eq("idempotencyKey", idempotencyKey).eq("kind", "CALL_NOTIFICATION"),
      )
      .first();
    if (existing) continue;
    const jobId = await ctx.db.insert("jobs", {
      kind: "CALL_NOTIFICATION",
      schemaVersion: 1,
      payloadVersion: 1,
      version: 1,
      environment: call.environment,
      idempotencyKey,
      payload: {
        callId: call._id,
        deviceId: device._id,
        deviceVersion: device.version,
        authorityRevision: call.authorityRevision,
        expiresAt: call.expiresAt,
        pushTokenRef,
      },
      status: "QUEUED",
      priority: 0,
      attempt: 0,
      maxAttempts: 3,
      notBefore: now,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.scheduler.runAt(call.expiresAt, maintainMutation, { jobId });
    await ctx.scheduler.runAt(call.expiresAt + receiptRetentionMs, purgeMutation, { jobId });
  }
}

async function readJob(ctx: Context, jobId: Job["_id"]) {
  const current = environment();
  if (!current) return null;
  const job = await ctx.db.get(jobId);
  return job?.kind === "CALL_NOTIFICATION" && job.environment === current ? job : null;
}

async function authorizedTarget(ctx: MutationCtx, job: Job, now: number) {
  const target = job.payload;
  const pushTokenRef = target.pushTokenRef;
  if (now >= target.expiresAt || !pushTokenRef || !referencePattern.test(pushTokenRef)) {
    return null;
  }
  const [call, device] = await Promise.all([
    ctx.db.get(target.callId),
    ctx.db.get(target.deviceId),
  ]);
  if (
    !call?.open ||
    !waiting.has(call.status) ||
    call.recipientDeviceId ||
    call.environment !== job.environment ||
    call.expiresAt !== target.expiresAt ||
    call.authorityRevision !== target.authorityRevision ||
    device?.status !== "active" ||
    !isNative(device) ||
    device.environment !== job.environment ||
    device.adultUserId !== call.recipientAdultId ||
    device.pushTokenRef !== pushTokenRef ||
    device.version !== target.deviceVersion
  ) {
    return null;
  }

  const [lock, caller, deletion, bindings] = await Promise.all([
    hasChildLock(ctx, device),
    ctx.db.get(call.callerDeviceId),
    ctx.db
      .query("chapterDeletionRequests")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .first(),
    ctx.db
      .query("trustedDevices")
      .withIndex("by_environment_push_ref", (q) =>
        q.eq("environment", job.environment).eq("pushTokenRef", pushTokenRef),
      )
      .take(2),
  ]);
  if (lock || !caller || deletion || bindings.length !== 1 || bindings[0]._id !== device._id) {
    return null;
  }
  if (await hasChildLock(ctx, caller)) return null;
  try {
    const intent = await intentFor(ctx, call);
    if (intent.status === "CLOSED" || intent.deliveredDeviceIds.includes(device._id)) return null;
    await requireCurrentAuthority(ctx, call, now);
  } catch (error) {
    if (error instanceof ConvexError || error instanceof DomainError) return null;
    throw error;
  }
  return pushTokenRef;
}

async function update(ctx: MutationCtx, job: Job, now: number, patch: Partial<Job>) {
  const version = job.version + 1;
  await ctx.db.patch(job._id, { ...patch, version, updatedAt: now });
  return version;
}

function interruptedDispatch(job: Job) {
  if (job.dispatch === "authorized") return "unknown";
  if (job.dispatch === "prepared") return undefined;
  return job.dispatch;
}

export async function digestCallPromptDispatch({
  environment,
  jobId,
  dispatchKey,
  pushTokenRef,
  expiresAt,
}: CallPromptDispatchBinding) {
  const input = new TextEncoder().encode(
    JSON.stringify([environment, jobId, dispatchKey, pushTokenRef, expiresAt]),
  );
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function acknowledgedDispatch(job: Job, now: number) {
  const { pushTokenRef, expiresAt } = job.payload;
  if (
    job.status !== "CLAIMED" ||
    job.dispatch !== "authorized" ||
    job.lease?.phase !== "publishing" ||
    !pushTokenRef ||
    !referencePattern.test(pushTokenRef)
  ) {
    return undefined;
  }
  const deadline = Math.min(job.lease.expiresAt, expiresAt);
  if (now >= deadline) return undefined;
  const digest = await digestCallPromptDispatch({
    environment: job.environment,
    jobId: job._id,
    dispatchKey: job.idempotencyKey,
    pushTokenRef,
    expiresAt,
  });
  return { digest, expiresAt: deadline };
}

function finish(
  ctx: MutationCtx,
  job: Job,
  now: number,
  status: "COMPLETE" | "CANCELLED" | "DEAD_LETTER",
  dispatch = interruptedDispatch(job),
  foreground?: Pick<Job, "acknowledgedAt" | "acknowledgedDispatch">,
) {
  const { pushTokenRef: _, ...payload } = job.payload;
  return update(ctx, job, now, {
    status,
    payload,
    lease: undefined,
    completedAt: now,
    dispatch,
    ...foreground,
  });
}

export async function cancelCallPrompts(ctx: MutationCtx, callId: Call["_id"], now: number) {
  for (const job of await jobsForCall(ctx, callId).take(fanoutLimit)) {
    if (job.kind === "CALL_NOTIFICATION" && pending(job)) {
      await finish(ctx, job, now, "CANCELLED");
    }
  }
}

export async function acknowledgeCallPrompt(
  ctx: MutationCtx,
  call: Call,
  device: Device,
  now: number,
) {
  if (!isNative(device)) return;
  const idempotencyKey = `call_notification:${call._id}:${device._id}`;
  const job = await ctx.db
    .query("jobs")
    .withIndex("by_idempotency_key_kind", (q) =>
      q.eq("idempotencyKey", idempotencyKey).eq("kind", "CALL_NOTIFICATION"),
    )
    .first();
  if (
    job?.kind !== "CALL_NOTIFICATION" ||
    job.acknowledgedAt !== undefined ||
    job.environment !== call.environment ||
    job.payload.callId !== call._id ||
    job.payload.deviceId !== device._id
  ) {
    return;
  }
  if (pending(job)) {
    // The worker can still receive the ticket for a send already authorized before this display.
    await finish(ctx, job, now, "COMPLETE", interruptedDispatch(job), {
      acknowledgedAt: now,
      acknowledgedDispatch: await acknowledgedDispatch(job, now),
    });
  } else {
    await update(ctx, job, now, { acknowledgedAt: now });
  }
}

export async function listDueCallPrompts(ctx: QueryCtx, now: number): Promise<Fence[]> {
  const current = environment();
  if (!current) return [];
  const batches = await Promise.all(
    (["QUEUED", "RETRY_WAIT"] as const).map((status) =>
      ctx.db
        .query("jobs")
        .withIndex("by_environment_kind_status_due", (q) =>
          q
            .eq("environment", current)
            .eq("kind", "CALL_NOTIFICATION")
            .eq("status", status)
            .lte("notBefore", now),
        )
        .take(dueLimit),
    ),
  );
  return batches
    .flat()
    .filter((job) => job.kind === "CALL_NOTIFICATION" && now < job.payload.expiresAt)
    .sort((left, right) => left.notBefore - right.notBefore)
    .slice(0, dueLimit)
    .map((job) => ({ jobId: job._id, version: job.version }));
}

async function setLease(ctx: MutationCtx, job: Job, workerId: string, now: number, claim: boolean) {
  const expiresAt = Math.min(now + leaseMs, job.payload.expiresAt);
  const previousExpiry = job.lease?.expiresAt;
  const version = await update(ctx, job, now, {
    status: "CLAIMED",
    ...(claim && { startedAt: job.startedAt ?? now, attempt: job.attempt + 1 }),
    lease: { workerId, expiresAt, heartbeatAt: now, phase: job.lease?.phase ?? "starting" },
  });
  if (expiresAt < job.payload.expiresAt && expiresAt !== previousExpiry) {
    await ctx.scheduler.runAt(expiresAt, maintainMutation, { jobId: job._id });
  }
  return { jobId: job._id, version, workerId, leaseExpiresAt: expiresAt };
}

export async function claimCallPrompt(ctx: MutationCtx, fence: WorkerFence, now: number) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(fence.workerId)) return null;
  const job = await readJob(ctx, fence.jobId);
  if (
    !job ||
    job.version !== fence.version ||
    (job.status !== "QUEUED" && job.status !== "RETRY_WAIT") ||
    job.notBefore > now
  )
    return null;
  if (!(await authorizedTarget(ctx, job, now))) {
    await finish(ctx, job, now, "CANCELLED");
    return null;
  }
  if (job.attempt >= job.maxAttempts) {
    await finish(ctx, job, now, "DEAD_LETTER");
    return null;
  }
  return setLease(ctx, job, fence.workerId, now, true);
}

async function liveLease(ctx: MutationCtx, fence: WorkerFence, now: number) {
  const job = await readJob(ctx, fence.jobId);
  if (
    job?.status !== "CLAIMED" ||
    job.version !== fence.version ||
    job.lease?.workerId !== fence.workerId ||
    job.lease.expiresAt <= now
  )
    return null;
  return { job, lease: job.lease };
}

export async function heartbeatCallPrompt(ctx: MutationCtx, fence: WorkerFence, now: number) {
  const active = await liveLease(ctx, fence, now);
  if (!active) return null;
  if (!(await authorizedTarget(ctx, active.job, now))) {
    await finish(ctx, active.job, now, "CANCELLED");
    return null;
  }
  return setLease(ctx, active.job, fence.workerId, now, false);
}

export async function prepareCallPrompt(ctx: MutationCtx, fence: WorkerFence, now: number) {
  const active = await liveLease(ctx, fence, now);
  if (!active || active.lease.phase !== "starting") return null;
  const { job, lease } = active;
  const pushTokenRef = await authorizedTarget(ctx, job, now);
  if (!pushTokenRef) {
    await finish(ctx, job, now, "CANCELLED");
    return null;
  }
  const version = await update(ctx, job, now, {
    dispatch: "prepared",
    lease: { ...lease, phase: "publishing" },
  });
  return {
    jobId: job._id,
    version,
    workerId: fence.workerId,
    leaseExpiresAt: lease.expiresAt,
    idempotencyKey: job.idempotencyKey,
    pushTokenRef,
    notification: {
      title: "StoryTime",
      body: "You have an incoming call.",
      data: {
        kind: "incoming_call" as const,
        version: 1 as const,
        environment: job.environment,
        callId: job.payload.callId,
        expiresAt: job.payload.expiresAt,
      },
    },
  };
}

// Run after reference resolution, immediately before the transport's one allowed submission.
export async function authorizeCallPromptDispatch(
  ctx: MutationCtx,
  fence: WorkerFence,
  now: number,
) {
  const active = await liveLease(ctx, fence, now);
  if (!active || active.lease.phase !== "publishing" || active.job.dispatch !== "prepared") {
    return null;
  }
  const { job, lease } = active;
  if (!(await authorizedTarget(ctx, job, now))) {
    await finish(ctx, job, now, "CANCELLED");
    return null;
  }
  const version = await update(ctx, job, now, { dispatch: "authorized" });
  return { jobId: job._id, version, workerId: fence.workerId, leaseExpiresAt: lease.expiresAt };
}

async function retry(ctx: MutationCtx, job: Job, now: number) {
  const notBefore = now + retryMs * job.attempt;
  if (job.attempt >= job.maxAttempts || notBefore >= job.payload.expiresAt) {
    await finish(ctx, job, now, "DEAD_LETTER", undefined);
    return;
  }
  await update(ctx, job, now, {
    status: "RETRY_WAIT",
    notBefore,
    lease: undefined,
    dispatch: undefined,
  });
}

export async function recordCallPromptReceipt(
  ctx: MutationCtx,
  fence: WorkerFence & { outcome: Receipt },
  now: number,
) {
  const active = await liveLease(ctx, fence, now);
  if (!active || active.lease.phase !== "publishing" || active.job.dispatch !== "authorized")
    return;
  const { job } = active;
  // Accepted and unknown describe a prior attempt. Only a retry needs new dispatch authority.
  if (fence.outcome === "retryable") {
    if (await authorizedTarget(ctx, job, now))
      await retry(ctx, { ...job, dispatch: undefined }, now);
    else await finish(ctx, { ...job, dispatch: undefined }, now, "CANCELLED");
  } else {
    await finish(
      ctx,
      job,
      now,
      fence.outcome === "accepted" ? "COMPLETE" : "DEAD_LETTER",
      fence.outcome,
    );
  }
}

export async function maintainCallPrompt(ctx: MutationCtx, { jobId }: JobTarget, now: number) {
  const job = await readJob(ctx, jobId);
  if (!job || !pending(job)) return;
  if (!(await authorizedTarget(ctx, job, now))) {
    await finish(ctx, job, now, "CANCELLED");
  } else if (job.status === "CLAIMED" && job.lease && job.lease.expiresAt <= now) {
    if (job.dispatch === "authorized") await finish(ctx, job, now, "DEAD_LETTER");
    else await retry(ctx, job, now);
  }
}

export async function purgeCallPrompt(ctx: MutationCtx, { jobId }: JobTarget, now: number) {
  const job = await readJob(ctx, jobId);
  if (job && job.payload.expiresAt + receiptRetentionMs <= now) await ctx.db.delete(jobId);
}
