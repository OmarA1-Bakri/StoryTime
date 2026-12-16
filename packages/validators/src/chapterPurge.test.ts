import { describe, expect, it } from "vitest";
import { chapterIllustrationKey } from "./chapterIllustration";
import {
  chapterPurgeClaimSchema,
  chapterPurgeCommandSchemas,
  chapterPurgeObjectSchema,
} from "./chapterPurge";

const fence = { deletionId: "deletion", targetId: "target", attempt: 1 };
const localStoreId = "ab123456-7890-4abc-8def-0123456789ab";
const object = {
  kind: "object",
  key: chapterIllustrationKey("a".repeat(64)),
  sha256: "b".repeat(64),
  byteLength: 32,
};
const capture = {
  kind: "capture",
  environment: "test",
  familyId: "family",
  chapterId: "chapter",
  recordingId: "recording",
  segmentId: "segment",
  egressId: "egress",
  key: "private/captures/fixture.webm",
  sha256: object.sha256,
  byteLength: 32,
};
const installedTrack = {
  ...object,
  key: `chapter-egress/v1/test/remote-camera/${"a".repeat(64)}-EG_fixture.mp4`,
};

describe("chapter purge generations", () => {
  const authorize = chapterPurgeCommandSchemas.authorize;

  it.each([null, "generation-3", "Ab09_.~+/=-", "A".repeat(1024)])(
    "preserves an exact nullable generation in an object claim and authorization %#",
    (versionId) => {
      const claim = { fence, target: { ...installedTrack, versionId } };
      expect(chapterPurgeClaimSchema.parse(claim)).toEqual(claim);
      expect(authorize.parse({ fence, versionId })).toEqual({ fence, versionId });
    },
  );

  it.each([
    undefined,
    "",
    "null",
    "generation-3 ",
    "generation-3\n",
    "generation-3\r\n",
    '"etag"',
    "version:3",
    "é",
    "A".repeat(1025),
    3,
  ])("rejects malformed or missing generation %#", (versionId) => {
    expect(
      chapterPurgeClaimSchema.safeParse({ fence, target: { ...installedTrack, versionId } })
        .success,
    ).toBe(false);
    expect(authorize.safeParse({ fence, versionId }).success).toBe(false);
  });

  it.each([undefined, localStoreId])(
    "rejects a non-UUID version for an illustration with store ID %s",
    (store) => {
      const target = { ...object, versionId: "generation-3", localStoreId: store };
      expect(chapterPurgeObjectSchema.safeParse(target).success).toBe(false);
      expect(chapterPurgeClaimSchema.safeParse({ fence, target }).success).toBe(false);
    },
  );
});

describe("chapter purge claim store IDs", () => {
  it.each([null, "123e4567-e89b-42d3-a456-426614174001"])(
    "preserves a bound illustration object with version %s",
    (versionId) => {
      const claim = { fence, target: { ...object, versionId, localStoreId } };
      expect(chapterPurgeClaimSchema.parse(claim)).toEqual(claim);
    },
  );

  it.each([object.key, "private/replays/fixture.mp4"])(
    "accepts an unmarked object at %s",
    (key) => {
      const claim = { fence, target: { ...object, key, versionId: null } };
      expect(chapterPurgeClaimSchema.parse(claim)).toEqual(claim);
    },
  );

  it.each([
    null,
    "",
    localStoreId.toUpperCase(),
    localStoreId.replace("-4abc-", "-5abc-"),
    localStoreId.replace("-8def-", "-7def-"),
    localStoreId + "\n",
  ])("rejects a noncanonical store ID %#", (invalid) => {
    expect(
      chapterPurgeClaimSchema.safeParse({
        fence,
        target: { ...object, versionId: null, localStoreId: invalid },
      }).success,
    ).toBe(false);
  });

  it.each([
    "private/replays/fixture.mp4",
    chapterIllustrationKey("a".repeat(63)),
    chapterIllustrationKey("A".repeat(64)),
    object.key.replace("/v1/", "/v2/"),
    object.key.replace(".webp", ".png"),
    object.key + "\n",
  ])("rejects a store ID for a key outside the canonical illustration namespace %#", (key) => {
    expect(
      chapterPurgeClaimSchema.safeParse({
        fence,
        target: { ...object, key, versionId: null, localStoreId },
      }).success,
    ).toBe(false);
  });

  it.each([capture, { ...capture, kind: "capture_probe", sha256: null }])(
    "accepts an unmarked $kind and rejects a store ID even with an illustration key",
    (target) => {
      const claim = { fence, target };
      expect(chapterPurgeClaimSchema.parse(claim)).toEqual(claim);
      expect(
        chapterPurgeClaimSchema.safeParse({
          fence,
          target: { ...target, key: object.key, localStoreId },
        }).success,
      ).toBe(false);
    },
  );

  it("rejects a store ID outside the target", () => {
    expect(
      chapterPurgeClaimSchema.safeParse({
        fence,
        target: { ...object, versionId: null },
        localStoreId,
      }).success,
    ).toBe(false);
  });
});
