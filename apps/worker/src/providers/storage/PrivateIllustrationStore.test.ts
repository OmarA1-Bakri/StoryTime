import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { verifyPrivateImage, type VerifiedPrivateImage } from "../image/verifyPrivateImage";
import { ObjectReplayReader } from "./ObjectReplayReader";
import {
  PrivateIllustrationStore,
  privateIllustrationKey,
  type PrivateIllustrationScope,
} from "./PrivateIllustrationStore";
import { R2ReplayReadTransport } from "./R2ReplayReadTransport";
import { R2ReplayWriter, type PrivateR2ReplayWriteBucket } from "./R2ReplayWriter";

const scope: PrivateIllustrationScope = {
  status: "submitted",
  environment: "test",
  chapterId: "synthetic-chapter",
  turnId: "synthetic-turn",
};

let image: VerifiedPrivateImage;
let otherImage: VerifiedPrivateImage;

beforeAll(async () => {
  // Locally encoded solid-color WebPs exercised through the real verifier.
  const verify = (encoded: string) =>
    verifyPrivateImage({
      bytes: Buffer.from(encoded, "base64"),
      contentType: "image/webp",
      width: 16,
      height: 12,
    });
  [image, otherImage] = await Promise.all([
    verify("UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA"),
    verify(
      "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoQAAwAAgA0JaACdLoB+AADsAD+8Oj3/yC5YXXI1/8gP+QH/ID/+PIAAAA=",
    ),
  ]);
});

type R2Object = NonNullable<Awaited<ReturnType<PrivateR2ReplayWriteBucket["head"]>>>;

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const objects = new Map<string, { metadata: R2Object; bytes: Uint8Array }>();
  let commits = 0;
  const put = vi.fn<PrivateR2ReplayWriteBucket["put"]>(async (key, value, options) => {
    expect(options.onlyIf.get("if-none-match")).toBe("*");
    expect(options.sha256).toBe(createHash("sha256").update(value).digest("hex"));
    if (objects.has(key)) return null;

    const bytes = Uint8Array.from(value);
    const metadata = {
      key,
      size: bytes.length,
      version: `r2-generation-${++commits}`,
      httpEtag: `"${createHash("md5").update(bytes).digest("hex")}"`,
      checksums: { sha256: Uint8Array.from(Buffer.from(options.sha256, "hex")).buffer },
    };
    objects.set(key, { metadata, bytes });
    return metadata;
  });
  const head = vi.fn<PrivateR2ReplayWriteBucket["head"]>(
    async (key) => objects.get(key)?.metadata ?? null,
  );
  const get = vi.fn<PrivateR2ReplayWriteBucket["get"]>(async (key, { onlyIf, range }) => {
    const object = objects.get(key);
    if (!object) return null;
    const { metadata, bytes } = object;
    if (metadata.httpEtag !== `"${onlyIf.etagMatches}"`) return metadata;
    return {
      ...metadata,
      range,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(range.offset, range.offset + range.length));
          controller.close();
        },
      }),
    };
  });

  const bucket = { put, head, get };
  const newStore = () =>
    new PrivateIllustrationStore(
      new R2ReplayWriter(bucket),
      new ObjectReplayReader(new R2ReplayReadTransport(bucket)),
    );
  return { newStore, put, head, get, objects, commits: () => commits };
}

function input(candidate = image) {
  return {
    scope: { ...scope },
    image: candidate,
    independentReview: { sha256: candidate.sha256, flagged: false, categories: [] },
    authorize: vi.fn<Parameters<PrivateIllustrationStore["store"]>[0]["authorize"]>(
      async () => true,
    ),
    signal: new AbortController().signal,
  };
}

describe("PrivateIllustrationStore", () => {
  it("returns only the verified, pinned private receipt after fresh checks and readback", async () => {
    const { newStore, put, get, objects } = fixture();
    const request = input();
    request.authorize.mockImplementation(async () => {
      if (request.authorize.mock.calls.length === 1) {
        expect(put).not.toHaveBeenCalled();
      } else {
        expect(get).toHaveBeenCalledOnce();
      }
      return true;
    });
    const receipt = await newStore().store(request);
    expect(receipt).toEqual({
      key: privateIllustrationKey(scope),
      version: "r2-generation-1",
      byteLength: image.bytes.length,
      sha256: image.sha256,
      contentType: "image/webp",
      width: 16,
      height: 12,
    });
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(receipt.key).toMatch(/^private\/illustrations\/v1\/[a-f0-9]{64}\.webp$/);
    expect(Buffer.from(objects.get(receipt.key)!.bytes)).toEqual(image.bytes);
    expect(request.authorize.mock.calls).toEqual([
      [scope, request.signal],
      [scope, request.signal],
    ]);
  });

  it("separates chapters, turns and environments even when the reviewed image is identical", () => {
    const keys = [
      scope,
      { ...scope, chapterId: "another-chapter" },
      { ...scope, turnId: "another-turn" },
      { ...scope, environment: "development" as const },
    ].map(privateIllustrationKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each([
    { status: "open" },
    { environment: "production" },
    { chapterId: "" },
    { turnId: "../other" },
    { turnId: "synthetic-turn\n" },
    { turnId: "x".repeat(129) },
    { leaseToken: "unexpected" },
  ])(
    "rejects invalid or unsubmitted scopes before checking authority or storage (%j)",
    async (patch) => {
      const { newStore, put, head, get } = fixture();
      const request = input();
      const invalid = { ...scope, ...patch } as PrivateIllustrationScope;
      await expect(newStore().store({ ...request, scope: invalid })).rejects.toThrow(
        "PRIVATE_ILLUSTRATION_INVALID_SCOPE",
      );
      expect(request.authorize).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(head).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    },
  );

  it("refuses a synthetic scope in a production process", async () => {
    const { newStore, put } = fixture();
    vi.stubEnv("NODE_ENV", "production");
    try {
      await expect(newStore().store(input())).rejects.toThrow("PRIVATE_ILLUSTRATION_DISABLED");
      expect(put).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["missing", () => undefined],
    ["provider self-report", () => ({ has_nsfw_concepts: [false] })],
    ["blocked", () => ({ ...input().independentReview, flagged: true })],
    ["non-boolean", () => ({ ...input().independentReview, flagged: 0 })],
    ["nonempty categories", () => ({ ...input().independentReview, categories: ["blocked"] })],
    ["missing categories", () => ({ sha256: image.sha256, flagged: false })],
    ["another digest", () => input(otherImage).independentReview],
    ["extra field", () => ({ ...input().independentReview, url: "synthetic" })],
    [
      "hidden field",
      () => Object.defineProperty(input().independentReview, "hidden", { value: "synthetic" }),
    ],
    ["inherited fields", () => Object.create(input().independentReview) as unknown],
  ])("refuses %s review before checking authority or writing", async (_name, review) => {
    const { newStore, put, head, get } = fixture();
    const request = input();
    await expect(newStore().store({ ...request, independentReview: review() })).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_UNAPPROVED",
    );
    expect(request.authorize).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses mutation of verified bytes before entry even with a previously approved digest", async () => {
    const { newStore, put } = fixture();
    const candidate = { ...image, bytes: Buffer.from(image.bytes) };
    const request = input(candidate);
    candidate.bytes[25] ^= 1;
    await expect(newStore().store(request)).rejects.toThrow("PRIVATE_ILLUSTRATION_INVALID_IMAGE");
    expect(put).not.toHaveBeenCalled();
  });

  it("refuses altered dimensions even with an approved digest of the actual bytes", async () => {
    const { newStore, put } = fixture();
    await expect(newStore().store(input({ ...image, width: 15 }))).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_INVALID_IMAGE",
    );
    expect(put).not.toHaveBeenCalled();
  });

  it("writes the original snapshot if the caller changes its bytes, review, and scope while awaiting authority", async () => {
    const { newStore, objects } = fixture();
    const entered = barrier();
    const release = barrier();
    const candidate = { ...image, bytes: Buffer.from(image.bytes) };
    const request = input(candidate);
    request.authorize.mockImplementationOnce(async (current) => {
      expect(Object.isFrozen(current)).toBe(true);
      entered.resolve();
      await release.promise;
      return true;
    });
    const pending = newStore().store(request);
    await entered.promise;
    candidate.bytes.fill(0);
    candidate.width = 1;
    request.independentReview.sha256 = otherImage.sha256;
    request.scope.turnId = "another-turn";
    release.resolve();
    const receipt = await pending;
    expect(receipt).toMatchObject({
      key: privateIllustrationKey(scope),
      sha256: image.sha256,
      width: 16,
    });
    expect(Buffer.from(objects.get(receipt.key)!.bytes)).toEqual(image.bytes);
    expect(request.authorize.mock.lastCall).toEqual([scope, request.signal]);
  });

  it("converges for concurrent and later matching retries through independent writers", async () => {
    const { newStore, put, commits, get } = fixture();
    const entered = barrier();
    const release = barrier();
    const create = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return create(...args);
    });
    const first = newStore().store(input());
    await entered.promise;
    try {
      const winner = await newStore().store(input());
      release.resolve();
      await expect(first).resolves.toEqual(winner);
      await expect(newStore().store(input())).resolves.toEqual(winner);
      expect(commits()).toBe(1);
      expect(get).toHaveBeenCalledTimes(3);
    } finally {
      release.resolve();
      await first.catch(() => {});
    }
  });

  it("reconciles a committed PUT with a lost reply only on a fresh authorized retry", async () => {
    const { newStore, put, commits, get } = fixture();
    const create = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Error("synthetic lost reply");
    });
    await expect(newStore().store(input())).rejects.toThrow("PRIVATE_ILLUSTRATION_STORAGE_ERROR");
    expect(get).not.toHaveBeenCalled();
    await expect(newStore().store(input())).resolves.toMatchObject({
      key: privateIllustrationKey(scope),
      version: "r2-generation-1",
      sha256: image.sha256,
    });
    expect(commits()).toBe(1);
  });

  it("rejects different reviewed content for the same submitted turn and preserves the first version", async () => {
    const { newStore, commits, objects } = fixture();
    const first = await newStore().store(input());
    await expect(newStore().store(input(otherImage))).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_KEY_CONFLICT",
    );
    expect(commits()).toBe(1);
    expect(Buffer.from(objects.get(first.key)!.bytes)).toEqual(image.bytes);
  });

  it("requires fresh approval even when a prior attempt already stored the same bytes", async () => {
    const { newStore, put, get, commits } = fixture();
    await newStore().store(input());
    const request = input();
    const blocked = { ...request.independentReview, flagged: true };

    await expect(newStore().store({ ...request, independentReview: blocked })).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_UNAPPROVED",
    );
    expect(request.authorize).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledOnce();
    expect(commits()).toBe(1);
  });

  it("requires readback of the committed version and detects corrupt body bytes under matching metadata", async () => {
    const { newStore, head, get, objects } = fixture();
    const inspect = head.getMockImplementation()!;
    head.mockImplementationOnce(async (key) => {
      const stored = objects.get(key)!;
      stored.bytes[25] ^= 1;
      return inspect(key);
    });
    const request = input();
    await expect(newStore().store(request)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_READBACK_MISMATCH",
    );
    expect(get).toHaveBeenCalledOnce();
    expect(request.authorize).toHaveBeenCalledOnce();
  });

  it("rejects a same-digest replacement before the pinned readback", async () => {
    const { newStore, head, get, objects } = fixture();
    const inspect = head.getMockImplementation()!;
    head.mockImplementationOnce(inspect).mockImplementationOnce(async (key) => {
      const stored = objects.get(key)!;
      stored.metadata = { ...stored.metadata, version: "r2-unexpected-generation" };
      return inspect(key);
    });
    await expect(newStore().store(input())).rejects.toThrow("PRIVATE_ILLUSTRATION_STORAGE_ERROR");
    expect(get).not.toHaveBeenCalled();
  });

  it("denies a write if authority is lost before PUT", async () => {
    const { newStore, put, head } = fixture();
    const request = input();
    request.authorize.mockResolvedValue(false);
    await expect(newStore().store(request)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_AUTHORITY_DENIED",
    );
    expect(put).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
  });

  it("normalizes an authority failure without exposing callback details", async () => {
    const { newStore, put } = fixture();
    const request = input();
    request.authorize.mockRejectedValue(new Error("synthetic private context"));
    await expect(newStore().store(request)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_AUTHORITY_DENIED",
    );
    expect(put).not.toHaveBeenCalled();
  });

  it("returns no receipt after authority is revoked during PUT and preserves the exact reconciliation target", async () => {
    const { newStore, put, head, commits } = fixture();
    const entered = barrier();
    const release = barrier();
    const create = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return create(...args);
    });
    const request = input();
    let active = true;
    request.authorize.mockImplementation(async () => active);
    const pending = newStore().store(request);
    await entered.promise;
    active = false;
    release.resolve();
    await expect(pending).rejects.toThrow("PRIVATE_ILLUSTRATION_AUTHORITY_DENIED");
    await expect(newStore().store(request)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_AUTHORITY_DENIED",
    );
    expect(put).toHaveBeenCalledOnce();
    expect(commits()).toBe(1);
    await expect(head(privateIllustrationKey(scope))).resolves.toMatchObject({
      version: "r2-generation-1",
      checksums: { sha256: Uint8Array.from(Buffer.from(image.sha256, "hex")).buffer },
    });
  });

  it("cancels before authority and storage even with a valid review", async () => {
    const { newStore, put, head, get } = fixture();
    const request = input();
    await expect(
      newStore().store({ ...request, signal: AbortSignal.abort("synthetic reason") }),
    ).rejects.toMatchObject({ name: "AbortError", message: "PRIVATE_ILLUSTRATION_ABORTED" });
    expect(request.authorize).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("cancels while authority is unresolved and never writes after a late approval", async () => {
    const { newStore, put } = fixture();
    const entered = barrier();
    const release = barrier();
    const abort = new AbortController();
    const request = input();
    request.authorize.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return true;
    });
    const pending = newStore().store({ ...request, signal: abort.signal });
    await entered.promise;
    abort.abort();
    try {
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      release.resolve();
      await request.authorize.mock.results[0]?.value;
    }
    expect(put).not.toHaveBeenCalled();
  });

  it("cancels waiting for an in-flight PUT without returning a receipt for its late commit", async () => {
    const { newStore, put, get, commits } = fixture();
    const entered = barrier();
    const release = barrier();
    const committed = barrier();
    const create = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      const result = await create(...args);
      committed.resolve();
      return result;
    });
    const abort = new AbortController();
    const request = input();
    const pending = newStore().store({ ...request, signal: abort.signal });
    await entered.promise;
    abort.abort();
    try {
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      release.resolve();
      await committed.promise;
    }
    expect(get).not.toHaveBeenCalled();
    expect(request.authorize).toHaveBeenCalledOnce();
    expect(commits()).toBe(1);
  });

  it("cancels version-pinned readback and skips the final authority check", async () => {
    const { newStore, get } = fixture();
    const entered = barrier();
    const release = barrier();
    const returned = barrier();
    const read = get.getMockImplementation()!;
    get.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      const result = await read(...args);
      returned.resolve();
      return result;
    });
    const abort = new AbortController();
    const request = input();
    const pending = newStore().store({ ...request, signal: abort.signal });
    await entered.promise;
    abort.abort();
    try {
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      release.resolve();
      await returned.promise;
    }
    expect(request.authorize).toHaveBeenCalledOnce();
  });

  it("returns no receipt if cancelled while the final authority check is pending", async () => {
    const { newStore, get, commits } = fixture();
    const entered = barrier();
    const release = barrier();
    const abort = new AbortController();
    const request = input();
    request.authorize.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return true;
    });
    const pending = newStore().store({ ...request, signal: abort.signal });
    await entered.promise;
    abort.abort();
    try {
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      release.resolve();
      await request.authorize.mock.results[1]?.value;
    }
    expect(get).toHaveBeenCalledOnce();
    expect(commits()).toBe(1);
  });
});
