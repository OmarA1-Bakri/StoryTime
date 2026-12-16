import { describe, expect, it } from "vitest";
import {
  type DeliveryUsage,
  deliveryUsageSchema,
  replayUsageCommandSchema,
  usageEconomicsPageSchema,
} from "./index";

const deliveryUsage: DeliveryUsage = {
  tickets: 3,
  providerAccepted: 1,
  providerRejected: 0,
  unregistered: 1,
  unavailable: 1,
  foregroundAcks: 2,
  videoBytes: Number.MAX_SAFE_INTEGER,
  captionsBytes: 123,
  thumbnailBytes: 0,
};

const identity = {
  responseId: "9ad84c30-f31e-4ffc-8ffb-22b1425ee708",
  chapterId: "chapter_1",
  resource: "video",
};
const open = { ...identity, kind: "open", grantId: "grant-1" };
const checkpoint = { ...identity, kind: "checkpoint", bytes: 0, final: true };
const invalidCounts = [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", null];

describe("delivery usage", () => {
  const chapter = {
    createdAt: 0,
    summary: {
      attempts: 0,
      failedAttempts: 0,
      retries: 0,
      unmeasuredAttempts: 0,
      stages: [],
      estimatedUsd: null,
      reconciledUsd: null,
    },
  };

  it("preserves optional chapter measurements and unknown prices", () => {
    const page = { chapters: [chapter, { ...chapter, deliveryUsage }], nextCursor: null };
    expect(usageEconomicsPageSchema.parse(page)).toEqual(page);
    expect(deliveryUsageSchema.parse(deliveryUsage)).toEqual(deliveryUsage);
  });

  it.each(Object.keys(deliveryUsage) as Array<keyof DeliveryUsage>)(
    "requires %s to be a nonnegative safe integer",
    (key) => {
      const incomplete: Partial<DeliveryUsage> = { ...deliveryUsage };
      delete incomplete[key];
      expect(deliveryUsageSchema.safeParse(incomplete).success).toBe(false);
      for (const value of invalidCounts) {
        expect(deliveryUsageSchema.safeParse({ ...deliveryUsage, [key]: value }).success).toBe(
          false,
        );
      }
    },
  );

  it.each([null, { ...deliveryUsage, responseId: identity.responseId }])(
    "rejects invalid chapter measurements %j",
    (invalidUsage) => {
      const page = { chapters: [{ ...chapter, deliveryUsage: invalidUsage }], nextCursor: null };
      expect(usageEconomicsPageSchema.safeParse(page).success).toBe(false);
    },
  );
});

describe("replay usage commands", () => {
  it.each([
    open,
    { ...open, chapterId: "A".repeat(256), grantId: "_", resource: "thumbnail" },
    checkpoint,
    { ...checkpoint, bytes: Number.MAX_SAFE_INTEGER, final: false, resource: "captions" },
  ])("accepts %j", (command) => {
    expect(replayUsageCommandSchema.parse(command)).toEqual(command);
  });

  it.each([
    { ...open, kind: "close" },
    { ...open, grantId: undefined },
    { ...open, grantId: "grant/1" },
    { ...open, grantId: "_".repeat(257) },
    { ...open, bytes: 1 },
    { ...checkpoint, grantId: open.grantId },
    { ...checkpoint, chapterId: "" },
    { ...checkpoint, resource: "audio" },
    { ...checkpoint, responseId: "9ad84c30-f31e-1ffc-8ffb-22b1425ee708" },
    { ...checkpoint, responseId: "9ad84c30-f31e-4ffc-7ffb-22b1425ee708" },
    { ...checkpoint, responseId: `${identity.responseId}\n` },
    { ...checkpoint, final: undefined },
    { ...checkpoint, final: "false" },
    ...[undefined, ...invalidCounts].map((bytes) => ({ ...checkpoint, bytes })),
    { ...checkpoint, originUrl: "https://example.invalid" },
  ])("rejects %j", (command) => {
    expect(replayUsageCommandSchema.safeParse(command).success).toBe(false);
  });
});
