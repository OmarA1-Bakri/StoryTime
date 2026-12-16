import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { WriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalPrivateReplayStorage } from "./PrivateReplayStorage";

vi.mock("node:stream/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:stream/promises")>();
  return { ...original, pipeline: vi.fn(original.pipeline) };
});

const key = "replay/fixture/video";
const fixture = Buffer.from("synthetic-video");

function content(bytes = fixture) {
  return { byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function source(bytes = fixture) {
  return Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]);
}

function purgeTarget(version: string | null = null) {
  return { key, version, ...content() };
}

function keyDirectory(rootDirectory: string, objectKey = key) {
  return join(rootDirectory, createHash("sha256").update(objectKey).digest("hex"));
}

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

describe("LocalPrivateReplayStorage", () => {
  let rootDirectory: string;
  let storage: LocalPrivateReplayStorage;

  beforeEach(async () => {
    rootDirectory = await mkdtemp(join(tmpdir(), "storytime-private-replay-"));
    storage = new LocalPrivateReplayStorage({ rootDirectory, maxObjectBytes: 512 * 1024 });
  });

  afterEach(async () => {
    await rm(rootDirectory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("pins full and bounded reads after reopening the sandbox", async () => {
    const bytes = Buffer.alloc(128 * 1024 + 3, 23);
    bytes.set([5, 6, 7, 8, 9], 6);
    const object = await storage.createImmutable(key, source(bytes), content(bytes));
    const reopened = new LocalPrivateReplayStorage({ rootDirectory });
    await expect(reopened.head(key)).resolves.toEqual(object);
    await expect(reopened.head(key, randomUUID())).resolves.toBeNull();
    await expect(reopened.head(key, object.version)).resolves.toEqual(object);
    const stream = await reopened.readPinned(object);
    const chunkSizes: number[] = [];
    for await (const chunk of stream) chunkSizes.push(Buffer.byteLength(chunk));
    expect(chunkSizes.reduce((total, size) => total + size, 0)).toBe(bytes.length);
    expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(64 * 1024);
    await expect(buffer(await reopened.readPinned(object))).resolves.toEqual(bytes);
    await expect(
      buffer(await reopened.readPinned(object, { offset: 7, length: 3 })),
    ).resolves.toEqual(bytes.subarray(7, 10));
    await expect(
      buffer(await reopened.readPinned(object, { offset: bytes.length })),
    ).resolves.toEqual(Buffer.alloc(0));
  }, 30_000);

  it("rejects oversized, malformed, stale, or mismatched references and ranges", async () => {
    const object = await storage.createImmutable(key, source(), content());
    await expect(storage.head("../fixture")).rejects.toThrow("PRIVATE_REPLAY_INVALID_KEY");
    await expect(storage.head(key, "../fixture")).rejects.toThrow("PRIVATE_REPLAY_INVALID_VERSION");
    await expect(storage.readPinned({ ...object, version: randomUUID() })).rejects.toThrow(
      "PRIVATE_REPLAY_VERSION_MISSING",
    );
    await expect(storage.readPinned({ ...object, sha256: "a".repeat(64) })).rejects.toThrow(
      "PRIVATE_REPLAY_REFERENCE_MISMATCH",
    );
    await expect(storage.readPinned(object, { offset: 0.5 })).rejects.toThrow(
      "PRIVATE_REPLAY_INVALID_RANGE",
    );
    await expect(storage.readPinned(object, { offset: fixture.length, length: 1 })).rejects.toThrow(
      "PRIVATE_REPLAY_INVALID_RANGE",
    );
    await expect(
      storage.createImmutable(key, source(), { ...content(), byteLength: 512 * 1024 + 1 }),
    ).rejects.toThrow("PRIVATE_REPLAY_INVALID_CONTENT");
  });

  it("honors abort before opening and during a read", async () => {
    const object = await storage.createImmutable(key, source(), content());
    const abort = new AbortController();
    const stream = await storage.readPinned(object, { signal: abort.signal });
    const closed = new Promise<void>((resolve) => stream.once("close", resolve));
    const failed = expect(buffer(stream)).rejects.toMatchObject({ name: "AbortError" });
    abort.abort();
    await failed;
    await closed;
    await expect(storage.readPinned(object, { signal: abort.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("rejects short, oversized and wrong-digest bodies without reserving the key", async () => {
    const writes = [
      storage.createImmutable(key, source(fixture.subarray(0, 8)), content()),
      storage.createImmutable(key, source(), content(fixture.subarray(0, 8))),
      storage.createImmutable(key, source(), content(Buffer.alloc(fixture.length, 42))),
    ];
    await expect(Promise.allSettled(writes)).resolves.toEqual(
      Array.from({ length: 3 }, () => ({
        status: "rejected",
        reason: new Error("PRIVATE_REPLAY_CONTENT_MISMATCH"),
      })),
    );
    await expect(storage.head(key)).resolves.toBeNull();
    await expect(
      readdir(join(rootDirectory, createHash("sha256").update(key).digest("hex"))),
    ).resolves.toEqual([]);
    await expect(storage.createImmutable(key, source(), content())).resolves.toMatchObject(
      content(),
    );
  });

  it("hides an interrupted partial upload and lets a fresh instance create the key", async () => {
    const partial = barrier();
    const resume = barrier();
    const abort = new AbortController();
    async function* interrupted() {
      yield fixture.subarray(0, 3);
      partial.release();
      await resume.ready;
      yield fixture.subarray(3);
    }
    const write = storage.createImmutable(key, interrupted(), {
      ...content(),
      signal: abort.signal,
    });
    const failure = expect(write).rejects.toMatchObject({ name: "AbortError" });
    await partial.ready;
    const reopened = new LocalPrivateReplayStorage({ rootDirectory });
    try {
      await expect(reopened.head(key)).resolves.toBeNull();
      abort.abort();
    } finally {
      resume.release();
    }
    await failure;
    await expect(reopened.createImmutable(key, source(), content())).resolves.toMatchObject(
      content(),
    );
  });

  it("keeps the candidate until the write stream closes after rejecting a digest", async () => {
    const closing = barrier();
    const allowClose = barrier();
    vi.mocked(pipeline).mockImplementationOnce(async (...args: unknown[]) => {
      const input = args[0] as AsyncIterable<Uint8Array>;
      const validate = args[1] as (bytes: AsyncIterable<Uint8Array>) => AsyncIterable<Uint8Array>;
      const output = args[2] as WriteStream;
      const emit = output.emit.bind(output);
      // Model a pipeline that reports its failure before the destination close event.
      vi.spyOn(output, "emit").mockImplementation((event, ...values) => {
        if (event !== "close") return emit(event, ...values);
        closing.release();
        void allowClose.ready.then(() => emit(event, ...values));
        return true;
      });
      try {
        await once(output, "open");
        await buffer(Readable.from(validate(input)));
      } finally {
        output.destroy();
      }
    });

    const rejected = expect(
      storage.createImmutable(key, source(), content(Buffer.alloc(fixture.length, 42))),
    ).rejects.toThrow("PRIVATE_REPLAY_CONTENT_MISMATCH");
    const entry = join(rootDirectory, createHash("sha256").update(key).digest("hex"));
    await closing.ready;
    try {
      const candidates = await readdir(entry);
      expect(candidates).toHaveLength(1);
      await expect(readdir(join(entry, candidates[0]!))).resolves.toEqual(["body"]);
    } finally {
      allowClose.release();
      await rejected;
    }
    await expect(readdir(entry)).resolves.toEqual([]);
    await expect(storage.head(key)).resolves.toBeNull();
  }, 30_000);

  it("purges an interrupted writer's partial body after restart and visible version removal", async () => {
    const moduleUrl = new URL("./PrivateReplayStorage.ts", import.meta.url).href;
    const directory = keyDirectory(rootDirectory);
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { WriteStream } from "node:fs";
      import { LocalPrivateReplayStorage } from ${JSON.stringify(moduleUrl)};
      const storage = new LocalPrivateReplayStorage({rootDirectory: process.argv[1]});
      const partial = Buffer.from("syn");
      const write = WriteStream.prototype.write;
      WriteStream.prototype.write = function (chunk, encoding, callback) {
        const done = typeof encoding === "function" ? encoding : callback;
        return write.call(this, chunk, typeof encoding === "function" ? undefined : encoding, error => {
          if (!error && Buffer.isBuffer(chunk) && chunk.equals(partial)) process.send("staged");
          done?.(error);
        });
      };
      async function* stalled() {
        yield partial;
        await new Promise((resolve) => process.on("message", resolve));
      }
      await storage.createImmutable(${JSON.stringify(key)}, stalled(), ${JSON.stringify(content())});`,
        rootDirectory,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 25_000 },
    );
    const closed = once(child, "close");
    try {
      await expect(
        Promise.race([
          once(child, "message").then(([message]) => message),
          closed.then(([code]) => `exited ${code}`),
        ]),
      ).resolves.toBe("staged");
    } finally {
      child.kill();
      await closed;
    }
    const reopened = new LocalPrivateReplayStorage({ rootDirectory });
    await expect(reopened.head(key)).resolves.toBeNull();
    const staged = await readdir(directory);
    expect(staged).toHaveLength(1);
    const stagedBody = join(directory, staged[0]!, "body");
    await expect(stat(stagedBody)).resolves.toMatchObject({ size: 67 });
    const object = await reopened.createImmutable(key, source(), content());
    await expect(buffer(await storage.readPinned(object))).resolves.toEqual(fixture);
    const sibling = await storage.createImmutable(`${key}-sibling`, source(), content());
    await expect(reopened.deleteExact(object, () => true)).resolves.toBe(true);
    await expect(reopened.head(key)).resolves.toBeNull();
    const authorize = vi.fn(() => true);
    await expect(reopened.purgeKey(purgeTarget(object.version), authorize)).resolves.toBe("absent");
    expect(authorize).toHaveBeenCalledWith(object.version);
    await expect(stat(stagedBody)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(buffer(await storage.readPinned(sibling))).resolves.toEqual(fixture);
    await expect(reopened.createImmutable(key, source(), content())).rejects.toThrow(
      "PRIVATE_REPLAY_KEY_CONFLICT",
    );
  }, 45_000);

  it("can still read and purge a committed UUID-only reference", async () => {
    const object = { ...purgeTarget(), version: randomUUID() };
    const directory = keyDirectory(rootDirectory);
    const candidate = join(directory, object.version);
    await mkdir(candidate, { recursive: true });
    await writeFile(join(directory, "current"), object.version);
    await writeFile(join(candidate, "body"), Buffer.concat([Buffer.from(object.sha256), fixture]));
    await expect(buffer(await storage.readPinned(object))).resolves.toEqual(fixture);
    await expect(storage.purgeKey(object, (version) => version === object.version)).resolves.toBe(
      "deleted",
    );
    await expect(readFile(join(directory, "current"), "utf8")).resolves.toBe(object.version);
    await expect(storage.createImmutable(key, source(), content())).rejects.toThrow(
      "PRIVATE_REPLAY_KEY_CONFLICT",
    );
  });

  it("recovers equivalent collisions and preserves the winner of conflicting writes", async () => {
    const otherInstance = new LocalPrivateReplayStorage({ rootDirectory });
    const [first, second] = await Promise.all([
      storage.createImmutable(key, source(), content()),
      otherInstance.createImmutable(key, source(), content()),
    ]);
    expect(first).toEqual(second);

    const otherBytes = Buffer.from("different bytes");
    const contested = key + "-contested";
    const outcomes = await Promise.allSettled([
      storage.createImmutable(contested, source(), content()),
      otherInstance.createImmutable(contested, source(otherBytes), content(otherBytes)),
    ]);
    const winner = await storage.head(contested);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        { status: "fulfilled", value: winner },
        { status: "rejected", reason: new Error("PRIVATE_REPLAY_KEY_CONFLICT") },
      ]),
    );
    if (!winner) throw new Error("Expected a committed winner");
    await expect(buffer(await storage.readPinned(winner))).resolves.toEqual(
      winner.sha256 === content().sha256 ? fixture : otherBytes,
    );
  });

  it("checks live authority against the exact version and serializes cleanup with retry", async () => {
    const object = await storage.createImmutable(key, source(), content());
    const denied = vi.fn(() => false);
    await expect(storage.deleteExact({ ...object, version: randomUUID() }, denied)).resolves.toBe(
      false,
    );
    expect(denied).not.toHaveBeenCalled();
    await expect(storage.deleteExact(object, denied)).resolves.toBe(false);
    expect(denied).toHaveBeenCalledWith(object);
    await expect(storage.head(key)).resolves.toEqual(object);
    await expect(
      storage.deleteExact(object, async () => {
        throw new Error("authority unavailable");
      }),
    ).rejects.toThrow("authority unavailable");
    await expect(storage.head(key)).resolves.toEqual(object);

    const entered = barrier();
    const release = barrier();
    const removal = storage.deleteExact(object, async () => {
      entered.release();
      await release.ready;
      return true;
    });
    await entered.ready;
    const reopened = new LocalPrivateReplayStorage({ rootDirectory });
    const conflictingRetry = expect(
      reopened.createImmutable(key, source(), content()),
    ).rejects.toThrow("PRIVATE_REPLAY_KEY_CONFLICT");
    release.release();
    await expect(removal).resolves.toBe(true);
    await conflictingRetry;
    await expect(reopened.head(key)).resolves.toBeNull();
    await expect(reopened.readPinned(object)).rejects.toThrow("PRIVATE_REPLAY_VERSION_MISSING");
    await expect(reopened.deleteExact(object, denied)).resolves.toBe(false);
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["NODE_ENV", "production"],
    ["APP_ENV", "production"],
    ["APP_ENV", "preview"],
  ])("refuses construction with %s=%s", (variable, value) => {
    vi.stubEnv(variable, value);
    expect(() => new LocalPrivateReplayStorage({ rootDirectory })).toThrow(
      "PRIVATE_REPLAY_SANDBOX_DISABLED",
    );
  });

  it("fences an absent authorized key against a writer that started before cleanup", async () => {
    const staging = barrier();
    const resume = barrier();
    async function* delayed() {
      yield fixture.subarray(0, 3);
      staging.release();
      await resume.ready;
      yield fixture.subarray(3);
    }
    const writer = storage.createImmutable(key, delayed(), content());
    const failure = expect(writer).rejects.toThrow("PRIVATE_REPLAY_KEY_CONFLICT");
    await staging.ready;
    const reopened = new LocalPrivateReplayStorage({ rootDirectory });
    try {
      await expect(reopened.purgeKey(purgeTarget(), () => false)).resolves.toBe("denied");
      const directory = keyDirectory(rootDirectory);
      const [candidate] = await readdir(directory);
      await expect(reopened.purgeKey(purgeTarget(), () => true)).resolves.toBe("pending");
      await expect(readdir(directory)).resolves.toEqual(
        expect.arrayContaining([candidate, "current"]),
      );
      await expect(reopened.createImmutable(key, source(), content())).rejects.toThrow(
        "PRIVATE_REPLAY_KEY_CONFLICT",
      );
    } finally {
      resume.release();
      await failure;
    }
    await expect(reopened.purgeKey(purgeTarget(), () => true)).resolves.toBe("absent");
    await expect(reopened.fenceMissing(key, () => true)).resolves.toBe(true);
    await expect(reopened.head(key)).resolves.toBeNull();
    const alternate = key + "-new-attempt";
    await reopened.createImmutable(alternate, source(), content());
    const authorize = vi.fn(() => true);
    await expect(storage.fenceMissing(alternate, authorize)).resolves.toBe(false);
    expect(authorize).not.toHaveBeenCalled();
  });

  it("keeps purge pending until a cancelled writer removes its candidate", async () => {
    const staging = barrier();
    const resume = barrier();
    const abort = new AbortController();
    async function* delayed() {
      yield fixture.subarray(0, 3);
      staging.release();
      await resume.ready;
      yield fixture.subarray(3);
    }
    const failure = expect(
      storage.createImmutable(key, delayed(), { ...content(), signal: abort.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await staging.ready;
    try {
      await expect(storage.purgeKey(purgeTarget(), () => true)).resolves.toBe("pending");
    } finally {
      abort.abort();
      resume.release();
      await failure;
    }
    await expect(
      new LocalPrivateReplayStorage({ rootDirectory }).purgeKey(purgeTarget(), () => true),
    ).resolves.toBe("absent");
  });

  it("preserves unmatched and legacy versions while purging the exact authorized body", async () => {
    const object = await storage.createImmutable(key, source(), content());
    const authorize = vi.fn(() => true);
    const directory = keyDirectory(rootDirectory);
    const legacy = join(directory, randomUUID());
    await mkdir(legacy);
    await writeFile(join(legacy, "body"), fixture);
    const other = Buffer.from("other synthetic body");
    const foreign = join(
      directory,
      `${randomUUID()}.${process.pid}.${other.length}.${content(other).sha256}`,
    );
    await mkdir(foreign);
    await writeFile(join(foreign, "body"), other);

    await expect(storage.purgeKey(purgeTarget(randomUUID()), authorize)).resolves.toBe("conflict");
    await expect(
      storage.purgeKey({ ...purgeTarget(object.version), ...content(other) }, authorize),
    ).resolves.toBe("conflict");
    expect(authorize).not.toHaveBeenCalled();
    await expect(storage.purgeKey(purgeTarget(object.version), authorize)).resolves.toBe("pending");
    await expect(storage.head(key)).resolves.toBeNull();
    await expect(readFile(join(legacy, "body"))).resolves.toEqual(fixture);
    await expect(readFile(join(foreign, "body"))).resolves.toEqual(other);
    await expect(
      new LocalPrivateReplayStorage({ rootDirectory }).purgeKey(
        purgeTarget(object.version),
        authorize,
      ),
    ).resolves.toBe("pending");
  });

  it("uses fresh exact authorization and honors lease cancellation before setting a purge fence", async () => {
    const cancel = new AbortController();
    await expect(
      storage.purgeKey(
        purgeTarget(),
        () => {
          cancel.abort();
          return true;
        },
        cancel.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    const object = await storage.createImmutable(key, source(), content());
    const authorize = vi.fn((version) => version === object.version);
    await expect(storage.purgeKey(purgeTarget(), authorize)).resolves.toBe("deleted");
    expect(authorize).toHaveBeenCalledWith(object.version);
    await expect(storage.purgeKey(purgeTarget(object.version), () => false)).resolves.toBe(
      "denied",
    );
    await expect(storage.purgeKey(purgeTarget(object.version), authorize)).resolves.toBe("absent");
  });
});
