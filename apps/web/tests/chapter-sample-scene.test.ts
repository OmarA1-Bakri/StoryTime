import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep the offline web typecheck independent of Convex's generated declarations.
const { reviewSampleScene, selectSampleScene } = await vi.importActual<{
  reviewSampleScene(candidate: unknown): unknown;
  selectSampleScene(input: unknown): unknown;
}>("../../../convex/lib/chapterSampleScene");

const youngerSeed = {
  character: "character-moon-cat",
  setting: "setting-cloud-garden",
  problem: "problem-lost-stars",
  tone: "tone-giggly",
  visualFormat: "visual-format-picture-book",
};

const olderSeed = {
  character: "character-storm-detective",
  setting: "setting-floating-market",
  problem: "problem-time-loop",
  tone: "tone-heartwarming",
  visualFormat: "visual-format-graphic-novel",
};

const forwardCompatibleSeed = {
  character: "character-memory-keeper",
  setting: "setting-orbit-station",
  problem: "problem-vanishing-constellation",
  tone: "tone-uplifting",
  visualFormat: "visual-format-cinematic",
};

const selection = { sequence: 1, ageBand: "6-8", seed: youngerSeed };
const openingScene = {
  art: "garden",
  caption: "The stars are gone, but one little sparkle is waiting by the path.",
  fallback: false,
};
const fallback = {
  art: "stars",
  caption: "A soft light glows while the story takes a breath.",
  fallback: true,
};

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("sample scene selection", () => {
  it("selects a deterministic arc in arbitrary request order and holds its closing scene", () => {
    const ending = selectSampleScene({ ...selection, sequence: 3 });
    expect(ending).toEqual({
      art: "garden",
      caption: "The last star finds its place, and the sky shines again.",
      fallback: false,
    });
    expect(selectSampleScene(selection)).toEqual(openingScene);
    expect(selectSampleScene({ ...selection, sequence: 2 })).toEqual({
      art: "garden",
      caption: "The sparkle lights up a trail of tiny stars hiding in the clouds.",
      fallback: false,
    });
    expect(selectSampleScene(selection)).toEqual(openingScene);
    expect(selectSampleScene({ ...selection, sequence: Number.MAX_SAFE_INTEGER })).toEqual(ending);
  });

  it("uses the locked setting for art and the locked problem for the story", () => {
    expect(
      selectSampleScene({
        ...selection,
        seed: { ...youngerSeed, setting: "setting-sunken-library" },
      }),
    ).toEqual({ ...openingScene, art: "ocean" });
    expect(
      selectSampleScene({
        ...selection,
        seed: { ...youngerSeed, problem: "problem-sleepy-sun" },
      }),
    ).toEqual({
      art: "garden",
      caption: "The sun is still asleep, so the morning flowers keep their petals closed.",
      fallback: false,
    });
  });

  it.each([
    [
      "9-10",
      olderSeed,
      "ocean",
      "The town clock chimes three, and the same paper kite passes again.",
    ],
    [
      "11-12",
      forwardCompatibleSeed,
      "stars",
      "One star disappears from the constellation chart each time the dome turns.",
    ],
  ] as const)("uses the approved catalogue for the %s age band", (ageBand, seed, art, caption) => {
    expect(selectSampleScene({ ...selection, ageBand, seed })).toEqual({
      art,
      caption,
      fallback: false,
    });
  });

  it("supports the development sandbox", () => {
    vi.stubEnv("APP_ENV", "development");
    expect(selectSampleScene(selection)).toEqual(openingScene);
  });

  it.each([undefined, "", "production", "preview", "staging"])(
    "fails closed when APP_ENV is %s",
    (environment) => {
      vi.stubEnv("APP_ENV", environment);
      expect(selectSampleScene(selection)).toBeNull();
      expect(selectSampleScene({ ...selection, forceFallback: true })).toBeNull();
      expect(
        reviewSampleScene({ art: "garden", caption: openingScene.caption, review: "approved" }),
      ).toBeNull();
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1"])(
    "rejects invalid sequence %s",
    (sequence) => {
      expect(selectSampleScene({ ...selection, sequence })).toBeNull();
    },
  );

  it.each([
    { ...selection, ageBand: "2-5" },
    { ...selection, ageBand: "9-10" },
    { ...selection, forceFallback: "true" },
    { ...selection, seed: null },
    { ...selection, seed: { ...youngerSeed, character: "Moon Cat" } },
    { ...selection, seed: { ...youngerSeed, setting: "setting-unlisted" } },
    { ...selection, seed: { ...youngerSeed, problem: "problem-time-loop" } },
    {
      ...selection,
      seed: { ...youngerSeed, tone: "Free text", visualFormat: "visual-format-picture-book" },
    },
    { ...selection, seed: { ...youngerSeed, visualFormat: "setting-cloud-garden" } },
    { ...selection, seed: { ...youngerSeed, extra: "FREE-TEXT-FIXTURE" } },
    { ...selection, seed: { ...youngerSeed, problem: undefined }, forceFallback: true },
    { ...selection, caption: "FREE-TEXT-FIXTURE" },
    undefined,
  ])("rejects invalid selection %#", (input) => {
    expect(selectSampleScene(input)).toBeNull();
  });

  it("uses the reviewed fallback for a blocked scene and recovers on the next selection", () => {
    expect(selectSampleScene({ ...selection, forceFallback: true })).toEqual(fallback);
    expect(selectSampleScene({ ...selection, sequence: 2 })).toMatchObject({ fallback: false });
    expect(selectSampleScene(selection)).toEqual(openingScene);
  });
});

describe("review before publication", () => {
  const candidate = { art: "garden", caption: openingScene.caption, review: "approved" };

  it("projects only the approved public scene fields", () => {
    expect(reviewSampleScene(candidate)).toEqual(openingScene);
  });

  it.each([
    null,
    { ...candidate, review: "blocked" },
    { ...candidate, review: "unreviewed" },
    { ...candidate, art: "unlisted" },
    { ...candidate, caption: "" },
    { ...candidate, caption: "x".repeat(161) },
    { ...candidate, caption: candidate.caption.padStart(161) },
    { ...candidate, caption: "Unreviewed caption fixture." },
    { ...candidate, extra: "FREE-TEXT-FIXTURE" },
  ])("returns only the canned fallback for malformed or unapproved result %#", (result) => {
    expect(reviewSampleScene(result)).toEqual(fallback);
  });
});
