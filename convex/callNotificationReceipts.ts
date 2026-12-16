import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import {
  callReceiptTerminalOutcome,
  claimCallReceipt,
  expireCallReceipt,
  finishCallReceipt,
  listDueCallReceipts,
  persistCallReceipt,
} from "./lib/callNotificationReceipts";
import { callPushEnvironment } from "./lib/callPushRegistration";

const scope = { environment: callPushEnvironment };
const target = { ...scope, receiptId: v.id("callNotificationReceipts") };
const candidate = { receiptId: target.receiptId, version: v.number() };
const worker = { ...scope, ...candidate, workerId: v.string() };

export const persist = internalMutation({
  args: {
    ...scope,
    jobId: v.id("jobs"),
    pushTokenRef: v.string(),
    dispatchKey: v.string(),
    ticketId: v.string(),
    expiresAt: v.number(),
  },
  returns: v.null(),
  handler: (ctx, args) => persistCallReceipt(ctx, args, Date.now()),
});

export const listDue = internalQuery({
  args: scope,
  returns: v.array(v.object(candidate)),
  handler: (ctx, args) => listDueCallReceipts(ctx, args, Date.now()),
});

export const claim = internalMutation({
  args: worker,
  returns: v.union(
    v.null(),
    v.object({
      ...candidate,
      workerId: v.string(),
      leaseExpiresAt: v.number(),
      ticketId: v.string(),
    }),
  ),
  handler: (ctx, args) => claimCallReceipt(ctx, args, Date.now()),
});

export const finish = internalMutation({
  args: { ...worker, outcome: v.union(v.literal("pending"), callReceiptTerminalOutcome) },
  returns: v.null(),
  handler: (ctx, args) => finishCallReceipt(ctx, args, Date.now()),
});

export const expire = internalMutation({
  args: target,
  returns: v.null(),
  handler: (ctx, args) => expireCallReceipt(ctx, args, Date.now()),
});
