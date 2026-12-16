import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import {
  deviceEnvironment,
  devicePlatform,
  getCurrentAdultDevice,
  listAdultDevices,
  registerAdultDevice,
  revokeAdultDevice,
  setDevicePushReference,
  updateDeviceLastSeen,
} from "./lib/devices";

// The client-visible device summary is fixed: no session binding, push reference or other stored
// field may leak through a command response.
const deviceSummary = v.object({
  deviceId: v.id("trustedDevices"),
  platform: devicePlatform,
  status: v.union(v.literal("active"), v.literal("revoked")),
  version: v.number(),
  hasPushReference: v.boolean(),
  createdAt: v.number(),
  lastSeenAt: v.number(),
  revokedAt: v.union(v.number(), v.null()),
});

export const register = mutation({
  args: { environment: deviceEnvironment, platform: devicePlatform },
  returns: deviceSummary,
  handler: registerAdultDevice,
});

export const list = query({
  args: { environment: deviceEnvironment, paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(deviceSummary),
  handler: listAdultDevices,
});

export const current = query({
  args: { environment: v.union(v.literal("development"), v.literal("test")) },
  returns: v.union(deviceSummary, v.null()),
  handler: getCurrentAdultDevice,
});

export const markSeen = mutation({
  args: { environment: deviceEnvironment, expectedVersion: v.number() },
  returns: deviceSummary,
  handler: updateDeviceLastSeen,
});

export const revoke = mutation({
  args: {
    environment: deviceEnvironment,
    deviceId: v.id("trustedDevices"),
    expectedVersion: v.number(),
  },
  returns: deviceSummary,
  handler: revokeAdultDevice,
});

export const setPushReference = internalMutation({
  args: {
    environment: deviceEnvironment,
    deviceId: v.id("trustedDevices"),
    expectedVersion: v.number(),
    pushTokenRef: v.union(v.string(), v.null()),
  },
  returns: deviceSummary,
  handler: setDevicePushReference,
});
