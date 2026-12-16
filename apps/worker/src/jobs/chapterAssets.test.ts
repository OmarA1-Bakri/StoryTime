import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  materializeChapterAssets,
  type ChapterObjectDraft,
  type ReviewedChapterScene,
} from "./chapterAssets";
import type { ClosedChapterManifestSource } from "./chapterManifest";

const scope = {
  environment: "test",
  familyId: "family",
  callId: "call",
  chapterId: "chapter",
  recordingId: "recording",
} as const;

const scene = {
  sceneVersion: 1,
  art: "garden",
  caption: "The birds sing a gentle tune, and a golden ray peeks out.",
  speaker: "narrator",
  interval: { startMs: 500, endMs: 1500 },
} satisfies ReviewedChapterScene;

const source: ClosedChapterManifestSource = {
  scope,
  chapter: { status: "STOPPED", retention: "retained", version: 2 },
  recording: { phase: "stopped", version: 2, startedAt: 10_000, stoppedAt: 12_000 },
  attempt: { id: "attempt", manifestVersion: 1 },
  ledger: {
    setupId: "setup",
    authorityRevision: 3,
    closedSequence: 1,
    events: [
      {
        callId: scope.callId,
        chapterId: scope.chapterId,
        setupId: "setup",
        schemaVersion: 1,
        sequence: 1,
        kind: "scene_published",
        role: "remote",
        callVersion: 2,
        chapterVersion: 1,
        batonVersion: 2,
        authorityRevision: 3,
        occurredAt: 10_500,
        recordingOffsetMs: 500,
        sceneVersion: 1,
      },
    ],
  },
  expectedSegments: [],
  verifiedSegments: [],
  assets: [],
};

const receipt = async (draft: ChapterObjectDraft, _bytes: Uint8Array) => ({
  ...draft,
  objectVersion: "version-1",
});
const register = async () => {};

type Illustration = NonNullable<ReviewedChapterScene["illustration"]>;
const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA", "base64");
const pin: Illustration = {
  image: {
    key: `private/illustrations/v1/${"a".repeat(64)}.webp`,
    version: "approved-version",
    sha256: createHash("sha256").update(webp).digest("hex"),
    byteLength: webp.length,
    width: 16,
    height: 12,
    contentType: "image/webp",
  },
  localStoreId: "00000000-0000-4000-8000-000000000001",
};

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("reviewed chapter assets", () => {
  it("pins deterministic illustrations and exact recording-relative WebVTT", async () => {
    const store = vi.fn(receipt);
    const signal = new AbortController().signal;
    const run = (art: ReviewedChapterScene["art"]) =>
      materializeChapterAssets(source, [{ ...scene, art }], register, store, signal);
    const first = await run("garden");
    expect(await run("garden")).toEqual(first);
    const ocean = await run("ocean");
    const stars = await run("stars");
    expect(new Set([first[0].sha256, ocean[0].sha256, stars[0].sha256]).size).toBe(3);
    const png = Buffer.from(store.mock.calls[0][1]);
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)))).toHaveLength(180 * 961);
    expect(Buffer.from(store.mock.calls[1][1]).toString()).toBe(
      `WEBVTT\n\n00:00:00.500 --> 00:00:01.500\n${scene.caption}\n`,
    );
    expect(first.map(({ objectVersion }) => objectVersion)).toEqual(["version-1", "version-1"]);
    expect(first[1]).toMatchObject({
      sceneVersion: 1,
      kind: "captions",
      objectKey: "composition-assets/test/attempt/1.vtt",
    });
  });

  it.each([
    { ...scene, caption: "Hello\n\n00:00:00.000 --> 00:00:10.000" },
    { ...scene, caption: "<script>" },
    { ...scene, turnId: "another-turn" },
    { ...scene, interval: { startMs: 499, endMs: 1500 } },
    { ...scene, interval: { startMs: 500, endMs: 2001 } },
  ])("rejects a mismatch before writing", async (untrusted) => {
    const store = vi.fn(receipt);
    await expect(
      materializeChapterAssets(source, [untrusted], register, store, new AbortController().signal),
    ).rejects.toThrow("invalid_reviewed_assets");
    expect(store).not.toHaveBeenCalled();
  });

  it("rejects incorrect private metadata and stops when the lease aborts", async () => {
    const signal = new AbortController();
    const badReceipt = vi.fn(async (draft: ChapterObjectDraft) => ({
      ...draft,
      objectVersion: "null",
    }));
    await expect(
      materializeChapterAssets(source, [scene], register, badReceipt, signal.signal),
    ).rejects.toThrow("invalid_asset_receipt");
    expect(badReceipt).toHaveBeenCalledTimes(1);
    signal.abort();
    const store = vi.fn(receipt);
    await expect(
      materializeChapterAssets(source, [scene], register, store, signal.signal),
    ).rejects.toThrow();
    expect(store).not.toHaveBeenCalled();
  });

  it("registers all drafts before reading and copies linked WebP bytes in ledger order", async () => {
    const signal = new AbortController().signal;
    const store = vi.fn(receipt);
    const secondPin: Illustration = {
      image: { ...pin.image, key: `private/illustrations/v1/${"b".repeat(64)}.webp` },
    };
    const registerStarted = barrier();
    const registered = barrier();
    const firstReadStarted = barrier();
    const firstReadFinished = barrier();
    const registerDrafts = vi.fn(async (_drafts: ChapterObjectDraft[], _signal: AbortSignal) => {
      registerStarted.resolve();
      await registered.promise;
    });
    const read = vi.fn(async (illustration: Illustration, _signal: AbortSignal) => {
      if (illustration.image.key === pin.image.key) {
        firstReadStarted.resolve();
        await firstReadFinished.promise;
      } else {
        expect(store.mock.calls.map(([draft]) => draft.objectKey)).toEqual([
          "composition-assets/test/attempt/1.webp",
          "composition-assets/test/attempt/1.vtt",
        ]);
      }
      return new Uint8Array(webp);
    });
    const run = materializeChapterAssets(
      {
        ...source,
        ledger: {
          ...source.ledger,
          closedSequence: 3,
          events: [
            source.ledger.events[0],
            {
              ...source.ledger.events[0],
              sequence: 2,
              sceneVersion: 2,
              occurredAt: 11_500,
              recordingOffsetMs: 1500,
            },
            {
              ...source.ledger.events[0],
              sequence: 3,
              sceneVersion: 3,
              occurredAt: 11_750,
              recordingOffsetMs: 1750,
              kind: "scene_fallback",
            },
          ],
        },
      },
      [
        { ...scene, illustration: pin },
        {
          ...scene,
          sceneVersion: 2,
          interval: { startMs: 1500, endMs: 1750 },
          illustration: secondPin,
        },
        { ...scene, art: "stars", sceneVersion: 3, interval: { startMs: 1750, endMs: 2000 } },
      ],
      registerDrafts,
      store,
      signal,
      read,
    );
    await registerStarted.promise;
    const keys = ["1.webp", "1.vtt", "2.webp", "2.vtt", "3.png", "3.vtt"].map(
      (key) => `composition-assets/test/attempt/${key}`,
    );
    const [drafts, registrationSignal] = registerDrafts.mock.calls[0];
    expect(registrationSignal).toBe(signal);
    expect(drafts.map(({ objectKey }) => objectKey)).toEqual(keys);
    expect(drafts[0]).toEqual({
      objectKey: keys[0],
      sha256: pin.image.sha256,
      sizeBytes: pin.image.byteLength,
    });
    expect(read).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    registered.resolve();

    await firstReadStarted.promise;
    expect(read.mock.calls).toEqual([[pin, signal]]);
    expect(store).not.toHaveBeenCalled();
    firstReadFinished.resolve();

    const assets = await run;
    expect(read.mock.calls).toEqual([
      [pin, signal],
      [secondPin, signal],
    ]);
    expect(store.mock.calls.map(([draft]) => draft)).toEqual(drafts);
    expect(Buffer.from(store.mock.calls[0][1])).toEqual(webp);
    expect(Buffer.from(store.mock.calls[2][1])).toEqual(webp);
    expect(Buffer.from(store.mock.calls[1][1]).toString()).toBe(
      `WEBVTT\n\n00:00:00.500 --> 00:00:01.500\n${scene.caption}\n`,
    );
    const legacyStore = vi.fn(receipt);
    await materializeChapterAssets(
      source,
      [{ ...scene, art: "stars" }],
      register,
      legacyStore,
      signal,
    );
    expect(store.mock.calls[4][1]).toEqual(legacyStore.mock.calls[0][1]);
    expect(assets[0]).toEqual({
      ...drafts[0],
      kind: "scene",
      sceneVersion: 1,
      objectVersion: "version-1",
    });
    expect(assets.map(({ objectKey }) => objectKey)).toEqual(keys);
  });

  it.each([
    ["missing reader", pin, "scene_published", false],
    ["fallback link", pin, "scene_fallback", true],
    ["null pin", null, "scene_published", true],
    ["unrecognized pin field", { ...pin, extra: true }, "scene_published", true],
    [
      "unrecognized image field",
      { ...pin, image: { ...pin.image, extra: true } },
      "scene_published",
      true,
    ],
    [
      "invalid image version",
      { ...pin, image: { ...pin.image, version: "null" } },
      "scene_published",
      true,
    ],
    ["invalid store identity", { ...pin, localStoreId: "other-store" }, "scene_published", true],
  ] as const)(
    "rejects %s before registering or reading",
    async (_, illustration, kind, withReader) => {
      const registerDrafts = vi.fn(register);
      const store = vi.fn(receipt);
      const read = vi.fn(async () => webp);
      await expect(
        materializeChapterAssets(
          {
            ...source,
            ledger: { ...source.ledger, events: [{ ...source.ledger.events[0], kind }] },
          },
          [{ ...scene, art: "stars", illustration: illustration as Illustration }],
          registerDrafts,
          store,
          new AbortController().signal,
          withReader ? read : undefined,
        ),
      ).rejects.toThrow("invalid_reviewed_assets");
      expect(registerDrafts).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(store).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["length", webp.subarray(1)],
    ["digest", Buffer.alloc(webp.length)],
  ] as const)("rejects a linked image with mismatched %s", async (_, bytes) => {
    const registerDrafts = vi.fn(register);
    const store = vi.fn(receipt);
    await expect(
      materializeChapterAssets(
        source,
        [{ ...scene, illustration: pin }],
        registerDrafts,
        store,
        new AbortController().signal,
        async () => bytes,
      ),
    ).rejects.toThrow("invalid_reviewed_assets");
    expect(registerDrafts).toHaveBeenCalledOnce();
    expect(store).not.toHaveBeenCalled();
  });

  it("rejects a failed pinned read without writing substitute bytes", async () => {
    const store = vi.fn(receipt);
    const readFailure = new Error("pinned_read_failed");
    await expect(
      materializeChapterAssets(
        source,
        [{ ...scene, illustration: pin }],
        register,
        store,
        new AbortController().signal,
        async () => {
          throw readFailure;
        },
      ),
    ).rejects.toBe(readFailure);
    expect(store).not.toHaveBeenCalled();
  });

  it("discards a linked image when cancellation arrives during the pinned read", async () => {
    const controller = new AbortController();
    const readStarted = barrier();
    const readFinished = barrier();
    const store = vi.fn(receipt);
    const run = materializeChapterAssets(
      source,
      [{ ...scene, illustration: pin }],
      register,
      store,
      controller.signal,
      async () => {
        readStarted.resolve();
        await readFinished.promise;
        return webp;
      },
    );
    await readStarted.promise;
    const reason = new Error("lease ended");
    controller.abort(reason);
    readFinished.resolve();
    await expect(run).rejects.toBe(reason);
    expect(store).not.toHaveBeenCalled();
  });
});
