import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type Scope = Pick<Doc<"accountDeletionJobs">, "userId" | "environment">;
type Call = Doc<"callSessions">;
type Receipt = Doc<"callNotificationReceipts">;
type Removal = { state: "pending"; cursor: string } | { state: "verified" } | { state: "blocked" };

const callPageSize = 8;
const notificationBatchSize = 16;

async function matchesJob(ctx: MutationCtx, call: Call, job: Doc<"jobs">): Promise<boolean> {
  if (
    job.kind !== "CALL_NOTIFICATION" ||
    job.schemaVersion !== 1 ||
    job.payloadVersion !== 1 ||
    job.environment !== call.environment ||
    job.payload.callId !== call._id ||
    job.payload.expiresAt !== call.expiresAt ||
    job.idempotencyKey !== `call_notification:${call._id}:${job.payload.deviceId}`
  ) {
    return false;
  }
  // Revocation may already have erased the device. Any surviving device must agree with the call.
  const device = await ctx.db.get(job.payload.deviceId);
  return (
    !device ||
    (device.adultUserId === call.recipientAdultId &&
      device.environment === call.environment &&
      (device.platform === "ios" || device.platform === "android"))
  );
}

function matchesReceipt(call: Call, receipt: Receipt) {
  return (
    receipt.schemaVersion === 1 &&
    receipt.environment === call.environment &&
    receipt.callId === call._id &&
    receipt.chapterId === call.chapterId
  );
}

async function inspectCall(ctx: MutationCtx, call: Call) {
  const [jobs, receipts] = await Promise.all([
    ctx.db
      .query("jobs")
      .withIndex("by_kind_notification_call", (q) =>
        q.eq("kind", "CALL_NOTIFICATION").eq("payload.callId", call._id),
      )
      .take(notificationBatchSize + 1),
    ctx.db
      .query("callNotificationReceipts")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(notificationBatchSize + 1),
  ]);
  const jobsToDelete = jobs.slice(0, notificationBatchSize);
  const receiptsToDelete = new Set<Receipt["_id"]>();

  for (const receipt of receipts.slice(0, notificationBatchSize)) {
    if (!matchesReceipt(call, receipt)) return null;
    // Receipt retention outlives job retention, so a missing job is expected.
    const job = await ctx.db.get(receipt.jobId);
    if (job && !(await matchesJob(ctx, call, job))) return null;
    receiptsToDelete.add(receipt._id);
  }

  for (const job of jobsToDelete) {
    if (!(await matchesJob(ctx, call, job))) return null;
    // Check the reciprocal binding before deleting a job that could otherwise orphan a receipt.
    const linked = await ctx.db
      .query("callNotificationReceipts")
      .withIndex("by_job", (q) => q.eq("jobId", job._id))
      .take(2);
    if (linked.length > 1) return null;
    const [receipt] = linked;
    if (receipt) {
      if (receipt.jobId !== job._id || !matchesReceipt(call, receipt)) return null;
      receiptsToDelete.add(receipt._id);
    }
  }

  return {
    jobs: jobsToDelete.map((job) => job._id),
    receipts: receiptsToDelete,
    overflow: jobs.length > notificationBatchSize || receipts.length > notificationBatchSize,
  };
}

export async function removeAccountNotificationPage(
  ctx: MutationCtx,
  job: Scope,
  _timestamp: number,
  cursor: string | null,
): Promise<Removal> {
  // Account quarantine fences call admission. An open call invalidates the stable closed-call scan.
  const calls = ctx.db.query("callSessions");
  const open = await calls
    .withIndex("by_recipient_open", (q) => q.eq("recipientAdultId", job.userId).eq("open", true))
    .first();
  if (open) return { state: "blocked" };
  const page = await ctx.db
    .query("callSessions")
    .withIndex("by_recipient_open", (q) => q.eq("recipientAdultId", job.userId).eq("open", false))
    .paginate({ cursor: cursor || null, numItems: callPageSize });

  const work = [];
  for (const call of page.page) {
    if (call.recipientAdultId !== job.userId || call.open !== false) return { state: "blocked" };
    if (call.environment !== job.environment) continue;
    const targets = await inspectCall(ctx, call);
    if (!targets) return { state: "blocked" };
    work.push(targets);
  }

  for (const targets of work) {
    for (const receiptId of targets.receipts) await ctx.db.delete(receiptId);
    for (const jobId of targets.jobs) await ctx.db.delete(jobId);
  }

  // Keep the parent cursor on this page until its child indexes drain. Child expiry changes
  // those indexes independently, so each retry reads their current heads.
  if (work.some((targets) => targets.overflow)) return { state: "pending", cursor: cursor ?? "" };
  if (!page.isDone) return { state: "pending", cursor: page.continueCursor };
  return { state: "verified" };
}
