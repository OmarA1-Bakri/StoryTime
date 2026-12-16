import { defineTable } from "convex/server";
import { v } from "convex/values";

export const accountDeletionJobs = defineTable({
  schemaVersion: v.literal(1),
  version: v.number(),
  environment: v.union(v.literal("development"), v.literal("test")),
  userId: v.id("users"),
  removalRequestId: v.id("dataRemovalRequests"),
  requestId: v.string(),
  status: v.union(
    v.literal("pending"),
    v.literal("claimed"),
    v.literal("retry_wait"),
    v.literal("dead_letter"),
    v.literal("further_inventory_pending"),
  ),
  attempt: v.number(),
  notBefore: v.number(),
  quarantinedAt: v.number(),
  heartbeatAt: v.optional(v.number()),
  failureCode: v.optional(
    v.union(
      v.literal("binding_mismatch"),
      v.literal("ownership_required"),
      v.literal("membership_review"),
      v.literal("active_session"),
      v.literal("preferences_present"),
      v.literal("devices_present"),
      v.literal("lease_expired"),
    ),
  ),
  preferencesRemoval: v.optional(
    v.object({ schemaVersion: v.literal(1), verifiedAbsentAt: v.number() }),
  ),
  deviceCleanupProgress: v.optional(
    v.object({ cursor: v.union(v.string(), v.null()), teardownsScheduled: v.number() }),
  ),
  devicesRemoval: v.optional(
    v.object({
      schemaVersion: v.literal(1),
      verifiedAbsentAt: v.number(),
      teardownsScheduled: v.number(),
    }),
  ),
  inventoryCleanupProgress: v.optional(
    v.object({
      target: v.union(
        v.literal("playback"),
        v.literal("exports"),
        v.literal("notifications"),
        v.literal("safetyAlerts"),
        v.literal("deviceRegistrations"),
        v.literal("pendingInvitations"),
      ),
      cursor: v.string(),
    }),
  ),
  playbackRemoval: v.optional(
    v.object({ schemaVersion: v.literal(1), verifiedAbsentAt: v.number() }),
  ),
  exportsRemoval: v.optional(
    v.object({ schemaVersion: v.literal(1), verifiedAbsentAt: v.number() }),
  ),
  notificationsRemoval: v.optional(
    v.object({ schemaVersion: v.literal(1), verifiedAbsentAt: v.number() }),
  ),
  safetyAlertsRemoval: v.optional(
    v.object({ schemaVersion: v.literal(1), verifiedAbsentAt: v.number() }),
  ),
  deviceRegistrationsRemoval: v.optional(
    v.object({ schemaVersion: v.literal(1), verifiedAbsentAt: v.number() }),
  ),
  pendingInvitationsRemoval: v.optional(
    v.object({ schemaVersion: v.literal(1), verifiedAbsentAt: v.number() }),
  ),
})
  .index("by_user", ["userId"])
  .index("by_environment_quarantined", ["environment", "quarantinedAt"])
  .index("by_environment_status_due", ["environment", "status", "notBefore"])
  .index("by_environment_inventory_due", [
    "environment",
    "status",
    "pendingInvitationsRemoval",
    "notBefore",
  ]);
