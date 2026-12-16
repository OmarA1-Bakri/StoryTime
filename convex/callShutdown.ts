import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { internalAction, internalMutation } from "./_generated/server";
import {
  claimShutdown,
  heartbeatShutdown,
  recoverShutdowns,
  removeLobby,
  settleShutdown,
  type ShutdownArgs,
  type ShutdownEffects,
  type ShutdownLease,
  type ShutdownResult,
} from "./lib/callShutdown";

const intentArgs = { intentId: v.id("callShutdownIntents") };
const leaseArgs = { ...intentArgs, attempt: v.number() };
const claimRef = makeFunctionReference<"mutation", ShutdownArgs, ShutdownLease | null>(
  "callShutdown:claim",
);
const heartbeatRef = makeFunctionReference<"mutation", ShutdownLease, ShutdownEffects | null>(
  "callShutdown:heartbeat",
);
const settleRef = makeFunctionReference<"mutation", ShutdownResult, null>("callShutdown:settle");

export const claim = internalMutation({ args: intentArgs, handler: claimShutdown });
export const heartbeat = internalMutation({ args: leaseArgs, handler: heartbeatShutdown });
export const settle = internalMutation({
  args: { ...leaseArgs, roomAbsent: v.boolean() },
  handler: settleShutdown,
});
export const recoverDue = internalMutation({ args: {}, handler: recoverShutdowns });

export const process = internalAction({
  args: intentArgs,
  handler: async (ctx, args) => {
    const lease = await ctx.runMutation(claimRef, args);
    if (!lease) return;
    const effects = await ctx.runMutation(heartbeatRef, lease);
    if (!effects) return;
    const roomAbsent = effects.lobby === null || (await removeLobby(effects.lobby));
    await ctx.runMutation(settleRef, { ...lease, roomAbsent });
  },
});
