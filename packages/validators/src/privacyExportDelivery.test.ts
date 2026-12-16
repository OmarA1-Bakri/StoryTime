import { describe, expect, it } from "vitest";
import { privacyExportSnapshotSchema } from "./privacyExportDelivery";

const snapshot = {
  schemaVersion: 1,
  policy: "synthetic_v1",
  requestedAt: 1_800_000_000_000,
  ownerMembership: { role: "owner", createdAt: 1_700_000_000_000 },
};

describe("privacy export archive snapshot", () => {
  it("accepts the exact synthetic owner snapshot", () => {
    expect(privacyExportSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  });

  it.each([
    ["a future schema version", { ...snapshot, schemaVersion: 2 }],
    ["an unapproved policy", { ...snapshot, policy: "production_v1" }],
    ["a missing timestamp", { ...snapshot, requestedAt: undefined }],
    ["a fractional timestamp", { ...snapshot, requestedAt: 1.5 }],
    ["an unsafe timestamp", { ...snapshot, requestedAt: Number.MAX_SAFE_INTEGER + 1 }],
    ["an unauthorized role", { ...snapshot, ownerMembership: { role: "guardian", createdAt: 0 } }],
    ["a negative timestamp", { ...snapshot, ownerMembership: { role: "owner", createdAt: -1 } }],
    [
      "nested identifiers",
      { ...snapshot, ownerMembership: { ...snapshot.ownerMembership, userId: "user_synthetic" } },
    ],
    ["an archive URL", { ...snapshot, url: "https://storage.example/private" }],
    ["a status envelope", { snapshot, status: "ready" }],
  ])("rejects %s", (_label, value) => {
    expect(privacyExportSnapshotSchema.safeParse(value).success).toBe(false);
  });
});
