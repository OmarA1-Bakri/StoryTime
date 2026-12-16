import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { betaGrantResult, betaGrantScope } from "./lib/betaGrantTables";
import { applyBetaGrantCommand } from "./lib/betaGrants";

const operationId = v.string();
const expiresAt = v.number();
const existing = { ...betaGrantScope, grantId: v.id("betaGrants"), expectedVersion: v.number() };
const result = v.union(betaGrantResult, v.null());

export const issue = internalMutation({
  args: {
    ...betaGrantScope,
    operationId,
    expiresAt,
    credits: v.number(),
    storageLimitBytes: v.number(),
  },
  returns: result,
  handler: (ctx, { operationId: id, ...args }) =>
    applyBetaGrantCommand(ctx, { ...args, kind: "issue" }, id, Date.now()),
});

export const extend = internalMutation({
  args: { ...existing, operationId, expiresAt },
  returns: result,
  handler: (ctx, { operationId: id, ...args }) =>
    applyBetaGrantCommand(ctx, { ...args, kind: "extend" }, id, Date.now()),
});

export const revoke = internalMutation({
  args: { ...existing, operationId },
  returns: result,
  handler: (ctx, { operationId: id, ...args }) =>
    applyBetaGrantCommand(ctx, { ...args, kind: "revoke" }, id, Date.now()),
});

export const expire = internalMutation({
  args: { ...existing, expiresAt },
  returns: result,
  handler: (ctx, args) => applyBetaGrantCommand(ctx, { ...args, kind: "expire" }, null, Date.now()),
});
