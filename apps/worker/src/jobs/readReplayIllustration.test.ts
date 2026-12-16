import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "../providers/storage/LocalIllustrationIdentity";
import { privateIllustrationKey } from "../providers/storage/PrivateIllustrationStore";
import { createSyntheticIllustrationProviders } from "../providers/SyntheticIllustration";
import { createReplayIllustrationReader } from "./readReplayIllustration";

let scratch: string;

beforeEach(async () => {
  vi.stubEnv("AI_MODE", "mock");
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  scratch = await mkdtemp(join(tmpdir(), "storytime-replay-illustration-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(scratch, { recursive: true, force: true });
});

async function fixture(environment: "development" | "test" = "test") {
  vi.stubEnv("APP_ENV", environment);
  vi.stubEnv("NODE_ENV", environment);
  const rootDirectory = join(scratch, "illustrations");
  const expectedId = await provisionLocalIllustrationStore(rootDirectory);
  const localIllustrationStore = { rootDirectory, expectedId };
  const chapterId = "synthetic-chapter";
  const turnId = "synthetic-turn";
  const key = privateIllustrationKey({ environment, chapterId, turnId, status: "submitted" });
  const { bytes, ...metadata } = await createSyntheticIllustrationProviders().image.generate({
    prompt: "A crescent moon above two hills",
    sessionId: chapterId,
    turnId,
  });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const storage = createLocalIllustrationStorage(localIllustrationStore);
  const stored = await storage.createImmutable(
    key,
    (async function* () {
      yield bytes;
    })(),
    { byteLength: bytes.length, sha256 },
  );
  return {
    localIllustrationStore,
    pin: { image: { ...stored, ...metadata }, localStoreId: expectedId },
    bytes,
  };
}

const invalidPin = "REPLAY_ILLUSTRATION_INVALID_PIN";
const unavailable = "REPLAY_ILLUSTRATION_UNAVAILABLE";
const denied = "REPLAY_ILLUSTRATION_AUTHORITY_DENIED";
const disabled = "REPLAY_ILLUSTRATION_DISABLED";

describe("createReplayIllustrationReader", () => {
  it.each(["development", "test"] as const)(
    "returns the pinned WebP bytes under current authority in %s",
    async (environment) => {
      const { localIllustrationStore, pin, bytes } = await fixture(environment);
      const authorize = vi.fn(async () => true);
      const read = createReplayIllustrationReader({ localIllustrationStore, authorize });
      const signal = new AbortController().signal;

      await expect(read(pin, signal)).resolves.toEqual(bytes);
      expect(authorize.mock.calls).toEqual([[signal], [signal]]);
    },
  );

  it("rejects malformed, unbound, and foreign pins before checking authority", async () => {
    const { localIllustrationStore, pin } = await fixture();
    const authorize = vi.fn(async () => true);
    const read = createReplayIllustrationReader({ localIllustrationStore, authorize });
    const signal = new AbortController().signal;
    const { image } = pin;

    for (const candidate of [
      { image },
      { ...pin, localStoreId: randomUUID() },
      { ...pin, localStoreId: "invalid" },
      { ...pin, url: "https://synthetic.invalid/image.webp" },
      { ...pin, image: { ...image, url: "https://synthetic.invalid/image.webp" } },
      { ...pin, image: { ...image, key: image.key + "\n" } },
      { ...pin, image: { ...image, version: "null" } },
      { ...pin, image: { ...image, sha256: "A".repeat(64) } },
      { ...pin, image: { ...image, byteLength: 0 } },
      { ...pin, image: { ...image, byteLength: 4 * 1024 * 1024 + 1 } },
      { ...pin, image: { ...image, width: 2049 } },
    ]) {
      await expect(read(candidate, signal)).rejects.toThrow(invalidPin);
    }
    expect(authorize).not.toHaveBeenCalled();
  });

  it("rejects a stale version, false digest or length, and incorrect dimensions", async () => {
    const { localIllustrationStore, pin } = await fixture();
    const authorize = vi.fn(async () => true);
    const read = createReplayIllustrationReader({ localIllustrationStore, authorize });
    const signal = new AbortController().signal;
    const { image } = pin;

    for (const candidate of [
      { ...image, version: randomUUID() },
      { ...image, sha256: "0".repeat(64) },
      { ...image, byteLength: image.byteLength - 1 },
      { ...image, width: image.width - 1 },
      { ...image, height: image.height - 1 },
    ]) {
      await expect(read({ ...pin, image: candidate }, signal)).rejects.toThrow(unavailable);
    }
    expect(authorize).toHaveBeenCalledTimes(5);
  });

  it("rejects a same-size body changed underneath its intact storage metadata", async () => {
    const { localIllustrationStore, pin, bytes } = await fixture();
    const { image } = pin;
    const directory = join(
      localIllustrationStore.rootDirectory,
      createHash("sha256").update(image.key).digest("hex"),
    );
    const entry = await readFile(join(directory, "current"), "utf8");
    const file = await open(join(directory, entry, "body"), "r+");
    try {
      // Replace a byte inside the WebP payload, preserving the metadata and body length.
      const byte = Buffer.from([bytes[40]! ^ 1]);
      await file.write(byte, 0, byte.length, image.sha256.length + 40);
    } finally {
      await file.close();
    }

    const authorize = vi.fn(async () => true);
    const read = createReplayIllustrationReader({ localIllustrationStore, authorize });
    await expect(read(pin, new AbortController().signal)).rejects.toThrow(unavailable);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it("rejects unmarked and wrong marked roots without provisioning or fallback", async () => {
    const { localIllustrationStore, pin } = await fixture();
    const unmarked = await mkdtemp(join(scratch, "unmarked-"));
    const wrong = join(scratch, "wrong");
    const wrongId = await provisionLocalIllustrationStore(wrong);
    expect(wrongId).not.toBe(localIllustrationStore.expectedId);
    const wrongEntries = await readdir(wrong);

    for (const rootDirectory of [unmarked, wrong]) {
      const read = createReplayIllustrationReader({
        localIllustrationStore: { ...localIllustrationStore, rootDirectory },
        authorize: async () => true,
      });
      await expect(read(pin, new AbortController().signal)).rejects.toThrow(unavailable);
    }
    expect(await readdir(unmarked)).toEqual([]);
    expect(await readdir(wrong)).toEqual(wrongEntries);
  });

  it("checks store identity again after the final authority call", async () => {
    const { localIllustrationStore, pin } = await fixture();
    const { rootDirectory } = localIllustrationStore;
    const replacement = join(scratch, "replacement");
    await provisionLocalIllustrationStore(replacement);
    const authorize = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        await rename(rootDirectory, join(scratch, "original"));
        await rename(replacement, rootDirectory);
        return true;
      });
    const read = createReplayIllustrationReader({ localIllustrationStore, authorize });

    await expect(read(pin, new AbortController().signal)).rejects.toThrow(unavailable);
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it("denies before storage and discards bytes when authority is revoked after the read", async () => {
    const { localIllustrationStore, pin } = await fixture();
    const signal = new AbortController().signal;
    const authorize = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const read = createReplayIllustrationReader({ localIllustrationStore, authorize });

    await expect(read(pin, signal)).rejects.toThrow(denied);
    expect(authorize).toHaveBeenCalledTimes(1);
    await expect(read(pin, signal)).rejects.toThrow(denied);
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it("redacts authority exceptions", async () => {
    const { localIllustrationStore, pin } = await fixture();
    const authorize = async () => {
      throw new Error("synthetic private error details");
    };
    const read = createReplayIllustrationReader({ localIllustrationStore, authorize });
    const result = read(pin, new AbortController().signal);
    await expect(result).rejects.toHaveProperty("message", denied);
    await expect(result).rejects.not.toHaveProperty("cause");
  });

  it("rejects a pre-aborted read without checking authority", async () => {
    const { localIllustrationStore, pin } = await fixture();
    const authorize = vi.fn(async () => true);
    const read = createReplayIllustrationReader({ localIllustrationStore, authorize });
    await expect(read(pin, AbortSignal.abort("synthetic private reason"))).rejects.toMatchObject({
      name: "AbortError",
      message: "REPLAY_ILLUSTRATION_ABORTED",
    });
    expect(authorize).not.toHaveBeenCalled();
  });

  it.each([1, 2])(
    "cancels during authority check %i even when the callback remains pending",
    async (check) => {
      const { localIllustrationStore, pin } = await fixture();
      const controller = new AbortController();
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      const pending = new Promise<boolean>(() => {
        // Authority intentionally remains pending until the reader observes cancellation.
      });
      const authorize = vi.fn(async () => true);
      if (check === 2) authorize.mockResolvedValueOnce(true);
      authorize.mockImplementationOnce(() => {
        markEntered();
        return pending;
      });
      const read = createReplayIllustrationReader({ localIllustrationStore, authorize });
      const result = read(pin, controller.signal);

      await entered;
      controller.abort("synthetic private reason");
      await expect(result).rejects.toMatchObject({
        name: "AbortError",
        message: "REPLAY_ILLUSTRATION_ABORTED",
      });
      expect(authorize).toHaveBeenCalledTimes(check);
    },
  );

  it.each([
    ["AI_MODE", undefined],
    ["AI_MODE", "live"],
    ["NODE_ENV", "development"],
    ["NODE_ENV", "production"],
    ["APP_ENV", undefined],
    ["APP_ENV", "production"],
  ] as const)("denies %s=%s before storage", async (key, value) => {
    const { localIllustrationStore, pin } = await fixture();
    const authorize = vi.fn(async () => true);
    const read = createReplayIllustrationReader({ localIllustrationStore, authorize });
    vi.stubEnv(key, value);

    await expect(read(pin, new AbortController().signal)).rejects.toThrow(disabled);
    expect(authorize).not.toHaveBeenCalled();
  });

  it("denies configuration drift at the final authority check", async () => {
    const { localIllustrationStore, pin } = await fixture();
    const authorize = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        vi.stubEnv("AI_MODE", "live");
        return true;
      });
    const read = createReplayIllustrationReader({ localIllustrationStore, authorize });
    await expect(read(pin, new AbortController().signal)).rejects.toThrow(disabled);
  });
});
