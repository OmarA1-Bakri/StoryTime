import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createStoryProvider,
  createImageProvider,
  createReviewProvider,
  createSafetyProvider,
  createTextProvider,
  createTrackOutputProvider,
  resolveWorkerProviderMode,
} from "./providerFactory";
import { FalImageProvider, MockImageProvider } from "./image/ImageProvider";
import { MockTrackOutputProvider } from "./output/TrackOutputProvider";
import { MockReviewProvider } from "./review/ReviewProvider";
import { MockSafetyProvider, OpenAiSafetyProvider } from "./safety/SafetyProvider";
import { SafeStoryProvider } from "./story/SafeStoryProvider";
import { MockStructuredStoryProvider } from "./story/StructuredStoryProvider";
import { SubmittedWavProvider } from "./text/SubmittedWavProvider";
import { MockTextProvider } from "./text/TextProvider";

describe("providerFactory", () => {
  const controlledEnvironment = [
    "APP_ENV",
    "NODE_ENV",
    "AI_MODE",
    "OPENAI_API_KEY",
    "OPENAI_ZDR_APPROVED",
    "GROQ_API_KEY",
    "GROQ_ZDR_ENABLED",
    "FAL_KEY",
    "FAL_IMAGE_ENDPOINT",
    "FAL_PRIVATE_OUTPUT_VERIFIED",
    "FAL_MEDIA_RETENTION_VERIFIED",
  ] as const;
  const providers = [
    ["story", createStoryProvider, MockStructuredStoryProvider],
    ["text", createTextProvider, MockTextProvider],
    ["image", createImageProvider, MockImageProvider],
    ["safety", createSafetyProvider, MockSafetyProvider],
    ["review", createReviewProvider, MockReviewProvider],
    ["track output", createTrackOutputProvider, MockTrackOutputProvider],
  ] as const;
  const blockedFetch = vi.fn(() => {
    throw new Error("Unexpected network request");
  });

  beforeEach(() => {
    for (const name of controlledEnvironment) vi.stubEnv(name, undefined);
    blockedFetch.mockClear();
    vi.stubGlobal("fetch", blockedFetch);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    expect(blockedFetch).not.toHaveBeenCalled();
  });

  it("defaults to mock mode", () => {
    expect(resolveWorkerProviderMode(undefined)).toBe("mock");
  });

  describe.each(providers)("%s factory", (_name, createProvider, MockProvider) => {
    it.each([
      [undefined, undefined, undefined],
      ["development", "development", undefined],
      ["test", "test", "mock"],
    ])("allows synthetic adapters for APP_ENV=%s NODE_ENV=%s AI_MODE=%s", (app, node, mode) => {
      vi.stubEnv("APP_ENV", app);
      vi.stubEnv("NODE_ENV", node);
      vi.stubEnv("AI_MODE", mode);
      expect(createProvider()).toBeInstanceOf(MockProvider);
    });

    it.each([
      ["production", undefined, undefined],
      [undefined, "production", "mock"],
      ["production", "test", "mock"],
      ["development", "production", undefined],
      ["production", "production", "mock"],
      ["preview", "test", "mock"],
      ["produciton", "test", undefined],
    ])("rejects synthetic adapters for APP_ENV=%s NODE_ENV=%s AI_MODE=%s", (app, node, mode) => {
      vi.stubEnv("APP_ENV", app);
      vi.stubEnv("NODE_ENV", node);
      vi.stubEnv("AI_MODE", mode);
      expect(createProvider).toThrow(
        "Mock worker providers require a development or test environment",
      );
    });

    it.each(["", "local", "LIVE", "live ", "unsupported"])("rejects AI_MODE=%j", (mode) => {
      vi.stubEnv("AI_MODE", mode);
      expect(createProvider).toThrow("Unsupported AI_MODE");
    });
  });

  it("applies the same restrictions to direct mode resolution", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => resolveWorkerProviderMode(undefined)).toThrow("Mock worker providers");
    expect(() => resolveWorkerProviderMode("mock")).toThrow("Mock worker providers");
    expect(() => resolveWorkerProviderMode("unsupported")).toThrow("Unsupported AI_MODE");
    expect(resolveWorkerProviderMode("live")).toBe("live");
  });

  it("requires live provider credentials instead of silently using mocks", () => {
    process.env.AI_MODE = "live";
    process.env.APP_ENV = "production";
    expect(() => createStoryProvider()).toThrow("OPENAI_API_KEY is required");
    expect(() => createSafetyProvider()).toThrow("OPENAI_API_KEY is required");
    expect(() => createTextProvider()).toThrow("GROQ_API_KEY is required");
    expect(() => createImageProvider()).toThrow("FAL_KEY is required");
    process.env.FAL_KEY = "fixture-key";
    expect(() => createImageProvider()).toThrow("FAL_IMAGE_ENDPOINT is required");
  });

  it("requires verified child-data controls instead of accepting credentials alone", () => {
    process.env.AI_MODE = "live";
    process.env.OPENAI_API_KEY = "openai-key";
    process.env.APP_ENV = "production";
    process.env.GROQ_API_KEY = "groq-key";
    process.env.GROQ_ZDR_ENABLED = "false";
    process.env.FAL_KEY = "fal-key";
    process.env.FAL_IMAGE_ENDPOINT = "fal-endpoint";
    process.env.FAL_PRIVATE_OUTPUT_VERIFIED = "false";
    process.env.FAL_MEDIA_RETENTION_VERIFIED = "false";

    expect(() => createStoryProvider()).toThrow("OPENAI_ZDR_APPROVED must be true");
    expect(() => createSafetyProvider()).toThrow("OPENAI_ZDR_APPROVED must be true");
    expect(() => createTextProvider()).toThrow("GROQ_ZDR_ENABLED must be true");
    expect(() => createImageProvider()).toThrow("FAL_PRIVATE_OUTPUT_VERIFIED must be true");
    process.env.FAL_PRIVATE_OUTPUT_VERIFIED = "true";
    expect(() => createImageProvider()).toThrow("FAL_MEDIA_RETENTION_VERIFIED must be true");
  });

  it("creates approved live adapters and rejects unavailable review and output adapters", () => {
    process.env.APP_ENV = "production";
    process.env.AI_MODE = "live";
    process.env.OPENAI_API_KEY = "fixture-key";
    process.env.OPENAI_ZDR_APPROVED = "true";
    process.env.GROQ_API_KEY = "fixture-key";
    process.env.GROQ_ZDR_ENABLED = "true";
    process.env.FAL_KEY = "fixture-key";
    process.env.FAL_IMAGE_ENDPOINT = "fixture-endpoint";
    process.env.FAL_PRIVATE_OUTPUT_VERIFIED = "true";
    process.env.FAL_MEDIA_RETENTION_VERIFIED = "true";

    expect(createStoryProvider()).toBeInstanceOf(SafeStoryProvider);
    expect(createSafetyProvider()).toBeInstanceOf(OpenAiSafetyProvider);
    expect(createTextProvider()).toBeInstanceOf(SubmittedWavProvider);
    expect(createImageProvider()).toBeInstanceOf(FalImageProvider);
    expect(createReviewProvider).toThrow("Live consent review is not configured");
    expect(createTrackOutputProvider).toThrow("Live recording output is not configured");
  });

  it("rejects URL-only live transcription without fetching anything", async () => {
    vi.stubEnv("AI_MODE", "live");
    vi.stubEnv("GROQ_API_KEY", "fixture-key");
    vi.stubEnv("GROQ_ZDR_ENABLED", "true");
    const provider = createTextProvider();
    const legacy = { audioUrl: "https://example.invalid/private.wav", sourceKey: "fixture" };
    await expect(
      provider.transcribe(
        legacy as unknown as { wav: Buffer; durationMs: number },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/^invalid_clip$/);
    expect(provider).not.toHaveProperty("read");
  });
});
