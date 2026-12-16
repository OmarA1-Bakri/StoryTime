import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preparePrivateChapterIllustration } from "../jobs/privateChapterIllustration";
import { verifyPrivateImage } from "./image/verifyPrivateImage";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "./storage/LocalIllustrationIdentity";
import {
  privateIllustrationKey,
  PrivateIllustrationStore,
} from "./storage/PrivateIllustrationStore";
import { createSyntheticIllustrationProviders } from "./SyntheticIllustration";

const imagePrompt = "A crescent moon above two hills";
const scope = {
  status: "submitted",
  environment: "test",
  chapterId: "synthetic-chapter",
  turnId: "synthetic-turn",
} as const;
const request = { prompt: imagePrompt, sessionId: scope.chapterId, turnId: scope.turnId };
const sha256 = "610348a37e3e63f62fb58088e2994ccdaa79dbefe7ae247490d904044f215990";

beforeEach(() => {
  vi.stubEnv("AI_MODE", "mock");
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("synthetic illustration providers", () => {
  it.each(["development", "test"])("decodes and reviews deterministic WebP in %s", async (env) => {
    vi.stubEnv("APP_ENV", env);
    vi.stubEnv("NODE_ENV", env);
    const { image, safety } = createSyntheticIllustrationProviders();
    const candidate = await image.generate(request);
    const repeat = await image.generate({ ...request, prompt: "Another fixture prompt" });
    expect(repeat).toEqual(candidate);
    expect(repeat.bytes).not.toBe(candidate.bytes);
    candidate.bytes.fill(0);
    const verified = await verifyPrivateImage(repeat);
    expect(verified).toMatchObject({ width: 64, height: 48, contentType: "image/webp", sha256 });
    expect(verified.bytes).toHaveLength(206);
    await expect(safety.moderateImage(verified)).resolves.toEqual({
      sha256,
      flagged: false,
      categories: [],
    });
  });

  it("denies substituted bytes and mismatched reviewed metadata", async () => {
    const { image, safety } = createSyntheticIllustrationProviders();
    const candidate = await image.generate(request);
    const claimed = { ...candidate, sha256 };
    const changedBytes = Buffer.from(candidate.bytes);
    changedBytes[30] = changedBytes[30]! ^ 1;
    for (const input of [
      { ...claimed, bytes: changedBytes },
      { ...claimed, bytes: candidate.bytes.subarray(0, -1) },
      { ...claimed, sha256: "0".repeat(64) },
      { ...claimed, width: 63 },
      { ...claimed, height: 47 },
      { ...claimed, contentType: "image/png" as "image/webp" },
    ]) {
      await expect(safety.moderateImage(input)).rejects.toThrow(
        "SYNTHETIC_ILLUSTRATION_UNAPPROVED",
      );
    }
  });

  it.each([
    ["AI_MODE", undefined],
    ["AI_MODE", "live"],
    ["AI_MODE", " mock"],
    ["NODE_ENV", undefined],
    ["NODE_ENV", "production"],
    ["NODE_ENV", "preview"],
    ["NODE_ENV", "development"],
    ["APP_ENV", undefined],
    ["APP_ENV", "production"],
    ["APP_ENV", "preview"],
    ["APP_ENV", ""],
  ] as const)("refuses %s=%s at construction and after drift", async (key, value) => {
    const { image, safety } = createSyntheticIllustrationProviders();
    const candidate = await image.generate(request);
    vi.stubEnv(key, value);
    expect(createSyntheticIllustrationProviders).toThrow("SYNTHETIC_ILLUSTRATION_DISABLED");
    await expect(image.generate(request)).rejects.toThrow("SYNTHETIC_ILLUSTRATION_DISABLED");
    await expect(safety.moderateImage({ ...candidate, sha256 })).rejects.toThrow(
      "SYNTHETIC_ILLUSTRATION_DISABLED",
    );
  });

  it("rejects effects after the configured environment changes as a pair", async () => {
    const { image, safety } = createSyntheticIllustrationProviders();
    const candidate = await image.generate(request);
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("NODE_ENV", "development");
    await expect(image.generate(request)).rejects.toThrow("SYNTHETIC_ILLUSTRATION_DISABLED");
    await expect(safety.moderateImage({ ...candidate, sha256 })).rejects.toThrow(
      "SYNTHETIC_ILLUSTRATION_DISABLED",
    );
  });

  it("rejects cancelled generation and review with a stable error", async () => {
    const { image, safety } = createSyntheticIllustrationProviders();
    const candidate = await image.generate(request);
    const signal = AbortSignal.abort("synthetic cancellation");
    await expect(image.generate(request, signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "SYNTHETIC_ILLUSTRATION_ABORTED",
    });
    await expect(safety.moderateImage({ ...candidate, sha256 }, signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "SYNTHETIC_ILLUSTRATION_ABORTED",
    });
  });
});

describe("private illustration orchestration with synthetic providers", () => {
  const input = { imagePrompt, scope };

  it("decodes, reviews, reserves, writes, reads back and confirms the approved fixture offline", async () => {
    const fetch = vi.fn(() => {
      throw new Error("Unexpected network request");
    });
    vi.stubGlobal("fetch", fetch);
    const rootDirectory = await mkdtemp(join(tmpdir(), "storytime-synthetic-illustration-"));
    try {
      const expectedId = await provisionLocalIllustrationStore(rootDirectory);
      const local = createLocalIllustrationStorage({ rootDirectory, expectedId });
      const providers = createSyntheticIllustrationProviders();
      const events: string[] = [];
      const storage = new PrivateIllustrationStore(
        {
          createImmutable(...args) {
            events.push("write");
            return local.createImmutable(...args);
          },
        },
        {
          readPinned(...args) {
            events.push("readback");
            return local.readPinned(...args);
          },
        },
      );
      const signal = new AbortController().signal;
      const prepared = await preparePrivateChapterIllustration(
        input,
        {
          ...providers,
          storage,
          authorize: () => true,
          async reserve() {
            events.push("reserve");
            return { accepted: true };
          },
          async confirm() {
            events.push("confirm");
            return { accepted: true };
          },
          onProviderStage: ({ stage, outcome }) => {
            events.push(`${stage}:${outcome}`);
          },
        },
        signal,
      );
      expect(events).toEqual(["image:succeeded", "image_safety:succeeded"]);
      const receipt = await prepared.persist(signal);
      expect(receipt).toMatchObject({
        key: privateIllustrationKey(scope),
        sha256,
        byteLength: 206,
      });
      expect(events).toEqual([
        "image:succeeded",
        "image_safety:succeeded",
        "reserve",
        "write",
        "readback",
        "confirm",
      ]);
      await expect(buffer(await local.readPinned(receipt))).resolves.toEqual(
        (await providers.image.generate(request)).bytes,
      );
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await rm(rootDirectory, { recursive: true, force: true });
    }
  });

  it.each(["invalid WebP", "unapproved WebP", "cancelled"] as const)(
    "blocks storage effects for %s",
    async (variant) => {
      const { safety } = createSyntheticIllustrationProviders();
      const review = vi.spyOn(safety, "moderateImage");
      const controller = new AbortController();
      const decodedFixture = "UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA";
      const candidate = {
        bytes: Buffer.from(decodedFixture, "base64"),
        contentType: "image/webp",
        width: 16,
        height: 12,
      } as const;
      const generate = vi.fn(async () =>
        variant === "invalid WebP" ? { ...candidate, bytes: Buffer.alloc(36) } : candidate,
      );
      const reserve = vi.fn();
      const store = vi.fn();
      const confirm = vi.fn();
      if (variant === "cancelled") controller.abort();

      await expect(
        preparePrivateChapterIllustration(
          input,
          {
            image: { generate },
            safety,
            storage: { store },
            authorize: () => true,
            reserve,
            confirm,
          },
          controller.signal,
        ),
      ).rejects.toThrow(
        {
          "invalid WebP": "PRIVATE_ILLUSTRATION_INVALID_IMAGE",
          "unapproved WebP": "PRIVATE_ILLUSTRATION_REVIEW_FAILED",
          cancelled: "PRIVATE_ILLUSTRATION_ABORTED",
        }[variant],
      );

      expect(generate).toHaveBeenCalledTimes(variant === "cancelled" ? 0 : 1);
      expect(review).toHaveBeenCalledTimes(variant === "unapproved WebP" ? 1 : 0);
      expect(reserve).not.toHaveBeenCalled();
      expect(store).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    },
  );
});
