import type { ValidatorJSON } from "convex/values";
import { describe, expect, it, vi } from "vitest";

const { default: schema } = await vi.importActual<{
  default: { export(): string };
}>("../../../convex/schema");
const { tables } = JSON.parse(schema.export()) as {
  tables: Array<{
    tableName: string;
    documentType: ValidatorJSON;
    indexes: Array<{ indexDescriptor: string; fields: string[] }>;
  }>;
};
const jobs = tables.find(({ tableName }) => tableName === "jobs");
if (!jobs) throw new Error("Missing jobs table in Convex schema");

const requestId = "synthetic-export-request";
const familyId = "synthetic-family";
const callId = "synthetic-call";
const deviceId = "synthetic-device";
const syntheticIdTables = new Map([
  [requestId, "privacyExportRequests"],
  [familyId, "families"],
  [callId, "callSessions"],
  [deviceId, "trustedDevices"],
]);

// Check the exported Convex validator locally, using synthetic IDs with explicit table ownership.
function matches(value: unknown, validator: ValidatorJSON): boolean {
  switch (validator.type) {
    case "number":
    case "string":
      return typeof value === validator.type;
    case "literal":
      return value === validator.value;
    case "id":
      return typeof value === "string" && syntheticIdTables.get(value) === validator.tableName;
    case "union":
      return validator.value.some((member) => matches(value, member));
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const fields = value as Record<string, unknown>;
      return (
        Object.keys(fields).every((key) => Object.hasOwn(validator.value, key)) &&
        Object.entries(validator.value).every(([key, { optional, fieldType }]) =>
          Object.hasOwn(fields, key) ? matches(fields[key], fieldType) : optional,
        )
      );
    }
    default:
      throw new Error(`Unsupported job validator type ${validator.type}`);
  }
}

const queued = {
  schemaVersion: 1,
  version: 1,
  environment: "test",
  idempotencyKey: "synthetic-key",
  payloadVersion: 1,
  status: "QUEUED",
  priority: 0,
  attempt: 0,
  maxAttempts: 3,
  notBefore: 10,
  createdAt: 10,
  updatedAt: 10,
};
const privacyExport = { ...queued, kind: "PRIVACY_EXPORT", payload: { requestId } };
const reconcileStorage = { ...queued, kind: "RECONCILE_STORAGE", payload: { familyId } };
const notification = {
  ...queued,
  kind: "CALL_NOTIFICATION",
  payload: {
    callId,
    deviceId,
    deviceVersion: 2,
    authorityRevision: 1,
    expiresAt: 60_010,
    pushTokenRef: "synthetic-ref",
  },
};
const lease = { workerId: "synthetic-worker", expiresAt: 40, heartbeatAt: 10, phase: "starting" };

describe("shared jobs schema", () => {
  it("retains the existing indexes and supports a bounded kind-scoped idempotency lookup", () => {
    expect(jobs.indexes).toEqual(
      expect.arrayContaining([
        { indexDescriptor: "by_idempotency_key", fields: ["idempotencyKey"] },
        { indexDescriptor: "by_idempotency_key_kind", fields: ["idempotencyKey", "kind"] },
        {
          indexDescriptor: "by_environment_kind_status_due",
          fields: ["environment", "kind", "status", "notBefore"],
        },
        { indexDescriptor: "by_kind_notification_call", fields: ["kind", "payload.callId"] },
      ]),
    );
  });

  it.each([
    ["legacy queued export", privacyExport],
    ["leased export", { ...privacyExport, status: "CLAIMED", lease }],
    ["queued recount", reconcileStorage],
    ["queued call prompt", notification],
    [
      "prepared call prompt",
      {
        ...notification,
        status: "CLAIMED",
        lease: { ...lease, phase: "publishing" },
        dispatch: "prepared",
      },
    ],
    [
      "terminal call prompt",
      {
        ...notification,
        status: "COMPLETE",
        dispatch: "accepted",
        acknowledgedAt: 30,
        payload: { callId, deviceId, deviceVersion: 2, authorityRevision: 1, expiresAt: 60_010 },
      },
    ],
    [
      "leased recount",
      {
        ...reconcileStorage,
        environment: "development",
        status: "CLAIMED",
        lease: { ...lease, phase: "publishing" },
      },
    ],
  ])("accepts a valid %s envelope", (_name, row) => {
    expect(matches(row, jobs.documentType)).toBe(true);
  });

  it.each([
    ["export with recount payload", { ...privacyExport, payload: { familyId } }],
    ["recount with export payload", { ...reconcileStorage, payload: { requestId } }],
    ["export with both references", { ...privacyExport, payload: { requestId, familyId } }],
    ["recount with both references", { ...reconcileStorage, payload: { familyId, requestId } }],
    [
      "recount with progress in payload",
      { ...reconcileStorage, payload: { familyId, cursor: "x" } },
    ],
    ["recount with wrong ID table", { ...reconcileStorage, payload: { familyId: requestId } }],
    ["export with wrong ID table", { ...privacyExport, payload: { requestId: familyId } }],
    ["production recount", { ...reconcileStorage, environment: "production" }],
    ["production call prompt", { ...notification, environment: "production" }],
    [
      "raw token field",
      { ...notification, payload: { ...notification.payload, token: "private" } },
    ],
    ["call prompt with export payload", { ...notification, payload: { requestId } }],
    [
      "call prompt with wrong device ID table",
      { ...notification, payload: { ...notification.payload, deviceId: familyId } },
    ],
    [
      "call prompt with provider-reported device acknowledgement",
      { ...notification, dispatch: "acknowledged" },
    ],
    ["unknown lease phase", { ...reconcileStorage, lease: { ...lease, phase: "scanning" } }],
  ])("rejects %s", (_name, row) => {
    expect(matches(row, jobs.documentType)).toBe(false);
  });
});
