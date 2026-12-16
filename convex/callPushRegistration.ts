import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery } from "./_generated/server";
import {
  authorizeRegistration,
  callPushEnvironment,
  commitRegistration,
  compareClearDestination,
  openDestination,
  readCurrentDestination,
  sealRegistration,
  sealedCallPushDestination,
  type PrivateTarget,
  type RegistrationTarget,
  type SealedRegistration,
} from "./lib/callPushRegistration";
import { devicePlatform, type deviceSummary } from "./lib/devices";

const registrationArgs = {
  environment: callPushEnvironment,
  deviceId: v.id("trustedDevices"),
  expectedVersion: v.number(),
};
const privateTargetArgs = { environment: callPushEnvironment, pushTokenRef: v.string() };

const authorizeRef = makeFunctionReference<"query", RegistrationTarget, null>(
  "callPushRegistration:authorize",
);
const commitRef = makeFunctionReference<
  "mutation",
  RegistrationTarget & { sealed: SealedRegistration | null },
  ReturnType<typeof deviceSummary>
>("callPushRegistration:commit");
const readCurrentRef = makeFunctionReference<
  "query",
  PrivateTarget,
  Awaited<ReturnType<typeof readCurrentDestination>>
>("callPushRegistration:readCurrent");

export const authorize = internalQuery({
  args: registrationArgs,
  returns: v.null(),
  handler: authorizeRegistration,
});

export const commit = internalMutation({
  args: {
    ...registrationArgs,
    sealed: v.union(
      v.object({ pushTokenRef: v.string(), destination: sealedCallPushDestination }),
      v.null(),
    ),
  },
  handler: commitRegistration,
});

export const update = action({
  args: { ...registrationArgs, expoPushToken: v.union(v.string(), v.null()) },
  returns: v.object({
    deviceId: v.id("trustedDevices"),
    platform: devicePlatform,
    status: v.union(v.literal("active"), v.literal("revoked")),
    version: v.number(),
    hasPushReference: v.boolean(),
    createdAt: v.number(),
    lastSeenAt: v.number(),
    revokedAt: v.union(v.number(), v.null()),
  }),
  handler: async (ctx, { expoPushToken, ...target }) => {
    if (expoPushToken !== null) await ctx.runQuery(authorizeRef, target);
    const sealed = expoPushToken === null ? null : await sealRegistration(target, expoPushToken);
    return ctx.runMutation(commitRef, { ...target, sealed });
  },
});

export const readCurrent = internalQuery({
  args: privateTargetArgs,
  handler: readCurrentDestination,
});

// The worker still needs a fresh dispatch authorization after resolving a destination.
export const resolve = internalAction({
  args: privateTargetArgs,
  returns: v.union(v.object({ environment: callPushEnvironment, token: v.string() }), v.null()),
  handler: async (ctx, target) => {
    const current = await ctx.runQuery(readCurrentRef, target);
    if (!current) return null;
    return openDestination({ ...target, deviceId: current.deviceId }, current.destination);
  },
});

export const compareClear = internalMutation({
  args: privateTargetArgs,
  returns: v.boolean(),
  handler: compareClearDestination,
});
