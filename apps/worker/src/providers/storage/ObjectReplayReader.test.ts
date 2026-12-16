import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import {
  ObjectReplayReader,
  type PrivateReplayReadRequest,
  type PrivateReplayReadResponse,
} from "./ObjectReplayReader";

const bytes = Buffer.from("abcdef");
const replacement = Buffer.from("uvwxyz");
const ref = {
  key: "private/chapter/replay",
  version: "opaque-v1",
  byteLength: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
};
const validator = '"v1"';
const baseline = { ...ref, bytes, validator };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function stream(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function fixture() {
  let current = baseline;
  const request = vi.fn(
    async (input: PrivateReplayReadRequest): Promise<PrivateReplayReadResponse> => {
      const { bytes, validator, ...metadata } = current;
      const headers = new Headers({ etag: validator, "content-length": String(bytes.length) });
      if (input.method === "HEAD") return { status: 200, headers, metadata };
      if (input.ifMatch !== validator) return { status: 412, headers };

      const [start, end] = [input.offset, input.offset + input.length - 1];
      headers.set("content-length", String(input.length));
      headers.set("content-range", `bytes ${start}-${end}/${bytes.length}`);
      return {
        status: 206,
        headers,
        metadata,
        body: stream(bytes.subarray(start, end + 1)),
      };
    },
  );
  return {
    request,
    reader: new ObjectReplayReader({ request }),
    replace: (object: typeof baseline) => {
      current = object;
    },
  };
}

describe("ObjectReplayReader", () => {
  it("returns only the reference and reads the exact requested range conditionally", async () => {
    const { reader, request } = fixture();
    expect(await reader.head(ref.key, ref.version)).toEqual(ref);
    const body = await reader.readPinned(ref, { offset: 1, length: 3 });
    expect(await buffer(body)).toEqual(Buffer.from("bcd"));
    expect(request.mock.calls.map(([input]) => input)).toEqual([
      { method: "HEAD", key: ref.key, redirect: "error" },
      { method: "HEAD", key: ref.key, redirect: "error" },
      {
        method: "GET",
        key: ref.key,
        version: ref.version,
        redirect: "error",
        ifMatch: validator,
        offset: 1,
        length: 3,
      },
    ]);
    expect(await buffer(await reader.readPinned(ref))).toEqual(bytes);
    expect(await buffer(await reader.readPinned(ref, { offset: bytes.length }))).toHaveLength(0);
    expect(request.mock.calls.at(-1)?.[0].method).toBe("HEAD");
  });

  it("rejects a same-length successor between successive slices of the same reference", async () => {
    const { reader, request, replace } = fixture();
    expect(await buffer(await reader.readPinned(ref, { length: 3 }))).toEqual(Buffer.from("abc"));
    replace({
      ...baseline,
      bytes: replacement,
      version: "opaque-v2",
      validator: '"v2"',
      sha256: createHash("sha256").update(replacement).digest("hex"),
    });
    expect(await reader.head(ref.key, ref.version)).toBeNull();
    await expect(reader.readPinned(ref, { offset: 3, length: 3 })).rejects.toThrow(
      "PRIVATE_REPLAY_VERSION_MISSING",
    );
    expect(request.mock.calls.filter(([input]) => input.method === "GET")).toHaveLength(1);
  });

  it("rejects a replacement after HEAD via the conditional GET", async () => {
    const { reader, request, replace } = fixture();
    const fetch = request.getMockImplementation()!;
    request.mockImplementationOnce(async (input) => {
      const response = await fetch(input);
      replace({ ...baseline, bytes: replacement, validator: '"v2"' });
      return response;
    });
    await expect(reader.readPinned(ref, { offset: 3, length: 3 })).rejects.toThrow(
      "PRIVATE_REPLAY_VERSION_MISSING",
    );
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ method: "GET", ifMatch: validator });
  });

  it("rejects a different generation after HEAD even when its validator is reused", async () => {
    const { reader, request, replace } = fixture();
    const fetch = request.getMockImplementation()!;
    request.mockImplementationOnce(async (input) => {
      const response = await fetch(input);
      replace({ ...baseline, version: "opaque-v2" });
      return response;
    });
    await expect(reader.readPinned(ref, { offset: 3, length: 3 })).rejects.toThrow(
      "PRIVATE_REPLAY_CORRUPT",
    );
  });

  it.each([
    { offset: -1 },
    { offset: 0.5 },
    { offset: 7 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { length: -1 },
    { length: 0.5 },
    { length: Infinity },
    { offset: 5, length: 2 },
  ])("rejects invalid range %j before transport", async (range) => {
    const { reader, request } = fixture();
    await expect(reader.readPinned(ref, range)).rejects.toThrow("PRIVATE_REPLAY_INVALID_RANGE");
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { key: "https://opaque.invalid/replay" },
    { key: "private/../replay" },
    { version: "null" },
    { sha256: "missing" },
    { byteLength: Infinity },
  ])("rejects invalid reference fields %j before transport", async (update) => {
    const { reader, request } = fixture();
    await expect(reader.readPinned({ ...ref, ...update })).rejects.toThrow(
      "PRIVATE_REPLAY_INVALID",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { metadata: undefined },
    { metadata: { ...ref, key: "private/sibling" } },
    { metadata: { ...ref, sha256: undefined } },
    { headers: new Headers({ etag: 'W/"v1"', "content-length": "6" }) },
    { headers: new Headers({ etag: validator, "content-length": "7" }) },
    { headers: new Headers({ "content-length": "6" }) },
  ])("rejects incomplete or inconsistent HEAD metadata %#", async (update) => {
    const { reader, request } = fixture();
    const fetch = request.getMockImplementation()!;
    request.mockImplementationOnce(async (input) => ({ ...(await fetch(input)), ...update }));
    await expect(reader.head(ref.key)).rejects.toThrow("PRIVATE_REPLAY_CORRUPT");
  });

  it.each([{ sha256: "0".repeat(64) }, { byteLength: 5 }])(
    "rejects a published reference that differs from HEAD %#",
    async (update) => {
      const { reader, request } = fixture();
      await expect(reader.readPinned({ ...ref, ...update })).rejects.toThrow(
        "PRIVATE_REPLAY_REFERENCE_MISMATCH",
      );
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("returns null for a missing HEAD and refuses the read", async () => {
    const { reader, request } = fixture();
    request.mockResolvedValue({ status: 404, headers: new Headers() });
    await expect(reader.head(ref.key)).resolves.toBeNull();
    await expect(reader.readPinned(ref)).rejects.toThrow("PRIVATE_REPLAY_VERSION_MISSING");
    expect(request.mock.calls.every(([input]) => input.method === "HEAD")).toBe(true);
  });

  it("cancels a redirect response without using its location", async () => {
    const { reader, request } = fixture();
    const cancel = vi.fn();
    request.mockResolvedValue({
      status: 307,
      headers: new Headers({ location: "https://private.invalid/signed" }),
      body: new ReadableStream<Uint8Array>({ cancel }),
    });
    await expect(reader.head(ref.key)).rejects.toThrow(/^PRIVATE_REPLAY_STORAGE_ERROR$/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects successful GET metadata with no body", async () => {
    const { reader, request } = fixture();
    const fetch = request.getMockImplementation()!;
    request.mockImplementation(async (input) => {
      const response = await fetch(input);
      return { ...response, body: undefined };
    });
    await expect(reader.readPinned(ref)).rejects.toThrow("PRIVATE_REPLAY_CORRUPT");
  });

  it.each([
    ["status", 200],
    ["status", 302],
    ["redirected", true],
    ["location", "https://private.invalid/signed"],
    ["etag", '"substitute"'],
    ["content-range", "bytes 2-4/6"],
    ["content-range", "bytes 1-3/7"],
    ["content-range", "bytes 1-3/*"],
    ["content-length", "2"],
    ["content-length", "4"],
    ["content-encoding", "gzip"],
    ["version", "substitute"],
    ["sha256", "0".repeat(64)],
    ["key", "private/sibling"],
    ["byteLength", 7],
  ])("discards the GET body for invalid %s (%s)", async (field, value) => {
    const { reader, request } = fixture();
    const fetch = request.getMockImplementation()!;
    const cancel = vi.fn();
    request.mockImplementation(async (input) => {
      const response = await fetch(input);
      if (input.method === "HEAD") return response;
      const metadata = { ...response.metadata };
      if (["key", "version", "sha256", "byteLength"].includes(field)) {
        Object.assign(metadata, { [field]: value });
      } else if (field !== "status" && field !== "redirected") {
        response.headers.set(field, String(value));
      }
      return {
        ...response,
        metadata,
        status: field === "status" ? Number(value) : response.status,
        redirected: field === "redirected",
        body: new ReadableStream<Uint8Array>({ cancel }),
      };
    });
    await expect(reader.readPinned(ref, { offset: 1, length: 3 })).rejects.toThrow(
      "PRIVATE_REPLAY_",
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([2, 4])("rejects a claimed three-byte response containing %i bytes", async (length) => {
    const { reader, request } = fixture();
    const fetch = request.getMockImplementation()!;
    request.mockImplementation(async (input) => {
      const response = await fetch(input);
      return input.method === "GET"
        ? { ...response, body: stream(bytes.subarray(0, length)) }
        : response;
    });
    await expect(buffer(await reader.readPinned(ref, { length: 3 }))).rejects.toThrow(
      "PRIVATE_REPLAY_LENGTH_MISMATCH",
    );
  });

  it.each([false, true])("validates streamed boundaries with extra bytes = %s", async (extra) => {
    const { reader, request } = fixture();
    const fetch = request.getMockImplementation()!;
    request.mockImplementation(async (input) => {
      const response = await fetch(input);
      if (input.method === "HEAD") return response;
      return {
        ...response,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 1));
            controller.enqueue(new Uint8Array());
            controller.enqueue(bytes.subarray(1, 3));
            if (extra) controller.enqueue(bytes.subarray(3, 4));
            controller.close();
          },
        }),
      };
    });
    const result = buffer(await reader.readPinned(ref, { length: 3 }));
    if (extra) await expect(result).rejects.toThrow("PRIVATE_REPLAY_LENGTH_MISMATCH");
    else await expect(result).resolves.toEqual(bytes.subarray(0, 3));
  });

  it("normalizes storage request and body errors without exposing the origin", async () => {
    const { reader, request } = fixture();
    const sensitive = new Error("https://private.invalid/signed");
    const fetch = request.getMockImplementation()!;
    request.mockRejectedValueOnce(sensitive);
    await expect(reader.head(ref.key)).rejects.toThrow(/^PRIVATE_REPLAY_STORAGE_ERROR$/);
    request.mockImplementation(async (input) => {
      const response = await fetch(input);
      if (input.method === "HEAD") return response;
      return {
        ...response,
        body: new ReadableStream<Uint8Array>({
          start: (controller) => controller.error(sensitive),
        }),
      };
    });
    await expect(buffer(await reader.readPinned(ref))).rejects.toThrow(
      /^PRIVATE_REPLAY_STORAGE_ERROR$/,
    );
  });

  it("rejects an already aborted read without calling transport", async () => {
    const { reader, request } = fixture();
    await expect(reader.readPinned(ref, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("aborts while waiting for GET and cancels a late body", async () => {
    const { reader, request } = fixture();
    const fetch = request.getMockImplementation()!;
    const abort = new AbortController();
    const started = deferred();
    const release = deferred();
    const canceled = deferred();
    request.mockImplementation(async (input) => {
      const response = await fetch(input);
      if (input.method === "HEAD") return response;
      expect(input.signal).toBe(abort.signal);
      started.resolve();
      await release.promise;
      return { ...response, body: new ReadableStream<Uint8Array>({ cancel: canceled.resolve }) };
    });
    const pending = reader.readPinned(ref, { signal: abort.signal });
    await started.promise;
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    release.resolve();
    await canceled.promise;
  });

  it.each(["abort", "destroy"])("cancels a pending body read on %s", async (action) => {
    const { reader, request } = fixture();
    const fetch = request.getMockImplementation()!;
    const abort = new AbortController();
    const pulled = deferred();
    const cancel = vi.fn();
    request.mockImplementation(async (input) => {
      const response = await fetch(input);
      if (input.method === "HEAD") return response;
      const body = new ReadableStream<Uint8Array>(
        {
          pull: () => pulled.resolve(),
          cancel,
        },
        { highWaterMark: 0 },
      );
      return { ...response, body };
    });
    const body = await reader.readPinned(ref, { signal: abort.signal });
    const result = buffer(body);
    await pulled.promise;
    if (action === "abort") abort.abort(new Error("sensitive abort reason"));
    else body.destroy();
    await expect(result).rejects.toMatchObject(
      action === "abort"
        ? { name: "AbortError", message: "PRIVATE_REPLAY_ABORTED" }
        : { code: "ERR_STREAM_PREMATURE_CLOSE" },
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
