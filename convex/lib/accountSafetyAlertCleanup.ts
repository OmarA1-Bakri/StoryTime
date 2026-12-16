import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type Scope = Pick<Doc<"accountDeletionJobs">, "userId" | "environment">;
type Call = Doc<"callSessions">;
type PendingFlag = "callerSafetyAlertPending" | "recipientSafetyAlertPending";
type Removal = { state: "pending"; cursor: "" } | { state: "verified" } | { state: "blocked" };

const roleBatchSize = 16;
const terminalStatuses: readonly Call["status"][] = [
  "ENDED",
  "DECLINED",
  "MISSED",
  "CANCELLED",
  "EXPIRED",
  "FAILED",
];

function readRoleHeads(ctx: MutationCtx, job: Scope, limit: number) {
  return Promise.all([
    ctx.db
      .query("callSessions")
      .withIndex("by_caller_safety_alert", (q) =>
        q
          .eq("environment", job.environment)
          .eq("callerAdultId", job.userId)
          .eq("callerSafetyAlertPending", true),
      )
      .take(limit),
    ctx.db
      .query("callSessions")
      .withIndex("by_recipient_safety_alert", (q) =>
        q
          .eq("environment", job.environment)
          .eq("recipientAdultId", job.userId)
          .eq("recipientSafetyAlertPending", true),
      )
      .take(limit),
  ]);
}

export async function removeAccountSafetyAlertPage(
  ctx: MutationCtx,
  job: Scope,
  _timestamp: number,
  cursor: string | null,
): Promise<Removal> {
  if (cursor !== null && cursor !== "") return { state: "blocked" };

  const [caller, recipient] = await readRoleHeads(ctx, job, roleBatchSize);
  const patches = new Map<Call["_id"], Partial<Record<PendingFlag, undefined>>>();
  const batches = [
    { calls: caller, adult: "callerAdultId", flag: "callerSafetyAlertPending" },
    { calls: recipient, adult: "recipientAdultId", flag: "recipientSafetyAlertPending" },
  ] as const;

  for (const { calls, adult, flag } of batches) {
    for (const call of calls) {
      if (
        call.schemaVersion !== 1 ||
        call.environment !== job.environment ||
        call[adult] !== job.userId ||
        call[flag] !== true ||
        call.open !== false ||
        !terminalStatuses.includes(call.status) ||
        call.childSafetyRequested !== true
      ) {
        return { state: "blocked" };
      }
      patches.set(call._id, { ...patches.get(call._id), [flag]: undefined });
    }
  }

  if (patches.size === 0) return { state: "verified" };
  for (const [id, patch] of patches) await ctx.db.patch(id, patch);

  // Clearing a flag removes its index entry. Re-read both heads after the writes.
  const [remainingCaller, remainingRecipient] = await readRoleHeads(ctx, job, 1);
  if (remainingCaller.length || remainingRecipient.length) return { state: "pending", cursor: "" };
  return { state: "verified" };
}
