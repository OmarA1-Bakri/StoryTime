import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

/** Write within the transaction that accepted a child-caused stop. */
export async function recordChildSafetyAlert(ctx: MutationCtx, call: Doc<"callSessions">) {
  if (call.childSafetyRequested) return;
  await ctx.db.patch(call._id, {
    childSafetyRequested: true,
    callerSafetyAlertPending: true,
    recipientSafetyAlertPending: true,
  });
}
