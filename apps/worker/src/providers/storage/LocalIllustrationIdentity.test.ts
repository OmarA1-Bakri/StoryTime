import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
  verifyLocalIllustrationStore,
} from "./LocalIllustrationIdentity";
import { LocalPrivateReplayStorage } from "./PrivateReplayStorage";

const marker = ".storytime-illustration-store-v1";
const unavailable = "PRIVATE_ILLUSTRATION_STORE_IDENTITY_UNAVAILABLE";
const bytes = Buffer.from("synthetic private illustration");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const key = `private/illustrations/v1/${sha256}.webp`;
const target = { key, sha256, byteLength: bytes.length, version: null };
const source = () => Readable.from([bytes]);
const execFileAsync = promisify(execFile);

function deferred() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

describe("local illustration store identity", () => {
  let scratch: string;
  let root: string;
  let other: string;

  beforeEach(async () => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("NODE_ENV", "test");
    scratch = await mkdtemp(join(tmpdir(), "storytime-illustration-identity-"));
    root = join(scratch, "first");
    other = join(scratch, "second");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  it("provisions one immutable generation across independent processes and reopens it", async () => {
    const moduleUrl = new URL("./LocalIllustrationIdentity.ts", import.meta.url).href;
    const script = `
      import { provisionLocalIllustrationStore } from ${JSON.stringify(moduleUrl)};
      process.stdout.write(await provisionLocalIllustrationStore(process.argv[1]));
    `;
    const commands = ["--import", "tsx", "--input-type=module", "--eval", script, root];
    const [first, second, third] = await Promise.all(
      [1, 2, 3].map(() => execFileAsync(process.execPath, commands, { timeout: 20_000 })),
    );
    const id = first.stdout;
    expect(id).toMatch(/^[a-z0-9_-]{1,64}$/u);
    expect(second.stdout).toBe(id);
    expect(third.stdout).toBe(id);
    await expect(verifyLocalIllustrationStore(root, id)).resolves.toBeUndefined();
    await expect(provisionLocalIllustrationStore(root)).resolves.toBe(id);
    await expect(readdir(root)).resolves.toEqual([marker]);
  }, 25_000);

  it("keeps independent roots distinct and refuses to write or report absence on the wrong root", async () => {
    const id = await provisionLocalIllustrationStore(root);
    const otherId = await provisionLocalIllustrationStore(other);
    expect(otherId).not.toBe(id);
    const original = createLocalIllustrationStorage({ rootDirectory: root, expectedId: id });
    const wrong = createLocalIllustrationStorage({ rootDirectory: other, expectedId: id });
    const object = await original.createImmutable(key, source(), target);
    const authorize = vi.fn(() => true);

    await expect(wrong.createImmutable(key, source(), target)).rejects.toThrow(unavailable);
    await expect(wrong.readPinned(object)).rejects.toThrow(unavailable);
    await expect(wrong.purgeKey(target, authorize)).rejects.toThrow(unavailable);
    expect(authorize).not.toHaveBeenCalled();
    await expect(readdir(other)).resolves.toEqual([marker]);
    await expect(buffer(await original.readPinned(object))).resolves.toEqual(bytes);
  });

  it("never provisions storage during a guarded write, read or purge", async () => {
    const id = await provisionLocalIllustrationStore(root);
    const wrong = createLocalIllustrationStorage({ rootDirectory: other, expectedId: id });
    const authorize = vi.fn(() => true);
    await expect(wrong.createImmutable(key, source(), target)).rejects.toThrow(unavailable);
    await expect(wrong.readPinned({ ...target, version: randomUUID() })).rejects.toThrow(
      unavailable,
    );
    await expect(wrong.purgeKey(target, authorize)).rejects.toThrow(unavailable);
    expect(authorize).not.toHaveBeenCalled();
    await expect(readdir(scratch)).resolves.toEqual(["first"]);
  });

  it("rejects moving the original marker to a different root", async () => {
    const id = await provisionLocalIllustrationStore(root);
    await mkdir(other);
    await rename(join(root, marker), join(other, marker));
    const storage = createLocalIllustrationStorage({ rootDirectory: other, expectedId: id });
    const authorize = vi.fn(() => true);
    await expect(storage.createImmutable(key, source(), target)).rejects.toThrow(unavailable);
    await expect(storage.purgeKey(target, authorize)).rejects.toThrow(unavailable);
    expect(authorize).not.toHaveBeenCalled();
    await expect(provisionLocalIllustrationStore(other)).rejects.toThrow(unavailable);
    await expect(readdir(other)).resolves.toEqual([marker]);
  });

  it("rejects a byte-for-byte marker replacement in the same root after reopening", async () => {
    const id = await provisionLocalIllustrationStore(root);
    await rename(join(root, marker), join(scratch, marker));
    await copyFile(join(scratch, marker), join(root, marker));
    const reopened = createLocalIllustrationStorage({ rootDirectory: root, expectedId: id });
    const authorize = vi.fn(() => true);
    await expect(reopened.createImmutable(key, source(), target)).rejects.toThrow(unavailable);
    await expect(reopened.purgeKey(target, authorize)).rejects.toThrow(unavailable);
    expect(authorize).not.toHaveBeenCalled();
    await expect(provisionLocalIllustrationStore(root)).rejects.toThrow(unavailable);
    await expect(readdir(root)).resolves.toEqual([marker]);
  });

  it("rejects a malformed marker and leaves it in place", async () => {
    const id = await provisionLocalIllustrationStore(root);
    await writeFile(join(root, marker), `${id}\n${"x".repeat(512)}`);
    const storage = createLocalIllustrationStorage({ rootDirectory: root, expectedId: id });
    const authorize = vi.fn(() => true);
    await expect(storage.createImmutable(key, source(), target)).rejects.toThrow(unavailable);
    await expect(storage.purgeKey(target, authorize)).rejects.toThrow(unavailable);
    expect(authorize).not.toHaveBeenCalled();
    await expect(provisionLocalIllustrationStore(root)).rejects.toThrow(unavailable);
    await expect(readdir(root)).resolves.toEqual([marker]);
  });

  it("rejects marker loss while streaming an illustration before committing the write", async () => {
    const id = await provisionLocalIllustrationStore(root);
    const storage = createLocalIllustrationStorage({ rootDirectory: root, expectedId: id });
    const started = deferred();
    const resume = deferred();
    async function* pausedSource() {
      yield bytes.subarray(0, 5);
      started.release();
      await resume.ready;
      yield bytes.subarray(5);
    }
    const upload = storage.createImmutable(key, pausedSource(), target);
    const rejected = expect(upload).rejects.toThrow(unavailable);
    try {
      await Promise.race([started.ready, upload]);
      await unlink(join(root, marker));
    } finally {
      resume.release();
      await rejected;
    }
    const raw = new LocalPrivateReplayStorage({ rootDirectory: root });
    await expect(raw.head(key)).resolves.toBeNull();
    const [objectDirectory] = await readdir(root);
    expect(objectDirectory).toBeDefined();
    await expect(readdir(join(root, objectDirectory!))).resolves.toEqual([]);
  });

  it.each(["visible", "missing"])(
    "rejects identity loss during purge authorization of a %s key before changing storage",
    async (state) => {
      const id = await provisionLocalIllustrationStore(root);
      const storage = createLocalIllustrationStorage({ rootDirectory: root, expectedId: id });
      const existing =
        state === "visible" ? await storage.createImmutable(key, source(), target) : null;
      const started = deferred();
      const resume = deferred();
      const purge = storage.purgeKey(target, async () => {
        started.release();
        await resume.ready;
        return true;
      });
      const rejected = expect(purge).rejects.toThrow(unavailable);
      try {
        await Promise.race([started.ready, purge]);
        await rename(join(root, marker), join(scratch, marker));
      } finally {
        resume.release();
        await rejected;
      }
      await rename(join(scratch, marker), join(root, marker));
      if (existing) {
        await expect(buffer(await storage.readPinned(existing))).resolves.toEqual(bytes);
      } else {
        await expect(readdir(root)).resolves.toEqual([marker]);
      }
    },
  );

  it("reopens the same namespace for a pinned read and a content-bound purge with durable fencing", async () => {
    const id = await provisionLocalIllustrationStore(root);
    const config = { rootDirectory: root, expectedId: id };
    const object = await createLocalIllustrationStorage(config).createImmutable(
      key,
      source(),
      target,
    );
    const reopened = createLocalIllustrationStorage(config);
    await expect(buffer(await reopened.readPinned(object))).resolves.toEqual(bytes);
    const authorize = vi.fn(() => true);
    await expect(reopened.purgeKey(target, authorize)).resolves.toBe("deleted");
    expect(authorize).toHaveBeenCalledWith(object.version);
    await expect(reopened.readPinned(object)).rejects.toThrow("PRIVATE_REPLAY_VERSION_MISSING");
    await expect(reopened.purgeKey(target, authorize)).resolves.toBe("absent");
    await expect(reopened.createImmutable(key, source(), target)).rejects.toThrow(
      "PRIVATE_REPLAY_KEY_CONFLICT",
    );
  });

  it("fences verified absence across adapter restarts", async () => {
    const id = await provisionLocalIllustrationStore(root);
    const config = { rootDirectory: root, expectedId: id };
    const authorize = vi.fn(() => true);
    await expect(createLocalIllustrationStorage(config).purgeKey(target, authorize)).resolves.toBe(
      "absent",
    );
    expect(authorize).toHaveBeenCalledWith(null);
    await expect(
      createLocalIllustrationStorage(config).createImmutable(key, source(), target),
    ).rejects.toThrow("PRIVATE_REPLAY_KEY_CONFLICT");
  });

  it("confines the guarded adapter to illustration keys while replay works without a marker", async () => {
    const id = await provisionLocalIllustrationStore(root);
    const storage = createLocalIllustrationStorage({ rootDirectory: root, expectedId: id });
    await expect(storage.createImmutable("replay/fixture", source(), target)).rejects.toThrow(
      "PRIVATE_ILLUSTRATION_INVALID_KEY",
    );
    const replay = new LocalPrivateReplayStorage({ rootDirectory: other });
    await expect(replay.createImmutable("replay/fixture", source(), target)).resolves.toMatchObject(
      { key: "replay/fixture", sha256 },
    );
  });

  it.each(["APP_ENV", "NODE_ENV"])(
    "fails closed outside explicit synthetic mode (%s)",
    async (env) => {
      const id = await provisionLocalIllustrationStore(root);
      const storage = createLocalIllustrationStorage({ rootDirectory: root, expectedId: id });
      vi.stubEnv(env, "production");
      const disabled = "PRIVATE_ILLUSTRATION_STORE_SANDBOX_DISABLED";
      await expect(provisionLocalIllustrationStore(other)).rejects.toThrow(disabled);
      await expect(verifyLocalIllustrationStore(root, id)).rejects.toThrow(disabled);
      await expect(storage.purgeKey(target, () => true)).rejects.toThrow(disabled);
      expect(() => createLocalIllustrationStorage({ rootDirectory: root, expectedId: id })).toThrow(
        disabled,
      );
    },
  );
});
