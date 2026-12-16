import { describe, expect, it } from "vitest";
import { chapterIllustrationRequests } from "./chapterIllustration";
import { chapterIllustrationReference } from "./chapterTurnProcessing";

const image = {
  key: `private/illustrations/v1/${"a".repeat(64)}.webp`,
  sha256: "b".repeat(64),
  byteLength: 4 * 1024 * 1024,
  width: 2048,
  height: 2048,
  contentType: "image/webp",
};
const fence = {
  jobId: "job",
  workerId: "worker",
  leaseToken: "123e4567-e89b-42d3-a456-426614174000",
};
const version = "123e4567-e89b-42d3-a456-426614174001";
const localStoreId = "ab123456-7890-4abc-8def-0123456789ab";

describe("private illustration requests", () => {
  it("accepts bounded WebP metadata with the existing worker fence", () => {
    const reserve = { ...fence, image };
    const confirm = { ...fence, image: { ...image, version } };
    expect(chapterIllustrationRequests.reserve.parse(reserve)).toEqual(reserve);
    expect(chapterIllustrationRequests.confirm.parse(confirm)).toEqual(confirm);
  });

  it("preserves a canonical store ID at the top level of both requests", () => {
    const reserve = { ...fence, image, localStoreId };
    const confirm = { ...fence, image: { ...image, version }, localStoreId };
    expect(chapterIllustrationRequests.reserve.parse(reserve)).toEqual(reserve);
    expect(chapterIllustrationRequests.confirm.parse(confirm)).toEqual(confirm);
  });

  it.each([
    null,
    "",
    "store",
    localStoreId.toUpperCase(),
    localStoreId.replace("-4abc-", "-5abc-"),
    localStoreId.replace("-8def-", "-7def-"),
    localStoreId + "\n",
    " " + localStoreId,
  ])("rejects a noncanonical store ID %#", (invalid) => {
    expect(
      chapterIllustrationRequests.reserve.safeParse({ ...fence, image, localStoreId: invalid })
        .success,
    ).toBe(false);
    expect(
      chapterIllustrationRequests.confirm.safeParse({
        ...fence,
        image: { ...image, version },
        localStoreId: invalid,
      }).success,
    ).toBe(false);
  });

  it("rejects a store ID in a public illustration reference", () => {
    const reference = { sha256: image.sha256, version };
    expect(chapterIllustrationReference.parse(reference)).toEqual(reference);
    expect(chapterIllustrationReference.safeParse({ ...reference, localStoreId }).success).toBe(
      false,
    );
  });

  it.each([
    { key: "https://storage.example.test/image.webp" },
    { key: image.key + "\n" },
    { sha256: "B".repeat(64) },
    { sha256: image.sha256 + "\n" },
    { byteLength: 0 },
    { byteLength: 20.5 },
    { byteLength: image.byteLength + 1 },
    { width: 2049 },
    { height: 2049 },
    { width: 0 },
    { height: 1.5 },
    { contentType: "image/png" },
    { url: "https://storage.example.test/image.webp" },
    { bytes: [1] },
    { localStoreId },
  ])("rejects invalid or extra image fields %#", (change) => {
    const invalid = { ...image, ...change };
    expect(
      chapterIllustrationRequests.reserve.safeParse({ ...fence, image: invalid }).success,
    ).toBe(false);
    expect(
      chapterIllustrationRequests.confirm.safeParse({
        ...fence,
        image: { ...invalid, version },
      }).success,
    ).toBe(false);
  });

  it.each([
    undefined,
    null,
    "null",
    "",
    " ",
    "https://storage.example.test/version",
    "a".repeat(129),
  ])("requires a bounded opaque version on confirmation %#", (invalid) => {
    expect(
      chapterIllustrationRequests.confirm.safeParse({
        ...fence,
        image: { ...image, version: invalid },
      }).success,
    ).toBe(false);
  });

  it("rejects a reservation version, caller-supplied scope, and malformed fence", () => {
    expect(
      chapterIllustrationRequests.reserve.safeParse({
        ...fence,
        image: { ...image, version: null },
      }).success,
    ).toBe(false);
    expect(
      chapterIllustrationRequests.reserve.safeParse({ ...fence, chapterId: "other", image })
        .success,
    ).toBe(false);
    expect(
      chapterIllustrationRequests.confirm.safeParse({
        ...fence,
        leaseToken: "invalid",
        image: { ...image, version },
      }).success,
    ).toBe(false);
  });
});
