import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FalImageProvider } from "../providers/image/ImageProvider";
import { OpenAiSafetyProvider } from "../providers/safety/SafetyProvider";
import { ObjectReplayReader } from "../providers/storage/ObjectReplayReader";
import {
  PrivateIllustrationStore,
  privateIllustrationKey,
  type PrivateIllustrationReceipt,
  type PrivateIllustrationScope,
} from "../providers/storage/PrivateIllustrationStore";
import { R2ReplayReadTransport } from "../providers/storage/R2ReplayReadTransport";
import {
  R2ReplayWriter,
  type PrivateR2ReplayWriteBucket,
} from "../providers/storage/R2ReplayWriter";
import {
  preparePrivateChapterIllustration,
  type PrivateIllustrationReservation,
} from "./privateChapterIllustration";

const scope: PrivateIllustrationScope = {
  status: "submitted",
  environment: "test",
  chapterId: "synthetic-chapter",
  turnId: "synthetic-turn",
};
const imagePrompt = "A paper boat under a sky of stars";
const encoded = "UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA";
const bytes = Buffer.from(encoded, "base64");
const digest = createHash("sha256").update(bytes).digest("hex");
const reservation = {
  key: privateIllustrationKey(scope),
  sha256: digest,
  byteLength: bytes.length,
  width: 16,
  height: 12,
  contentType: "image/webp",
} satisfies PrivateIllustrationReservation;

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function safetyReply(flagged: boolean) {
  return Response.json({ results: [{ flagged, categories: { violence: flagged } }] });
}

type StoredObject = NonNullable<Awaited<ReturnType<PrivateR2ReplayWriteBucket["head"]>>>;

function fixture() {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("FAL_PRIVATE_OUTPUT_VERIFIED", "true");
  vi.stubEnv("FAL_MEDIA_RETENTION_VERIFIED", "true");
  const events: string[] = [];
  let authorized = true;
  let jobImage: (PrivateIllustrationReservation & { version: string | null }) | undefined;
  let object: { metadata: StoredObject; bytes: Uint8Array } | undefined;
  const imageTransport = vi.fn<typeof fetch>(async (_url, request) => {
    events.push("generate");
    expect(new Headers(request?.headers).get("X-Fal-Store-IO")).toBe("0");
    expect(JSON.parse(String(request?.body))).toEqual({
      prompt: `${imagePrompt}. Child-safe storybook illustration; no text or logos.`,
      num_images: 1,
      enable_safety_checker: true,
      output_format: "webp",
      sync_mode: true,
    });
    return Response.json({
      images: [{ url: `data:image/webp;base64,${encoded}`, content_type: "image/webp" }],
      has_nsfw_concepts: [false],
    });
  });
  const reviewTransport = vi.fn<typeof fetch>(async (_url, request) => {
    events.push("review");
    expect(JSON.parse(String(request?.body))).toEqual({
      model: "omni-moderation-latest",
      input: [{ type: "image_url", image_url: { url: `data:image/webp;base64,${encoded}` } }],
    });
    return safetyReply(false);
  });
  const put = vi.fn<PrivateR2ReplayWriteBucket["put"]>(async (key, value, options) => {
    events.push("put");
    expect(jobImage).toEqual({ ...reservation, version: null });
    expect(options.onlyIf.get("if-none-match")).toBe("*");
    expect(options.sha256).toBe(digest);
    expect(Buffer.from(value)).toEqual(bytes);
    if (object) return null;
    const metadata = {
      key,
      size: value.byteLength,
      version: "synthetic-version",
      httpEtag: '"synthetic-etag"',
      checksums: { sha256: Uint8Array.from(Buffer.from(digest, "hex")).buffer },
    };
    object = { metadata, bytes: Uint8Array.from(value) };
    return metadata;
  });
  const get = vi.fn<PrivateR2ReplayWriteBucket["get"]>(async (key, { onlyIf, range }) => {
    events.push("readback");
    if (!object || object.metadata.key !== key) return null;
    expect(onlyIf.etagMatches).toBe("synthetic-etag");
    const chunk = object.bytes.slice(range.offset, range.offset + range.length);
    return {
      ...object.metadata,
      range,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
          controller.close();
        },
      }),
    };
  });
  const bucket = { put, get, head: async () => object?.metadata ?? null };
  const authorize = vi.fn(async (submitted: PrivateIllustrationScope, _signal: AbortSignal) => {
    expect(submitted).toEqual(scope);
    events.push("authorize");
    return authorized;
  });
  const reserve = vi.fn(async (image: PrivateIllustrationReservation) => {
    events.push("reserve");
    expect(image).toEqual(reservation);
    jobImage ??= { ...image, version: null };
    return { accepted: true };
  });
  const confirm = vi.fn(async (receipt: PrivateIllustrationReceipt) => {
    events.push("confirm");
    expect(jobImage).toEqual({ ...reservation, version: jobImage?.version });
    expect(receipt).toEqual({ ...reservation, version: "synthetic-version" });
    expect(get).toHaveBeenCalled();
    jobImage = receipt;
    return { accepted: true };
  });
  const deps = {
    image: new FalImageProvider("synthetic", "https://fal.run/synthetic/image", imageTransport),
    safety: new OpenAiSafetyProvider("synthetic", undefined, reviewTransport, {
      zdrApproved: true,
      imageReviewApproved: true,
      transport: reviewTransport,
    }),
    storage: new PrivateIllustrationStore(
      new R2ReplayWriter(bucket),
      new ObjectReplayReader(new R2ReplayReadTransport(bucket)),
    ),
    authorize,
    reserve,
    confirm,
    onProviderStage: vi.fn(),
  };
  const controller = new AbortController();
  return {
    deps,
    controller,
    events,
    imageTransport,
    reviewTransport,
    put,
    get,
    revoke: () => {
      authorized = false;
    },
    jobImage: () => jobImage,
    object: () => object,
    prepare: () =>
      preparePrivateChapterIllustration({ scope, imagePrompt }, deps, controller.signal),
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("private chapter illustration", () => {
  it("reviews decoded bytes, reserves metadata, and confirms the pinned immutable readback", async () => {
    const test = fixture();
    const prepared = await test.prepare();
    expect(test.jobImage()).toBeUndefined();
    expect(test.object()).toBeUndefined();
    const receipt = await prepared.persist(test.controller.signal);
    expect(receipt).toEqual({ ...reservation, version: "synthetic-version" });
    expect(test.jobImage()).toEqual(receipt);
    expect(test.events).toEqual([
      "authorize",
      "generate",
      "authorize",
      "review",
      "authorize",
      "reserve",
      "authorize",
      "put",
      "readback",
      "authorize",
      "authorize",
      "confirm",
    ]);
    expect(test.deps.onProviderStage.mock.calls).toEqual([
      [{ stage: "image", outcome: "succeeded" }],
      [{ stage: "image_safety", outcome: "succeeded" }],
    ]);
  });

  it("waits for reservation acknowledgement even after the reservation commits", async () => {
    const test = fixture();
    const reserved = barrier();
    const reply = barrier();
    const original = test.deps.reserve.getMockImplementation()!;
    test.deps.reserve.mockImplementationOnce(async (image) => {
      await original(image);
      reserved.resolve();
      await reply.promise;
      return { accepted: true };
    });
    const prepared = await test.prepare();
    const pending = prepared.persist(test.controller.signal);
    await reserved.promise;
    expect(test.jobImage()).toEqual({ ...reservation, version: null });
    expect(test.put).not.toHaveBeenCalled();
    reply.resolve();
    await expect(pending).resolves.toMatchObject({ version: "synthetic-version" });
  });

  it("retries lost reserve, immutable PUT, and confirmation replies using the same reviewed image", async () => {
    const test = fixture();
    const originalReserve = test.deps.reserve.getMockImplementation()!;
    const originalPut = test.put.getMockImplementation()!;
    const originalConfirm = test.deps.confirm.getMockImplementation()!;
    test.deps.reserve.mockImplementationOnce(async (image) => {
      await originalReserve(image);
      throw new Error("reply dropped");
    });
    test.put.mockImplementationOnce(async (...args) => {
      await originalPut(...args);
      throw new Error("reply dropped");
    });
    test.deps.confirm.mockImplementationOnce(async (receipt) => {
      await originalConfirm(receipt);
      throw new Error("reply dropped");
    });
    const prepared = await test.prepare();
    const persist = () => prepared.persist(test.controller.signal);
    await expect(persist()).rejects.toThrow("PRIVATE_ILLUSTRATION_RESERVE_FAILED");
    expect(test.jobImage()).toEqual({ ...reservation, version: null });
    expect(test.object()).toBeUndefined();
    await expect(persist()).rejects.toThrow("PRIVATE_ILLUSTRATION_STORE_FAILED");
    expect(test.jobImage()).toEqual({ ...reservation, version: null });
    expect(test.object()?.metadata.version).toBe("synthetic-version");
    await expect(persist()).rejects.toThrow("PRIVATE_ILLUSTRATION_CONFIRM_FAILED");
    expect(test.jobImage()).toEqual({ ...reservation, version: "synthetic-version" });
    await expect(persist()).resolves.toEqual(test.jobImage());
    expect(test.imageTransport).toHaveBeenCalledOnce();
    expect(test.reviewTransport).toHaveBeenCalledOnce();
    expect(test.put).toHaveBeenCalledTimes(2);
    expect(test.deps.reserve.mock.calls.map(([image]) => image)).toEqual([
      reservation,
      reservation,
      reservation,
    ]);
    const [first, second] = test.deps.confirm.mock.calls;
    expect(first).toEqual(second);
  });

  it("refuses flagged output before reservation or storage", async () => {
    const test = fixture();
    test.reviewTransport.mockResolvedValueOnce(safetyReply(true));
    await expect(test.prepare()).rejects.toThrow("PRIVATE_ILLUSTRATION_UNAPPROVED");
    expect(test.deps.onProviderStage).toHaveBeenLastCalledWith({
      stage: "image_safety",
      outcome: "rejected",
    });
    expect(test.deps.reserve).not.toHaveBeenCalled();
    expect(test.put).not.toHaveBeenCalled();
  });

  it("rejects corrupt WebP pixels before moderation even when Fal accepts the framing", async () => {
    const test = fixture();
    const corrupt = Buffer.from(bytes);
    corrupt.fill(0xff, 25, corrupt.length - 1);
    test.imageTransport.mockResolvedValueOnce(
      Response.json({
        images: [
          {
            url: `data:image/webp;base64,${corrupt.toString("base64")}`,
            content_type: "image/webp",
          },
        ],
        has_nsfw_concepts: [false],
      }),
    );
    await expect(test.prepare()).rejects.toThrow("PRIVATE_ILLUSTRATION_INVALID_IMAGE");
    expect(test.deps.onProviderStage).toHaveBeenCalledWith({
      stage: "image",
      outcome: "succeeded",
    });
    expect(test.reviewTransport).not.toHaveBeenCalled();
    expect(test.deps.reserve).not.toHaveBeenCalled();
  });

  it("refuses clean output whose digest does not match the decoded image", async () => {
    const test = fixture();
    vi.spyOn(test.deps.safety, "moderateImage").mockResolvedValueOnce({
      sha256: "a".repeat(64),
      flagged: false,
      categories: [],
    });
    await expect(test.prepare()).rejects.toThrow("PRIVATE_ILLUSTRATION_UNAPPROVED");
    expect(test.deps.reserve).not.toHaveBeenCalled();
  });

  it("requires fresh authorization before generation and moderation", async () => {
    const denied = fixture();
    denied.revoke();
    await expect(denied.prepare()).rejects.toThrow("PRIVATE_ILLUSTRATION_AUTHORITY_DENIED");
    expect(denied.imageTransport).not.toHaveBeenCalled();
    const revoked = fixture();
    revoked.deps.onProviderStage.mockImplementationOnce(revoked.revoke);
    await expect(revoked.prepare()).rejects.toThrow("PRIVATE_ILLUSTRATION_AUTHORITY_DENIED");
    expect(revoked.reviewTransport).not.toHaveBeenCalled();
  });

  it("refuses an explicit reservation denial and revocation after reservation", async () => {
    const test = fixture();
    test.deps.reserve.mockResolvedValueOnce({ accepted: false });
    const prepared = await test.prepare();
    await expect(prepared.persist(test.controller.signal)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_RESERVE_FAILED",
    );
    const original = test.deps.reserve.getMockImplementation()!;
    test.deps.reserve.mockImplementationOnce(async (image) => {
      await original(image);
      test.revoke();
      return { accepted: true };
    });
    await expect(prepared.persist(test.controller.signal)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_AUTHORITY_DENIED",
    );
    expect(test.jobImage()).toEqual({ ...reservation, version: null });
    expect(test.put).not.toHaveBeenCalled();
    expect(test.deps.confirm).not.toHaveBeenCalled();
  });

  it("preserves the reservation if authority is revoked during pinned readback", async () => {
    const test = fixture();
    const originalGet = test.get.getMockImplementation()!;
    test.get.mockImplementationOnce(async (...args) => {
      test.revoke();
      return originalGet(...args);
    });
    const prepared = await test.prepare();
    await expect(prepared.persist(test.controller.signal)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_AUTHORITY_DENIED",
    );
    expect(test.jobImage()).toEqual({ ...reservation, version: null });
    expect(test.object()?.metadata.version).toBe("synthetic-version");
    expect(test.deps.confirm).not.toHaveBeenCalled();
  });

  it("requires explicit confirmation acceptance after pinned readback", async () => {
    const test = fixture();
    test.deps.confirm.mockResolvedValueOnce({ accepted: false });
    const prepared = await test.prepare();
    await expect(prepared.persist(test.controller.signal)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_CONFIRM_FAILED",
    );
    expect(test.get).toHaveBeenCalledOnce();
    expect(test.jobImage()).toEqual({ ...reservation, version: null });
    await expect(prepared.persist(test.controller.signal)).resolves.toEqual({
      ...reservation,
      version: "synthetic-version",
    });
    expect(test.get).toHaveBeenCalledOnce();
    expect(test.put).toHaveBeenCalledOnce();
  });

  it("preserves the reservation and refuses confirmation if pinned readback differs", async () => {
    const test = fixture();
    const originalGet = test.get.getMockImplementation()!;
    test.get.mockImplementationOnce(async (...args) => {
      const stored = test.object()!;
      stored.bytes[0] = 0;
      return originalGet(...args);
    });
    const prepared = await test.prepare();
    await expect(prepared.persist(test.controller.signal)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_STORE_FAILED",
    );
    expect(test.jobImage()).toEqual({ ...reservation, version: null });
    expect(test.deps.confirm).not.toHaveBeenCalled();
  });

  it("cancels a pending reservation acknowledgement without starting an upload", async () => {
    const test = fixture();
    const reserved = barrier();
    const reply = barrier();
    const original = test.deps.reserve.getMockImplementation()!;
    test.deps.reserve.mockImplementationOnce(async (image) => {
      await original(image);
      reserved.resolve();
      await reply.promise;
      return { accepted: true };
    });
    const prepared = await test.prepare();
    const pending = prepared.persist(test.controller.signal);
    await reserved.promise;
    test.controller.abort();
    await expect(pending).rejects.toThrow("PRIVATE_ILLUSTRATION_ABORTED");
    reply.resolve();
    expect(test.jobImage()).toEqual({ ...reservation, version: null });
    expect(test.put).not.toHaveBeenCalled();
  });

  it("cancels waiting for an in-flight moderation request and never reserves", async () => {
    const test = fixture();
    const dispatch = barrier();
    const reply = barrier();
    test.reviewTransport.mockImplementationOnce(async () => {
      dispatch.resolve();
      await reply.promise;
      return safetyReply(false);
    });
    const pending = test.prepare();
    await dispatch.promise;
    test.controller.abort("synthetic sensitive abort reason");
    await expect(pending).rejects.toThrow("PRIVATE_ILLUSTRATION_ABORTED");
    reply.resolve();
    expect(test.deps.reserve).not.toHaveBeenCalled();
    expect(test.deps.onProviderStage).toHaveBeenLastCalledWith({
      stage: "image_safety",
      outcome: "cancelled",
    });
  });

  it("leaves a reservation for a late immutable commit after cancellation", async () => {
    const test = fixture();
    const dispatched = barrier();
    const release = barrier();
    const committed = barrier();
    const originalPut = test.put.getMockImplementation()!;
    test.put.mockImplementationOnce(async (...args) => {
      dispatched.resolve();
      await release.promise;
      const result = await originalPut(...args);
      committed.resolve();
      return result;
    });
    const prepared = await test.prepare();
    const pending = prepared.persist(test.controller.signal);
    await dispatched.promise;
    test.controller.abort();
    await expect(pending).rejects.toThrow("PRIVATE_ILLUSTRATION_ABORTED");
    expect(test.jobImage()).toEqual({ ...reservation, version: null });
    release.resolve();
    await committed.promise;
    expect(test.object()?.metadata.version).toBe("synthetic-version");
    expect(test.deps.confirm).not.toHaveBeenCalled();
    await expect(prepared.persist(new AbortController().signal)).resolves.toMatchObject({
      version: "synthetic-version",
    });
    expect(test.imageTransport).toHaveBeenCalledOnce();
    expect(test.reviewTransport).toHaveBeenCalledOnce();
  });

  it("rejects production and unsubmitted input before any dependency", async () => {
    const test = fixture();
    await expect(
      preparePrivateChapterIllustration(
        { scope: { ...scope, status: "open" } as unknown as PrivateIllustrationScope, imagePrompt },
        test.deps,
        test.controller.signal,
      ),
    ).rejects.toThrow("PRIVATE_ILLUSTRATION_INVALID_SCOPE");
    vi.stubEnv("NODE_ENV", "production");
    await expect(test.prepare()).rejects.toThrow("PRIVATE_ILLUSTRATION_DISABLED");
    expect(test.events).toEqual([]);
  });
});
