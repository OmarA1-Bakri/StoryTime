import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { internalAction, internalMutation } from "./_generated/server";
import { removeLobby } from "./lib/callShutdown";
import {
  claimClosure,
  heartbeatClosure,
  recoverClosures,
  settleClosure,
  type ClosureArgs,
  type ClosureLease,
  type ClosureResult,
  type LobbyRequest,
} from "./lib/handoffClosure";

const intentArgs = { intentId: v.id("handoffClosureIntents") };
const leaseArgs = { ...intentArgs, attempt: v.number() };
const claimRef = makeFunctionReference<"mutation", ClosureArgs, ClosureLease | null>(
  "handoffClosure:claim",
);
const heartbeatRef = makeFunctionReference<"mutation", ClosureLease, LobbyRequest | null>(
  "handoffClosure:heartbeat",
);
const settleRef = makeFunctionReference<"mutation", ClosureResult, null>("handoffClosure:settle");

export const claim = internalMutation({ args: intentArgs, handler: claimClosure });
export const heartbeat = internalMutation({ args: leaseArgs, handler: heartbeatClosure });
export const settle = internalMutation({
  args: { ...leaseArgs, roomAbsent: v.boolean() },
  handler: settleClosure,
});
export const recoverDue = internalMutation({ args: {}, handler: recoverClosures });

export const process = internalAction({
  args: intentArgs,
  handler: async (ctx, args) => {
    const lease = await ctx.runMutation(claimRef, args);
    if (!lease) return;
    const lobby = await ctx.runMutation(heartbeatRef, lease);
    if (!lobby) return;
    const roomAbsent = await removeLobby(lobby);
    await ctx.runMutation(settleRef, { ...lease, roomAbsent });
  },
});
