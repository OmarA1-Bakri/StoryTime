import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import {
  readFamilyCredits,
  readNotificationPreferences,
  updateNotificationPreferences,
} from "./lib/accountSettings";
import { deviceEnvironment } from "./lib/devices";

const notificationPreferences = v.object({ version: v.number(), storyReminders: v.boolean() });

export const notifications = query({
  args: { environment: deviceEnvironment },
  returns: notificationPreferences,
  handler: readNotificationPreferences,
});

export const updateNotifications = mutation({
  args: {
    environment: deviceEnvironment,
    expectedVersion: v.number(),
    storyReminders: v.boolean(),
  },
  returns: notificationPreferences,
  handler: updateNotificationPreferences,
});

export const credits = query({
  args: { familyId: v.id("families") },
  returns: v.union(
    v.object({
      source: v.union(v.literal("beta"), v.literal("legacy")),
      available: v.number(),
      expiresAt: v.union(v.number(), v.null()),
    }),
    v.null(),
  ),
  handler: (ctx, { familyId }) => readFamilyCredits(ctx, familyId, Date.now()),
});
