import { defineTable } from "convex/server";
import { v } from "convex/values";
import { privacyExportStatusValues } from "../../packages/validators/src/privacyExport";

const environment = v.union(v.literal("development"), v.literal("test"));

export const privacyExportReceipt = v.object({
  requestId: v.string(),
  status: v.union(...privacyExportStatusValues.map((status) => v.literal(status))),
  updatedAt: v.number(),
});

const snapshot = v.object({
  schemaVersion: v.literal(1),
  policy: v.literal("synthetic_v1"),
  requestedAt: v.number(),
  ownerMembership: v.object({ role: v.literal("owner"), createdAt: v.number() }),
});

const jobFields = {
  schemaVersion: v.literal(1),
  version: v.number(),
  environment,
  idempotencyKey: v.string(),
  payloadVersion: v.literal(1),
  status: v.union(
    v.literal("QUEUED"),
    v.literal("CLAIMED"),
    v.literal("RETRY_WAIT"),
    v.literal("COMPLETE"),
    v.literal("CANCELLED"),
    v.literal("DEAD_LETTER"),
  ),
  priority: v.number(),
  attempt: v.number(),
  maxAttempts: v.number(),
  notBefore: v.number(),
  lease: v.optional(
    v.object({
      workerId: v.string(),
      expiresAt: v.number(),
      heartbeatAt: v.number(),
      phase: v.union(v.literal("starting"), v.literal("publishing")),
    }),
  ),
  startedAt: v.optional(v.number()),
  completedAt: v.optional(v.number()),
  createdAt: v.number(),
  updatedAt: v.number(),
};

export const privacyExportTables = {
  privacyExportRequests: defineTable({
    schemaVersion: v.literal(1),
    version: v.number(),
    environment,
    requestedByUserId: v.id("users"),
    familyId: v.id("families"),
    ...privacyExportReceipt.fields,
    requestKey: v.string(),
    // Legacy queued requests can lack the scheduling deadline and owner binding.
    ownerMembershipId: v.optional(v.id("familyMembers")),
    expiresAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_requester_request", ["requestedByUserId", "requestKey"])
    .index("by_requester_environment_created", ["requestedByUserId", "environment", "createdAt"])
    .index("by_environment_status_expiry", ["environment", "status", "expiresAt"])
    .index("by_requester_family_environment_created", [
      "requestedByUserId",
      "familyId",
      "environment",
      "createdAt",
    ]),

  privacyExportArchives: defineTable({
    exportRequestId: v.id("privacyExportRequests"),
    expiresAt: v.number(),
    snapshot,
  }).index("by_request", ["exportRequestId"]),

  jobs: defineTable(
    v.union(
      v.object({
        ...jobFields,
        kind: v.literal("PRIVACY_EXPORT"),
        payload: v.object({ requestId: v.id("privacyExportRequests") }),
      }),
      v.object({
        ...jobFields,
        kind: v.literal("RECONCILE_STORAGE"),
        payload: v.object({ familyId: v.id("families") }),
      }),
      v.object({
        ...jobFields,
        kind: v.literal("CALL_NOTIFICATION"),
        payload: v.object({
          callId: v.id("callSessions"),
          deviceId: v.id("trustedDevices"),
          deviceVersion: v.number(),
          authorityRevision: v.number(),
          expiresAt: v.number(),
          pushTokenRef: v.optional(v.string()),
        }),
        dispatch: v.optional(
          v.union(
            v.literal("prepared"),
            v.literal("authorized"),
            v.literal("accepted"),
            v.literal("unknown"),
          ),
        ),
        acknowledgedAt: v.optional(v.number()),
        acknowledgedDispatch: v.optional(v.object({ digest: v.string(), expiresAt: v.number() })),
        receiptPersisted: v.optional(v.literal(true)),
      }),
    ),
  )
    .index("by_idempotency_key", ["idempotencyKey"])
    .index("by_idempotency_key_kind", ["idempotencyKey", "kind"])
    .index("by_kind_export_request", ["kind", "payload.requestId"])
    .index("by_kind_notification_call", ["kind", "payload.callId"])
    .index("by_environment_kind_status_due", ["environment", "kind", "status", "notBefore"]),
};
