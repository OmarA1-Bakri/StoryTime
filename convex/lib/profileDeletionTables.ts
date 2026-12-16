import { defineTable } from "convex/server";
import { v } from "convex/values";

export const profileDeletionJobs = defineTable({
  schemaVersion: v.literal(1),
  environment: v.union(v.literal("development"), v.literal("test")),
  familyId: v.id("families"),
  profileId: v.id("profiles"),
  requestedByUserId: v.id("users"),
  deviceId: v.id("trustedDevices"),
  requestId: v.string(),
  removalRequestId: v.id("dataRemovalRequests"),
  createdAt: v.number(),
  updatedAt: v.number(),
  version: v.number(),
  status: v.union(
    v.literal("queued"),
    v.literal("running"),
    v.literal("retry_wait"),
    v.literal("partial"),
    v.literal("further_inventory_pending"),
  ),
  attempt: v.number(),
  notBefore: v.number(),
  leaseExpiresAt: v.optional(v.number()),
  heartbeatAt: v.optional(v.number()),
  cursor: v.optional(v.union(v.string(), v.null())),
  passHasUnreconciledChapters: v.optional(v.boolean()),
  unresolvedPasses: v.optional(v.number()),
  chaptersVerifiedAt: v.optional(v.number()),
  invitationsVerifiedAt: v.optional(v.number()),
  profileMinimizedAt: v.optional(v.number()),
  legacyCleanupDueAt: v.optional(v.union(v.number(), v.null())),
  legacyCleanup: v.optional(
    v.union(
      v.object({
        version: v.number(),
        stage: v.union(v.literal("storyChoices"), v.literal("presence")),
        cursor: v.union(v.string(), v.null()),
        conflict: v.boolean(),
      }),
      v.object({
        version: v.number(),
        stage: v.literal("verified"),
      }),
      v.object({
        version: v.number(),
        stage: v.literal("review"),
        reason: v.union(
          v.literal("binding_mismatch"),
          v.literal("row_conflict"),
          v.literal("progress_mismatch"),
        ),
      }),
    ),
  ),
  campaignCleanupDueAt: v.optional(v.union(v.number(), v.null())),
  campaignCleanup: v.optional(
    v.union(
      v.object({
        version: v.number(),
        stage: v.literal("campaigns"),
        cursor: v.string(),
        conflict: v.boolean(),
      }),
      v.object({
        version: v.number(),
        stage: v.literal("verified"),
      }),
      v.object({
        version: v.number(),
        stage: v.literal("review"),
        reason: v.union(
          v.literal("binding_mismatch"),
          v.literal("row_conflict"),
          v.literal("progress_mismatch"),
        ),
      }),
    ),
  ),
  failureCode: v.optional(
    v.union(
      v.literal("binding_mismatch"),
      v.literal("chapter_conflict"),
      v.literal("invitation_conflict"),
      v.literal("minimization_conflict"),
      v.literal("lease_expired"),
    ),
  ),
})
  .index("by_profile", ["profileId"])
  .index("by_requester_request", ["requestedByUserId", "requestId"])
  .index("by_environment_status_minimization_due", [
    "environment",
    "status",
    "profileMinimizedAt",
    "notBefore",
  ])
  .index("by_environment_status_legacy_due", [
    "environment",
    "status",
    "legacyCleanupDueAt",
    "profileMinimizedAt",
  ])
  .index("by_environment_status_campaign_due", [
    "environment",
    "status",
    "campaignCleanupDueAt",
    "legacyCleanup.stage",
    "profileMinimizedAt",
  ]);
