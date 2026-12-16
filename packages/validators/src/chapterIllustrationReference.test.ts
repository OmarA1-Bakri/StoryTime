import { describe, expect, it } from "vitest";
import { chapterIllustrationRequests } from "./chapterIllustration";
import { chapterTurnProcessingRequests, chapterTurnStages } from "./chapterTurnProcessing";

const illustration = {
  sha256: "b".repeat(64),
  version: "123e4567-e89b-42d3-a456-426614174001",
};
const fence = {
  jobId: "job",
  workerId: "worker",
  leaseToken: "123e4567-e89b-42d3-a456-426614174000",
};
const completion = {
  ...fence,
  output: {
    kind: "approved",
    storyBeat: "A comet crossed the sky.",
    caption: "A comet crossed the sky.",
    nextTurnPrompt: "Where did it go?",
    image: { art: "stars" },
    usage: chapterTurnStages.map((stage) => ({
      stage,
      status: "succeeded",
      provider: "fixture",
      model: "fixture-v1",
      units: stage === "stt" ? 100 : 1,
      unit: stage === "stt" ? "audio_ms" : "request",
      costMicros: 0,
    })),
  },
};

function finishWithImage(image: unknown) {
  return chapterTurnProcessingRequests.finish.safeParse({
    ...completion,
    output: { ...completion.output, image },
  });
}

describe("private illustration references on turn completion", () => {
  it("accepts the digest and version returned by confirmation", () => {
    const { image } = chapterIllustrationRequests.confirm.parse({
      ...fence,
      image: {
        ...illustration,
        key: `private/illustrations/v1/${"a".repeat(64)}.webp`,
        byteLength: 100,
        width: 32,
        height: 32,
        contentType: "image/webp",
      },
    });
    const reference = { sha256: image.sha256, version: image.version };
    const request = { art: "stars", illustration: reference };
    expect(finishWithImage(request)).toMatchObject({
      success: true,
      data: { output: { image: request } },
    });
  });

  it("accepts catalog art alone and preserves the original image shape", () => {
    expect(chapterTurnProcessingRequests.finish.parse(completion)).toEqual(completion);
  });

  it("requires valid catalogue art even with a valid reference", () => {
    expect(finishWithImage({ illustration }).success).toBe(false);
    expect(finishWithImage({ art: "unknown", illustration }).success).toBe(false);
  });

  it.each([
    ["a null reference", null],
    ["a missing digest", { version: illustration.version }],
    ["a missing version", { sha256: illustration.sha256 }],
    ["a short digest", { ...illustration, sha256: "b".repeat(63) }],
    ["an uppercase digest", { ...illustration, sha256: "B".repeat(64) }],
    ["a nonhex digest", { ...illustration, sha256: "g".repeat(64) }],
    ["a null version", { ...illustration, version: null }],
    ["the reserved null sentinel", { ...illustration, version: "null" }],
    ["an empty version", { ...illustration, version: "" }],
    ["an overlong version", { ...illustration, version: "a".repeat(129) }],
    ["a URL as a version", { ...illustration, version: "https://storage.example.test/version" }],
    ["a key field", { ...illustration, key: "private/illustrations/v1/example.webp" }],
    ["a URL field", { ...illustration, url: "https://storage.example.test/image.webp" }],
  ])("rejects %s", (_label, invalid) => {
    expect(finishWithImage({ art: "stars", illustration: invalid }).success).toBe(false);
  });
});
