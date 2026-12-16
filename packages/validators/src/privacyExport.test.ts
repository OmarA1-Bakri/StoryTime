import { describe, expect, it } from "vitest";
import {
  privacyExportCommandSchema,
  privacyExportLatestSchema,
  privacyExportStatusSchema,
} from "./privacyExport";

const requestId = "123e4567-e89b-42d3-a456-426614174000";
const command = { familyId: "family_synthetic", requestId };
const status = { requestId, status: "queued", updatedAt: 1_800_000_000_000 };

describe("privacy export command", () => {
  it("accepts an opaque family ID and UUIDv4 request ID", () => {
    expect(privacyExportCommandSchema.parse(command)).toEqual(command);
  });

  it.each([
    { familyId: "" },
    { familyId: "family/synthetic" },
    { familyId: `${command.familyId}\n` },
    { familyId: "a".repeat(129) },
    { requestId: "request_synthetic" },
    { requestId: requestId.replace("-42d3-", "-72d3-") },
    { requestId: requestId.replace("-a456-", "-7456-") },
    { requestId: `${requestId}\n` },
    { requestId: undefined },
    { scope: "whole_family" },
    { recentAuthProof: "unexpected" },
  ])("rejects invalid or additional arguments %#", (overrides) => {
    expect(privacyExportCommandSchema.safeParse({ ...command, ...overrides }).success).toBe(false);
  });
});

describe("privacy export status", () => {
  it.each(["queued", "processing", "ready", "failed", "expired"])(
    "accepts a %s receipt",
    (state) => {
      const receipt = { ...status, status: state };
      expect(privacyExportStatusSchema.parse(receipt)).toEqual(receipt);
    },
  );

  it.each([
    { requestId: "request_synthetic" },
    { status: "complete" },
    { updatedAt: -1 },
    { updatedAt: 0.5 },
    { updatedAt: Number.MAX_SAFE_INTEGER + 1 },
    { updatedAt: undefined },
    { familyId: command.familyId },
    { downloadUrl: "https://example.test/export" },
    { archive: {} },
    { jobId: "internal" },
  ])("rejects invalid or additional receipt fields %#", (overrides) => {
    expect(privacyExportStatusSchema.safeParse({ ...status, ...overrides }).success).toBe(false);
  });
});

describe("latest privacy export target", () => {
  it("accepts only an opaque family ID", () => {
    expect(privacyExportLatestSchema.parse({ familyId: command.familyId })).toEqual({
      familyId: command.familyId,
    });
    expect(privacyExportLatestSchema.safeParse(command).success).toBe(false);
    expect(privacyExportLatestSchema.safeParse({ familyId: "invalid/family" }).success).toBe(false);
  });
});
