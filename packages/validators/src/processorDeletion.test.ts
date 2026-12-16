import { describe, expect, it } from "vitest";
import { processorDeletionResultSchema, processorDeletionTaskSchema } from "./index";

const deleteTask = {
  targetDigest: "a".repeat(64),
  operationDigest: "b".repeat(64),
  attempt: 1,
  mode: "delete",
};
const expiryTask = { ...deleteTask, mode: "expiry" };
const evidenceDigest = "c".repeat(64);

describe("processor deletion task", () => {
  it.each([deleteTask, { ...expiryTask, attempt: Number.MAX_SAFE_INTEGER }])(
    "accepts a valid $mode task",
    (task) => {
      expect(processorDeletionTaskSchema.parse(task)).toEqual(task);
    },
  );

  it.each([
    ["uppercase target digest", { targetDigest: "A".repeat(64) }],
    ["non-hex operation digest", { operationDigest: "x".repeat(64) }],
    ["digest with trailing newline", { operationDigest: `${"b".repeat(64)}\n` }],
    ["zero attempt", { attempt: 0 }],
    ["negative attempt", { attempt: -1 }],
    ["fractional attempt", { attempt: 1.5 }],
    ["unsafe attempt", { attempt: Number.MAX_SAFE_INTEGER + 1 }],
    ["unknown mode", { mode: "storage" }],
    ["client-controlled expiry", { expiresAt: 2_000_000 }],
    ["opaque target identifiers", { targetId: "private-target" }],
  ])("rejects %s", (_label, fields) => {
    expect(processorDeletionTaskSchema.safeParse({ ...deleteTask, ...fields }).success).toBe(false);
  });
});

describe("processor deletion result", () => {
  it.each([
    { ...deleteTask, state: "requested" },
    { ...deleteTask, state: "executed" },
    { ...deleteTask, state: "unsupported" },
    { ...expiryTask, state: "unsupported" },
    { ...expiryTask, state: "expiry_pending" },
    { ...deleteTask, state: "confirmed", evidenceDigest },
    { ...expiryTask, state: "expiry_confirmed", evidenceDigest },
  ])("accepts a $mode result in state $state", (result) => {
    expect(processorDeletionResultSchema.parse(result)).toEqual(result);
  });

  it.each([
    ["confirmation without evidence", { ...deleteTask, state: "confirmed" }],
    ["expiry confirmation without evidence", { ...expiryTask, state: "expiry_confirmed" }],
    [
      "confirmation with malformed evidence",
      { ...deleteTask, state: "confirmed", evidenceDigest: "bad" },
    ],
    [
      "evidence attached to request acceptance",
      { ...deleteTask, state: "requested", evidenceDigest },
    ],
    ["evidence attached to execution", { ...deleteTask, state: "executed", evidenceDigest }],
    [
      "evidence attached to unsupported outcome",
      { ...deleteTask, state: "unsupported", evidenceDigest },
    ],
    [
      "evidence attached to pending expiry",
      { ...expiryTask, state: "expiry_pending", evidenceDigest },
    ],
    ["capture provider finality", { ...deleteTask, state: "provider_final", evidenceDigest }],
    ["storage absence", { ...deleteTask, state: "absent", evidenceDigest }],
    ["identity deletion", { ...deleteTask, state: "clerk_deleted", evidenceDigest }],
    [
      "worker-supplied timestamp",
      { ...expiryTask, state: "expiry_confirmed", evidenceDigest, confirmedAt: 2_000_000 },
    ],
    [
      "untrusted provider detail",
      { ...deleteTask, state: "confirmed", evidenceDigest, receipt: "raw-detail" },
    ],
  ])("rejects %s", (_label, result) => {
    expect(processorDeletionResultSchema.safeParse(result).success).toBe(false);
  });
});
