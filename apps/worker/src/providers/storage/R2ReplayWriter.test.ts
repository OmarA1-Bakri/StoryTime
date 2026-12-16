import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import { ObjectReplayReader } from "./ObjectReplayReader";
import { R2ReplayReadTransport } from "./R2ReplayReadTransport";
import { R2ReplayWriter, type PrivateR2ReplayWriteBucket } from "./R2ReplayWriter";

const key = "private/chapter/replay";
const bytes = Buffer.from("synthetic replay");
const otherBytes = Buffer.from("different bytes!");

function content(body = bytes) {
  return { byteLength: body.length, sha256: createHash("sha256").update(body).digest("hex") };
}

async function* source(body = bytes) {
  yield body.subarray(0, 3);
  yield body.subarray(3);
}

type StoredObject = NonNullable<Awaited<ReturnType<PrivateR2ReplayWriteBucket["head"]>>>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  let current: { object: StoredObject; body: Uint8Array } | undefined;
  let commits = 0;
  const put = vi.fn<PrivateR2ReplayWriteBucket["put"]>(async (key, value, options) => {
    expect(options.onlyIf.get("if-none-match")).toBe("*");
    expect(options.sha256).toBe(content(Buffer.from(value)).sha256);
    if (current) return null;
    const body = Uint8Array.from(value);
    const object = {
      key,
      size: body.length,
      version: `r2-generation-${++commits}`,
      httpEtag: `"${createHash("md5").update(body).digest("hex")}"`,
      checksums: { sha256: Uint8Array.from(Buffer.from(options.sha256, "hex")).buffer },
    };
    current = { object, body };
    return object;
  });
  const head = vi.fn<PrivateR2ReplayWriteBucket["head"]>(async (key) =>
    current?.object.key === key ? current.object : null,
  );
  const get = vi.fn<PrivateR2ReplayWriteBucket["get"]>(async (key, { onlyIf, range }) => {
    if (current?.object.key !== key) return null;
    const { object, body } = current;
    if (object.httpEtag !== `"${onlyIf.etagMatches}"`) return object;
    return {
      ...object,
      range,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body.slice(range.offset, range.offset + range.length));
          controller.close();
        },
      }),
    };
  });
  const bucket = { put, head, get };
  return {
    bucket,
    put,
    head,
    writer: new R2ReplayWriter(bucket),
    reader: new ObjectReplayReader(new R2ReplayReadTransport(bucket)),
    commits: () => commits,
    replace(update: Partial<StoredObject>) {
      if (current) current.object = { ...current.object, ...update };
    },
  };
}

describe("R2ReplayWriter", () => {
  it("creates once with native SHA-256 and returns a reference the real reader can read", async () => {
    const { writer, reader, put, head } = fixture();
    const object = await writer.createImmutable(key, source(), content());
    expect(object).toEqual({ key, version: "r2-generation-1", ...content() });
    expect(put).toHaveBeenCalledTimes(1);
    expect(head.mock.calls).toEqual([[key]]);
    await expect(reader.head(key, object.version)).resolves.toEqual(object);
    await expect(buffer(await reader.readPinned(object))).resolves.toEqual(bytes);
    await expect(
      buffer(await reader.readPinned(object, { offset: 2, length: 5 })),
    ).resolves.toEqual(bytes.subarray(2, 7));
  });

  it("converges for concurrent identical writes through separate writers and for a later duplicate", async () => {
    const { bucket, writer, put, commits } = fixture();
    const entered = deferred();
    const release = deferred();
    const create = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return create(...args);
    });
    const first = writer.createImmutable(key, source(), content());
    await entered.promise;
    const winner = await new R2ReplayWriter(bucket).createImmutable(key, source(), content());
    release.resolve();
    await expect(first).resolves.toEqual(winner);
    await expect(writer.createImmutable(key, source(), content())).resolves.toEqual(winner);
    expect(commits()).toBe(1);
  });

  it("rejects competing content and leaves the original object readable", async () => {
    const { writer, put, commits, reader } = fixture();
    const entered = deferred();
    const release = deferred();
    const create = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return create(...args);
    });
    const loser = writer.createImmutable(key, source(otherBytes), content(otherBytes));
    await entered.promise;
    const winner = await writer.createImmutable(key, source(), content());
    release.resolve();
    await expect(loser).rejects.toThrow("PRIVATE_REPLAY_KEY_CONFLICT");
    await expect(buffer(await reader.readPinned(winner))).resolves.toEqual(bytes);
    expect(commits()).toBe(1);
  });

  it("reconciles a lost PUT response on a fresh conditional retry", async () => {
    const { bucket, writer, put, commits } = fixture();
    const create = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Error("synthetic lost response");
    });
    await expect(writer.createImmutable(key, source(), content())).rejects.toThrow(
      "PRIVATE_REPLAY_STORAGE_ERROR",
    );
    await expect(
      new R2ReplayWriter(bucket).createImmutable(key, source(), content()),
    ).resolves.toEqual({
      key,
      version: "r2-generation-1",
      ...content(),
    });
    expect(commits()).toBe(1);
  });

  it.each(["../replay", "private//replay", "private/replay\n", "x".repeat(1025)])(
    "rejects unsafe keys before touching storage",
    async (invalidKey) => {
      const { writer, put, head } = fixture();
      await expect(writer.createImmutable(invalidKey, source(), content())).rejects.toThrow(
        "PRIVATE_REPLAY_INVALID_KEY",
      );
      expect(put).not.toHaveBeenCalled();
      expect(head).not.toHaveBeenCalled();
    },
  );

  it.each([
    { byteLength: -1 },
    { byteLength: 1.5 },
    { byteLength: 64 * 1024 ** 2 + 1 },
    { sha256: "x".repeat(64) },
  ])("rejects invalid in-memory upload declarations before reading", async (update) => {
    const { writer, put } = fixture();
    const input = { [Symbol.asyncIterator]: vi.fn(source) };
    await expect(writer.createImmutable(key, input, { ...content(), ...update })).rejects.toThrow(
      "PRIVATE_REPLAY_INVALID_CONTENT",
    );
    expect(input[Symbol.asyncIterator]).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it.each([bytes.subarray(0, 2), Buffer.concat([bytes, bytes]), otherBytes])(
    "rejects short, oversized or checksum-mismatched input, including on retry",
    async (invalidBytes) => {
      const { writer, put } = fixture();
      await writer.createImmutable(key, source(), content());
      await expect(writer.createImmutable(key, source(invalidBytes), content())).rejects.toThrow(
        "PRIVATE_REPLAY_CONTENT_MISMATCH",
      );
      expect(put).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects a non-byte chunk before contacting storage", async () => {
    const { writer, put } = fixture();
    async function* invalid() {
      yield "invalid" as unknown as Uint8Array;
    }
    await expect(writer.createImmutable(key, invalid(), content())).rejects.toThrow(
      "PRIVATE_REPLAY_CONTENT_MISMATCH",
    );
    expect(put).not.toHaveBeenCalled();
  });

  it("aborts before consuming input or calling storage", async () => {
    const { writer, put } = fixture();
    const input = { [Symbol.asyncIterator]: vi.fn(source) };
    await expect(
      writer.createImmutable(key, input, { ...content(), signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError", message: "PRIVATE_REPLAY_ABORTED" });
    expect(input[Symbol.asyncIterator]).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("aborts while the input iterator is blocked and never starts PUT", async () => {
    const { writer, put } = fixture();
    const entered = deferred();
    const release = deferred();
    const closed = deferred();
    const abort = new AbortController();
    async function* blocked() {
      try {
        entered.resolve();
        await release.promise;
        yield bytes;
      } finally {
        closed.resolve();
      }
    }
    const write = writer.createImmutable(key, blocked(), { ...content(), signal: abort.signal });
    await entered.promise;
    abort.abort();
    try {
      await expect(write).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      release.resolve();
    }
    await closed.promise;
    expect(put).not.toHaveBeenCalled();
  });

  it("aborts an in-flight PUT without returning authority for its late commit", async () => {
    const { writer, put, head, commits } = fixture();
    const entered = deferred();
    const release = deferred();
    const returned = deferred();
    const create = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      const object = await create(...args);
      returned.resolve();
      return object;
    });
    const abort = new AbortController();
    const write = writer.createImmutable(key, source(), { ...content(), signal: abort.signal });
    await entered.promise;
    abort.abort();
    try {
      await expect(write).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      release.resolve();
    }
    await returned.promise;
    expect(head).not.toHaveBeenCalled();
    await expect(writer.createImmutable(key, source(), content())).resolves.toMatchObject({
      version: "r2-generation-1",
    });
    expect(commits()).toBe(1);
  });

  it("aborts while HEAD is in flight even when the stored object matches", async () => {
    const { writer, head, commits } = fixture();
    const entered = deferred();
    const release = deferred();
    const returned = deferred();
    const inspect = head.getMockImplementation()!;
    head.mockImplementationOnce(async (key) => {
      entered.resolve();
      await release.promise;
      const object = await inspect(key);
      returned.resolve();
      return object;
    });
    const abort = new AbortController();
    const write = writer.createImmutable(key, source(), { ...content(), signal: abort.signal });
    await entered.promise;
    abort.abort();
    try {
      await expect(write).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      release.resolve();
    }
    await returned.promise;
    await expect(writer.createImmutable(key, source(), content())).resolves.toMatchObject({
      version: "r2-generation-1",
    });
    expect(commits()).toBe(1);
  });

  it("requires readback after a successful PUT even if its receipt matches", async () => {
    const { writer, head, commits } = fixture();
    head.mockResolvedValueOnce(null);
    await expect(writer.createImmutable(key, source(), content())).rejects.toThrow(
      "PRIVATE_REPLAY_VERSION_MISSING",
    );
    expect(commits()).toBe(1);
  });

  it.each([
    { version: "" },
    { version: "null" },
    { version: "unusable generation" },
    { version: "x".repeat(1025) },
    { checksums: {} },
    { checksums: { sha256: new ArrayBuffer(32) } },
  ])("denies adoption when readback lacks supported native metadata", async (update) => {
    const { writer, replace, commits } = fixture();
    await writer.createImmutable(key, source(), content());
    replace(update);
    await expect(writer.createImmutable(key, source(), content())).rejects.toThrow(
      "PRIVATE_REPLAY_",
    );
    expect(commits()).toBe(1);
  });

  it("rejects a version derived from the ETag", async () => {
    const { writer, commits, replace } = fixture();
    await writer.createImmutable(key, source(), content());
    replace({ version: createHash("md5").update(bytes).digest("hex") });
    await expect(writer.createImmutable(key, source(), content())).rejects.toThrow(
      "PRIVATE_REPLAY_",
    );
    expect(commits()).toBe(1);
  });

  it("fails closed when a successful PUT receipt lacks its native checksum", async () => {
    const { writer, put } = fixture();
    const create = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => {
      const object = (await create(...args))!;
      return { ...object, checksums: {} };
    });
    await expect(writer.createImmutable(key, source(), content())).rejects.toThrow(
      "PRIVATE_REPLAY_",
    );
  });

  it("rejects a replacement between PUT and HEAD even with the same bytes and ETag", async () => {
    const { writer, replace, head, reader } = fixture();
    const inspect = head.getMockImplementation()!;
    head.mockImplementationOnce(async (key) => {
      replace({ version: "replacement-generation" });
      return inspect(key);
    });
    await expect(writer.createImmutable(key, source(), content())).rejects.toThrow(
      "PRIVATE_REPLAY_VERSION_MISSING",
    );
    await expect(reader.head(key, "r2-generation-1")).resolves.toBeNull();
  });
});
