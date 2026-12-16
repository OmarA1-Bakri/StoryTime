import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import { ObjectReplayReader } from "./ObjectReplayReader";
import { R2ReplayReadTransport, type PrivateR2ReplayBucket } from "./R2ReplayReadTransport";

const bytes = Buffer.from("abcdef");
const ref = {
  key: "private/chapter/replay",
  version: "7a94a781237e45389403dd5cc8e065bb",
  byteLength: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
};
const etag = createHash("md5").update(bytes).digest("hex");
const stored = {
  key: ref.key,
  version: ref.version,
  size: bytes.length,
  httpEtag: `"${etag}"`,
  checksums: { sha256: Uint8Array.from(Buffer.from(ref.sha256, "hex")).buffer },
};

type GetResult = Awaited<ReturnType<PrivateR2ReplayBucket["get"]>>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  let current = stored;
  const head = vi.fn<PrivateR2ReplayBucket["head"]>(async (key) =>
    key === current.key ? current : null,
  );
  const get = vi.fn<PrivateR2ReplayBucket["get"]>(async (key, { onlyIf, range }) => {
    if (key !== current.key) return null;
    if (`"${onlyIf.etagMatches}"` !== current.httpEtag) return current;
    const { offset, length } = range;
    const served = bytes.subarray(offset, offset + length);
    return {
      ...current,
      range: { offset, length: served.byteLength },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(served);
          controller.close();
        },
      }),
    };
  });
  const transport = new R2ReplayReadTransport({ head, get });
  return {
    reader: new ObjectReplayReader(transport),
    transport,
    head,
    get,
    replace: (update: Partial<typeof stored>) => {
      current = { ...current, ...update };
    },
  };
}

describe("R2ReplayReadTransport", () => {
  it("reads exact partial and whole ranges with an R2 conditional and returns pinned HEAD metadata", async () => {
    const { reader, head, get } = fixture();
    await expect(reader.head(ref.key, ref.version)).resolves.toEqual(ref);
    await expect(buffer(await reader.readPinned(ref, { offset: 1, length: 3 }))).resolves.toEqual(
      Buffer.from("bcd"),
    );
    await expect(buffer(await reader.readPinned(ref))).resolves.toEqual(bytes);
    expect(head.mock.calls).toEqual([[ref.key], [ref.key], [ref.key]]);
    expect(get.mock.calls).toEqual([
      [ref.key, { range: { offset: 1, length: 3 }, onlyIf: { etagMatches: etag } }],
      [ref.key, { range: { offset: 0, length: bytes.length }, onlyIf: { etagMatches: etag } }],
    ]);
  });

  it("denies a missing HEAD without GET and handles absence after HEAD", async () => {
    const { reader, head, get } = fixture();
    head.mockResolvedValueOnce(null);
    await expect(reader.head(ref.key)).resolves.toBeNull();
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce(null);
    await expect(reader.readPinned(ref)).rejects.toThrow("PRIVATE_REPLAY_VERSION_MISSING");
  });

  it("treats an R2 metadata-only GET as a failed precondition", async () => {
    const { reader, get, replace } = fixture();
    const read = get.getMockImplementation()!;
    get.mockImplementationOnce(async (key, options) => {
      replace({ httpEtag: '"different-etag"' });
      return read(key, options);
    });
    await expect(reader.readPinned(ref)).rejects.toThrow("PRIVATE_REPLAY_VERSION_MISSING");
  });

  it("discards a new R2 generation even when the conditional ETag still matches", async () => {
    const { reader, get } = fixture();
    const cancel = vi.fn();
    get.mockImplementationOnce(async (_key, { range }) => ({
      ...stored,
      version: "another-generation",
      range,
      body: new ReadableStream<Uint8Array>({ cancel }),
    }));
    await expect(reader.readPinned(ref, { offset: 3, length: 3 })).rejects.toThrow(
      "PRIVATE_REPLAY_VERSION_MISSING",
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("denies a replaced generation across successive ranges", async () => {
    const { reader, get, replace } = fixture();
    await expect(buffer(await reader.readPinned(ref, { length: 3 }))).resolves.toEqual(
      Buffer.from("abc"),
    );
    replace({ version: "another-generation" });
    await expect(reader.readPinned(ref, { offset: 3, length: 3 })).rejects.toThrow(
      "PRIVATE_REPLAY_VERSION_MISSING",
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([
    { key: "private/sibling" },
    { version: "" },
    { version: "null" },
    { size: undefined },
    { size: -1 },
    { httpEtag: 'W/"weak"' },
    { httpEtag: undefined },
    { checksums: undefined, customMetadata: { sha256: ref.sha256 } },
    { checksums: { sha256: new ArrayBuffer(31) } },
    { httpMetadata: { contentEncoding: "gzip" } },
  ])("denies invalid R2 HEAD metadata %# before GET", async (update) => {
    const { reader, head, get } = fixture();
    head.mockResolvedValueOnce({ ...stored, ...update } as typeof stored);
    await expect(reader.readPinned(ref)).rejects.toThrow("PRIVATE_REPLAY_");
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    { key: "private/sibling" },
    { version: undefined },
    { httpEtag: '"unexpected-etag"' },
    { size: 7 },
    { checksums: { sha256: new ArrayBuffer(32) } },
    { checksums: {} },
    { httpMetadata: { contentEncoding: "br" } },
    { range: undefined },
    { range: { suffix: 3 } },
    { range: { offset: 2, length: 3 } },
    { range: { offset: 1, length: 2 } },
    { range: { offset: 1 } },
  ])("discards bodies with incomplete or mismatched R2 GET metadata %#", async (update) => {
    const { reader, get } = fixture();
    const cancel = vi.fn();
    get.mockImplementationOnce(
      async (_key, { range }) =>
        ({
          ...stored,
          range,
          ...update,
          body: new ReadableStream<Uint8Array>({ cancel }),
        }) as GetResult,
    );
    await expect(reader.readPinned(ref, { offset: 1, length: 3 })).rejects.toThrow(
      "PRIVATE_REPLAY_",
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("makes no bucket call for an already-aborted direct request", async () => {
    const { transport, head, get } = fixture();
    await expect(
      transport.request({
        method: "HEAD",
        key: ref.key,
        redirect: "error",
        signal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ name: "AbortError", message: "PRIVATE_REPLAY_ABORTED" });
    expect(head).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("rejects promptly on abort and cancels a late body from the uncancellable R2 GET", async () => {
    const { reader, get } = fixture();
    const started = deferred();
    const release = deferred();
    const canceled = deferred();
    const abort = new AbortController();
    get.mockImplementationOnce(async (_key, { range }) => {
      started.resolve();
      await release.promise;
      return {
        ...stored,
        range,
        body: new ReadableStream<Uint8Array>({ cancel: canceled.resolve }),
      };
    });
    const pending = reader.readPinned(ref, { signal: abort.signal });
    await started.promise;
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    release.resolve();
    await canceled.promise;
  });

  it("cancels an in-flight stream when the reader signal is aborted", async () => {
    const { reader, get } = fixture();
    const pulled = deferred();
    const cancel = vi.fn();
    const abort = new AbortController();
    get.mockImplementationOnce(async (_key, { range }) => ({
      ...stored,
      range,
      body: new ReadableStream<Uint8Array>({ pull: pulled.resolve, cancel }, { highWaterMark: 0 }),
    }));
    const pending = buffer(await reader.readPinned(ref, { signal: abort.signal }));
    await pulled.promise;
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
