import { makeFunctionReference } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { digestCallPromptDispatch, type CallPromptDispatchBinding } from "./callNotificationJobs";
import { compareClearDestination, type PrivateTarget } from "./callPushRegistration";
import { incrementDeliveryUsage } from "./deliveryUsage";

export const callReceiptTerminalOutcome = v.union(
  v.literal("provider_accepted"),
  v.literal("provider_rejected"),
  v.literal("unregistered"),
  v.literal("unavailable"),
);

type Receipt = Doc<"callNotificationReceipts">;
type TerminalOutcome = Infer<typeof callReceiptTerminalOutcome>;
type Scope = Pick<PrivateTarget, "environment">;
type Persist = CallPromptDispatchBinding & { ticketId: string };
type Target = Scope & { receiptId: Receipt["_id"] };
type Worker = Target & { version: number; workerId: string };

const initialDelayMs = 15 * 60_000;
const retentionMs = 24 * 60 * 60_000;
const leaseMs = 30_000;
const maxAttempts = 6;
const dueLimit = 16;
const refPattern = /^pushref_[a-f0-9]{32}$/;
const dispatchPattern = /^[A-Za-z0-9_:-]{1,256}$/;
const ticketPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const workerPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const expireMutation = makeFunctionReference<"mutation", Target>("callNotificationReceipts:expire");
const outcomeCounter = {
  provider_accepted: "providerAccepted",
  provider_rejected: "providerRejected",
  unregistered: "unregistered",
  unavailable: "unavailable",
} as const;

function enabled({ environment }: Scope) {
  return (
    (environment === "development" || environment === "test") && process.env.APP_ENV === environment
  );
}

function deny(): never {
  throw new ConvexError({ code: "call_notification_receipt_denied" });
}

function deletionFor(ctx: MutationCtx, chapterId: Receipt["chapterId"]) {
  return ctx.db
    .query("chapterDeletionRequests")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
    .first();
}

async function recipientQuarantined(ctx: MutationCtx, call: Doc<"callSessions">) {
  const jobs = await ctx.db
    .query("accountDeletionJobs")
    .withIndex("by_user", (q) => q.eq("userId", call.recipientAdultId))
    .collect();
  return jobs.some((job) => job.environment === call.environment);
}

async function availableReceiptCall(ctx: MutationCtx, receipt: Receipt) {
  // The send job may already have expired. The call retains the original recipient binding.
  const call = await ctx.db.get(receipt.callId);
  if (
    !call ||
    call.environment !== receipt.environment ||
    call.chapterId !== receipt.chapterId ||
    (await recipientQuarantined(ctx, call))
  ) {
    return null;
  }
  return call;
}

async function digestBinding({ jobId, dispatchKey, pushTokenRef, ticketId, expiresAt }: Persist) {
  // Keep duplicate detection through terminal status while erasing the ticket and destination.
  const input = new TextEncoder().encode(
    JSON.stringify([jobId, dispatchKey, pushTokenRef, ticketId, expiresAt]),
  );
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function persistCallReceipt(ctx: MutationCtx, args: Persist, now: number) {
  if (
    !enabled(args) ||
    !refPattern.test(args.pushTokenRef) ||
    !dispatchPattern.test(args.dispatchKey) ||
    !ticketPattern.test(args.ticketId) ||
    !Number.isSafeInteger(args.expiresAt) ||
    args.expiresAt <= now - retentionMs
  ) {
    deny();
  }

  const bindingDigest = await digestBinding(args);
  const existing = await ctx.db
    .query("callNotificationReceipts")
    .withIndex("by_job", (q) => q.eq("jobId", args.jobId))
    .unique();
  if (existing) {
    if (
      existing.environment !== args.environment ||
      existing.bindingDigest !== bindingDigest ||
      existing.expiresAt <= now ||
      (await deletionFor(ctx, existing.chapterId)) ||
      !(await availableReceiptCall(ctx, existing))
    ) {
      deny();
    }
    return null;
  }

  const job = await ctx.db.get(args.jobId);
  if (
    job?.kind !== "CALL_NOTIFICATION" ||
    job.environment !== args.environment ||
    job.idempotencyKey !== args.dispatchKey ||
    job.payload.expiresAt !== args.expiresAt ||
    job.receiptPersisted ||
    // A latchless job can predate the meter. Once a historical receipt could have expired,
    // its absence no longer establishes that this is the first persistence.
    now >= Math.min(job.createdAt, args.expiresAt) + retentionMs
  ) {
    deny();
  }
  const call = await ctx.db.get(job.payload.callId);
  if (
    !call ||
    call.environment !== args.environment ||
    call.expiresAt !== args.expiresAt ||
    (await deletionFor(ctx, call.chapterId)) ||
    (await recipientQuarantined(ctx, call))
  ) {
    deny();
  }

  const liveDispatch =
    job.status === "CLAIMED" &&
    job.dispatch === "authorized" &&
    job.lease?.phase === "publishing" &&
    job.payload.pushTokenRef === args.pushTokenRef;
  const proof = job.acknowledgedDispatch;
  const acknowledgedDispatch =
    job.status === "COMPLETE" &&
    job.dispatch === "unknown" &&
    job.acknowledgedAt !== undefined &&
    job.acknowledgedAt <= now &&
    proof !== undefined &&
    now < proof.expiresAt &&
    now < args.expiresAt &&
    call.open &&
    call.status === "RINGING" &&
    call.authorityRevision === job.payload.authorityRevision &&
    proof.digest === (await digestCallPromptDispatch(args));
  if (!liveDispatch && !acknowledgedDispatch) deny();

  const expiresAt = Math.min(now, args.expiresAt) + retentionMs;
  const receiptId = await ctx.db.insert("callNotificationReceipts", {
    schemaVersion: 1,
    environment: args.environment,
    jobId: job._id,
    callId: call._id,
    chapterId: call.chapterId,
    bindingDigest,
    version: 1,
    attempt: 0,
    notBefore: now + initialDelayMs,
    expiresAt,
    state: { kind: "pending", ticketId: args.ticketId, pushTokenRef: args.pushTokenRef },
  });
  await ctx.scheduler.runAt(expiresAt, expireMutation, {
    environment: args.environment,
    receiptId,
  });
  await ctx.db.patch(job._id, {
    receiptPersisted: true,
    // Preserve the publishing worker's version fence on ordinary ticket persistence.
    ...(acknowledgedDispatch && {
      acknowledgedDispatch: undefined,
      version: job.version + 1,
      updatedAt: now,
    }),
  });
  await incrementDeliveryUsage(ctx, call, "tickets", 1);
  return null;
}

export async function listDueCallReceipts(ctx: QueryCtx, scope: Scope, now: number) {
  if (!enabled(scope)) return [];
  const rows = await ctx.db
    .query("callNotificationReceipts")
    .withIndex("by_environment_due", (q) =>
      q.eq("environment", scope.environment).gte("notBefore", 0).lte("notBefore", now),
    )
    .take(dueLimit);
  return rows
    .filter((row) => row.expiresAt > now)
    .map((row) => ({ receiptId: row._id, version: row.version }));
}

async function readReceipt(ctx: MutationCtx, { environment, receiptId }: Target) {
  const receipt = await ctx.db.get(receiptId);
  return receipt?.environment === environment ? receipt : null;
}

async function terminal(
  ctx: MutationCtx,
  receipt: Receipt,
  call: Doc<"callSessions">,
  outcome: TerminalOutcome,
) {
  await ctx.db.patch(receipt._id, {
    version: receipt.version + 1,
    notBefore: undefined,
    state: { kind: "terminal", outcome },
  });
  await incrementDeliveryUsage(ctx, call, outcomeCounter[outcome], 1);
}

export async function claimCallReceipt(ctx: MutationCtx, target: Worker, now: number) {
  if (!enabled(target) || !workerPattern.test(target.workerId)) return null;
  const receipt = await readReceipt(ctx, target);
  if (
    !receipt ||
    receipt.version !== target.version ||
    receipt.state.kind !== "pending" ||
    receipt.notBefore === undefined ||
    receipt.notBefore > now ||
    receipt.expiresAt <= now
  ) {
    return null;
  }
  const call = (await deletionFor(ctx, receipt.chapterId))
    ? null
    : await availableReceiptCall(ctx, receipt);
  if (!call) {
    await ctx.db.delete(receipt._id);
    return null;
  }
  if (receipt.attempt >= maxAttempts) {
    await terminal(ctx, receipt, call, "unavailable");
    return null;
  }

  const version = receipt.version + 1;
  const leaseExpiresAt = Math.min(now + leaseMs, receipt.expiresAt);
  // A leased receipt becomes due again at lease expiry, even after a worker restart.
  await ctx.db.patch(receipt._id, {
    version,
    attempt: receipt.attempt + 1,
    notBefore: leaseExpiresAt,
    state: { ...receipt.state, workerId: target.workerId },
  });
  return {
    receiptId: receipt._id,
    version,
    workerId: target.workerId,
    leaseExpiresAt,
    ticketId: receipt.state.ticketId,
  };
}

export async function finishCallReceipt(
  ctx: MutationCtx,
  target: Worker & { outcome: "pending" | TerminalOutcome },
  now: number,
) {
  if (!enabled(target) || !workerPattern.test(target.workerId)) return null;
  const receipt = await readReceipt(ctx, target);
  if (
    !receipt ||
    receipt.version !== target.version ||
    receipt.state.kind !== "pending" ||
    receipt.state.workerId !== target.workerId ||
    receipt.notBefore === undefined ||
    receipt.notBefore <= now ||
    receipt.expiresAt <= now ||
    (await deletionFor(ctx, receipt.chapterId))
  ) {
    return null;
  }
  const call = await availableReceiptCall(ctx, receipt);
  if (!call) {
    await ctx.db.delete(receipt._id);
    return null;
  }

  const retryAt = now + initialDelayMs * 2 ** (receipt.attempt - 1);
  const retry = target.outcome === "pending" || target.outcome === "unavailable";
  if (retry && receipt.attempt < maxAttempts && retryAt < receipt.expiresAt) {
    const { workerId: _, ...state } = receipt.state;
    await ctx.db.patch(receipt._id, { version: receipt.version + 1, notBefore: retryAt, state });
  } else {
    if (target.outcome === "unregistered") {
      await compareClearDestination(ctx, {
        environment: receipt.environment,
        pushTokenRef: receipt.state.pushTokenRef,
      });
    }
    await terminal(
      ctx,
      receipt,
      call,
      target.outcome === "pending" ? "unavailable" : target.outcome,
    );
  }
  return null;
}

export async function expireCallReceipt(ctx: MutationCtx, target: Target, now: number) {
  const receipt = await readReceipt(ctx, target);
  if (receipt && receipt.expiresAt <= now) await ctx.db.delete(receipt._id);
  return null;
}
