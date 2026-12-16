import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, type Dirent } from "node:fs";
import { link, mkdir, open, readdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type PrivateReplayObject = Readonly<{
  key: string;
  version: string;
  byteLength: number;
  sha256: string;
}>;

type ObjectContent = Pick<PrivateReplayObject, "byteLength" | "sha256">;
type WriteOptions = ObjectContent & { signal?: AbortSignal };
type RangeOptions = { offset?: number; length?: number; signal?: AbortSignal };
type CleanupAuthority = (object: PrivateReplayObject) => boolean | Promise<boolean>;
type PurgeTarget = Omit<PrivateReplayObject, "version"> & { version: string | null };
type PurgeAuthority = (version: string | null) => boolean | Promise<boolean>;
type PurgeResult = "absent" | "deleted" | "conflict" | "denied" | "pending";

export interface PrivateReplayStorage {
  head(key: string, version?: string): Promise<PrivateReplayObject | null>;
  readPinned(reference: PrivateReplayObject, range?: RangeOptions): Promise<Readable>;
  createImmutable(
    key: string,
    source: AsyncIterable<Uint8Array>,
    options: WriteOptions,
  ): Promise<PrivateReplayObject>;
  deleteExact(reference: PrivateReplayObject, authorize: CleanupAuthority): Promise<boolean>;
  fenceMissing(key: string, authorize: () => boolean | Promise<boolean>): Promise<boolean>;
  purgeKey(
    target: PurgeTarget,
    authorize: PurgeAuthority,
    signal?: AbortSignal,
  ): Promise<PurgeResult>;
}

const digestPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const purgedPointer = "purged";
const headerLength = 64;
const streamBufferBytes = 64 * 1024;
const pendingMutations = new Map<string, Promise<void>>();

async function serializeMutation<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const previous = pendingMutations.get(directory);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  pendingMutations.set(directory, current);
  try {
    await previous;
    return await operation();
  } finally {
    if (pendingMutations.get(directory) === current) pendingMutations.delete(directory);
    release();
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function removeFile(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function removeDirectory(path: string): Promise<void> {
  try {
    await rmdir(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function installPointer(directory: string, marker: string): Promise<boolean> {
  try {
    // A key can be claimed only once, even across independent processes.
    await link(marker, join(directory, "current"));
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
    throw error;
  }
}

function sameContent(left: ObjectContent, right: ObjectContent): boolean {
  return left.byteLength === right.byteLength && left.sha256 === right.sha256;
}

function requireVersion(version: string): void {
  if (typeof version !== "string" || version.length !== 36 || !versionPattern.test(version)) {
    throw new Error("PRIVATE_REPLAY_INVALID_VERSION");
  }
}

function parseCandidate(entry: string) {
  const [version = "", pidText = "", lengthText = "", sha256 = "", extra] = entry.split(".");
  const pid = Number(pidText);
  const byteLength = Number(lengthText);
  if (
    extra !== undefined ||
    version.length !== 36 ||
    !versionPattern.test(version) ||
    !/^[1-9][0-9]{0,9}$/.test(pidText) ||
    pid > 2 ** 31 - 1 ||
    !/^(0|[1-9][0-9]{0,15})$/.test(lengthText) ||
    !Number.isSafeInteger(byteLength) ||
    sha256.length !== headerLength ||
    !digestPattern.test(sha256)
  ) {
    return null;
  }
  return { version, pid, byteLength, sha256 };
}

function writerExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // An inaccessible owner or a reused PID leaves cleanup pending.
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

async function readPointer(directory: string) {
  let entry: string;
  try {
    entry = await readFile(join(directory, "current"), "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (entry === purgedPointer) return purgedPointer;
  const candidate = parseCandidate(entry);
  if (candidate) return { entry, version: candidate.version, expected: candidate };
  if (entry.length === 36 && versionPattern.test(entry)) {
    return { entry, version: entry, expected: null };
  }
  throw new Error("PRIVATE_REPLAY_CORRUPT");
}

async function installFence(directory: string): Promise<boolean> {
  const marker = join(directory, `fence-${randomUUID()}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(marker, purgedPointer, { flag: "wx", mode: 0o600, flush: true });
    return await installPointer(directory, marker);
  } finally {
    await removeFile(marker);
  }
}

async function candidateFiles(path: string): Promise<Dirent[] | null> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function reconcileCandidates(
  directory: string,
  target: PurgeTarget,
  committedEntry: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  let accounted = true;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (
      entry.isFile() &&
      (entry.name === "current" ||
        (entry.name.length === 42 &&
          entry.name.startsWith("fence-") &&
          versionPattern.test(entry.name.slice(6))))
    ) {
      continue;
    }
    const path = join(directory, entry.name);
    if (entry.isDirectory() && entry.name === committedEntry) {
      const files = await candidateFiles(path);
      // The visible body already has an exact-version cleanup path; the marker has no media.
      if (files?.some((file) => !file.isFile() || file.name !== "version")) accounted = false;
      continue;
    }
    const candidate = entry.isDirectory() ? parseCandidate(entry.name) : null;
    if (!candidate || !sameContent(candidate, target) || !writerExited(candidate.pid)) {
      accounted = false;
      continue;
    }
    const files = await candidateFiles(path);
    if (!files) continue;
    if (files.some((file) => !file.isFile() || (file.name !== "body" && file.name !== "version"))) {
      accounted = false;
      continue;
    }
    for (const file of files) {
      signal?.throwIfAborted();
      await removeFile(join(path, file.name));
    }
    await removeDirectory(path);
  }
  return accounted;
}

export class LocalPrivateReplayStorage implements PrivateReplayStorage {
  private readonly root: string;
  private readonly maxObjectBytes: number;
  private readonly requireNamespace?: () => Promise<void>;

  constructor({
    rootDirectory,
    maxObjectBytes = 4 * 1024 ** 3,
    requireNamespace,
  }: {
    rootDirectory: string;
    maxObjectBytes?: number;
    requireNamespace?: () => Promise<void>;
  }) {
    const { APP_ENV, NODE_ENV } = process.env;
    if (
      [APP_ENV, NODE_ENV].some(
        (env) => env !== undefined && env !== "development" && env !== "test",
      )
    ) {
      throw new Error("PRIVATE_REPLAY_SANDBOX_DISABLED");
    }
    if (
      !isAbsolute(rootDirectory) ||
      !Number.isSafeInteger(maxObjectBytes) ||
      maxObjectBytes < 1 ||
      maxObjectBytes > Number.MAX_SAFE_INTEGER - headerLength
    ) {
      throw new Error("PRIVATE_REPLAY_INVALID_SANDBOX");
    }
    this.root = resolve(rootDirectory);
    this.maxObjectBytes = maxObjectBytes;
    this.requireNamespace = requireNamespace;
  }

  private directory(key: string): string {
    if (
      key.length === 0 ||
      key.length > 1024 ||
      /[^A-Za-z0-9_./-]/.test(key) ||
      key.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new Error("PRIVATE_REPLAY_INVALID_KEY");
    }
    return join(this.root, createHash("sha256").update(key).digest("hex"));
  }

  private async openVersion(
    key: string,
    directory: string,
    version?: string,
  ): Promise<{ object: PrivateReplayObject; file: FileHandle } | null> {
    if (version !== undefined) requireVersion(version);
    const current = await readPointer(directory);
    if (
      !current ||
      current === purgedPointer ||
      (version !== undefined && current.version !== version)
    ) {
      return null;
    }
    let file: FileHandle;
    try {
      file = await open(join(directory, current.entry, "body"), "r");
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    try {
      const header = Buffer.alloc(headerLength);
      const { bytesRead } = await file.read(header, 0, headerLength, 0);
      const stats = await file.stat();
      const sha256 = header.toString("latin1");
      const byteLength = stats.size - headerLength;
      const object = { key, version: current.version, sha256, byteLength };
      if (
        bytesRead !== headerLength ||
        !digestPattern.test(sha256) ||
        !stats.isFile() ||
        !Number.isSafeInteger(byteLength) ||
        byteLength < 0 ||
        byteLength > this.maxObjectBytes ||
        (current.expected && !sameContent(current.expected, object))
      ) {
        throw new Error("PRIVATE_REPLAY_CORRUPT");
      }
      return { object, file };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async head(key: string, version?: string): Promise<PrivateReplayObject | null> {
    const opened = await this.openVersion(key, this.directory(key), version);
    if (!opened) return null;
    await opened.file.close();
    return opened.object;
  }

  async readPinned(
    reference: PrivateReplayObject,
    { offset = 0, length, signal }: RangeOptions = {},
  ): Promise<Readable> {
    signal?.throwIfAborted();
    requireVersion(reference.version);
    if (this.requireNamespace) await this.requireNamespace();
    const opened = await this.openVersion(
      reference.key,
      this.directory(reference.key),
      reference.version,
    );
    if (!opened) throw new Error("PRIVATE_REPLAY_VERSION_MISSING");
    const { object, file } = opened;
    try {
      if (this.requireNamespace) await this.requireNamespace();
      signal?.throwIfAborted();
      if (!sameContent(object, reference)) throw new Error("PRIVATE_REPLAY_REFERENCE_MISMATCH");
      const count = length ?? object.byteLength - offset;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > object.byteLength ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count > object.byteLength - offset
      ) {
        throw new Error("PRIVATE_REPLAY_INVALID_RANGE");
      }
      if (count === 0) {
        await file.close();
        return Readable.from([]);
      }
      const start = headerLength + offset;
      return file.createReadStream({
        start,
        end: start + count - 1,
        highWaterMark: streamBufferBytes,
        signal,
      });
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async createImmutable(
    key: string,
    source: AsyncIterable<Uint8Array>,
    { byteLength, sha256, signal }: WriteOptions,
  ): Promise<PrivateReplayObject> {
    const directory = this.directory(key);
    if (
      sha256.length !== headerLength ||
      !digestPattern.test(sha256) ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      byteLength > this.maxObjectBytes
    ) {
      throw new Error("PRIVATE_REPLAY_INVALID_CONTENT");
    }
    signal?.throwIfAborted();
    const object = { key, version: randomUUID(), byteLength, sha256 };
    // The entry is the durable registration, created before opening any body.
    const entry = `${object.version}.${process.pid}.${byteLength}.${sha256}`;
    const candidate = join(directory, entry);
    const body = join(candidate, "body");
    const marker = join(candidate, "version");
    if (this.requireNamespace) await this.requireNamespace();
    signal?.throwIfAborted();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await mkdir(candidate, { mode: 0o700 });
    try {
      if (this.requireNamespace) await this.requireNamespace();
      signal?.throwIfAborted();
      // Check after registration so a concurrent purge sees every admitted writer.
      if ((await readPointer(directory)) !== null && !(await this.head(key))) {
        throw new Error("PRIVATE_REPLAY_KEY_CONFLICT");
      }
    } catch (error) {
      await removeDirectory(candidate);
      throw error;
    }
    let committed = false;
    const output = createWriteStream(body, {
      flags: "wx",
      mode: 0o600,
      highWaterMark: streamBufferBytes,
      flush: true,
    });
    const closed = new Promise<void>((resolve) => output.once("close", resolve));
    try {
      await pipeline(
        source,
        async function* (chunks: AsyncIterable<Uint8Array>) {
          const hash = createHash("sha256");
          let written = 0;
          yield Buffer.from(sha256, "ascii");
          for await (const chunk of chunks) {
            if (!(chunk instanceof Uint8Array) || chunk.byteLength > byteLength - written) {
              throw new Error("PRIVATE_REPLAY_CONTENT_MISMATCH");
            }
            for (let offset = 0; offset < chunk.byteLength; offset += streamBufferBytes) {
              const snapshot = Buffer.from(chunk.subarray(offset, offset + streamBufferBytes));
              hash.update(snapshot);
              written += snapshot.byteLength;
              yield snapshot;
            }
          }
          if (written !== byteLength || hash.digest("hex") !== sha256) {
            throw new Error("PRIVATE_REPLAY_CONTENT_MISMATCH");
          }
        },
        output,
        { signal },
      );
      await closed;
      if (this.requireNamespace) await this.requireNamespace();
      await writeFile(marker, entry, { flag: "wx", mode: 0o600, flush: true });
      return await serializeMutation(directory, async () => {
        if (this.requireNamespace) await this.requireNamespace();
        signal?.throwIfAborted();
        committed = await installPointer(directory, marker);
        const existing = committed ? object : await this.head(key);
        if (this.requireNamespace) {
          await this.requireNamespace();
          signal?.throwIfAborted();
        }
        if (existing && sameContent(existing, object)) return existing;
        throw new Error("PRIVATE_REPLAY_KEY_CONFLICT");
      });
    } finally {
      // Pipeline can reject during asynchronous open, before Windows releases the file.
      output.destroy();
      await closed;
      await removeFile(marker);
      if (!committed) {
        await removeFile(body);
        await rmdir(candidate);
      }
    }
  }

  async deleteExact(reference: PrivateReplayObject, authorize: CleanupAuthority): Promise<boolean> {
    requireVersion(reference.version);
    const directory = this.directory(reference.key);
    return serializeMutation(directory, async () => {
      const object = await this.head(reference.key, reference.version);
      if (!object || !sameContent(object, reference)) return false;
      const pointer = await readPointer(directory);
      if (!pointer || pointer === purgedPointer || pointer.version !== object.version) return false;
      const body = join(directory, pointer.entry, "body");
      if ((await authorize(object)) !== true) return false;
      return removeFile(body);
    });
  }

  async fenceMissing(key: string, authorize: () => boolean | Promise<boolean>): Promise<boolean> {
    const directory = this.directory(key);
    return serializeMutation(directory, async () => {
      if ((await this.head(key)) || (await authorize()) !== true) return false;
      if (await installFence(directory)) return true;
      return (await this.head(key)) === null;
    });
  }

  async purgeKey(
    target: PurgeTarget,
    authorize: PurgeAuthority,
    signal?: AbortSignal,
  ): Promise<PurgeResult> {
    const directory = this.directory(target.key);
    if (target.version !== null) requireVersion(target.version);
    if (
      target.sha256.length !== headerLength ||
      !digestPattern.test(target.sha256) ||
      !Number.isSafeInteger(target.byteLength) ||
      target.byteLength < 0 ||
      target.byteLength > this.maxObjectBytes
    ) {
      throw new Error("PRIVATE_REPLAY_INVALID_CONTENT");
    }
    return serializeMutation(directory, async () => {
      if (this.requireNamespace) await this.requireNamespace();
      signal?.throwIfAborted();
      const pointer = await readPointer(directory);
      const committed = pointer === purgedPointer ? null : pointer;
      if (committed && target.version !== null && committed.version !== target.version) {
        return "conflict";
      }
      const visible = committed ? await this.head(target.key, committed.version) : null;
      if (
        (visible && !sameContent(visible, target)) ||
        (committed?.expected && !sameContent(committed.expected, target))
      ) {
        return "conflict";
      }
      signal?.throwIfAborted();
      const allowed = await authorize(visible?.version ?? target.version);
      signal?.throwIfAborted();
      if (allowed !== true) return "denied";
      if (this.requireNamespace) {
        await this.requireNamespace();
        signal?.throwIfAborted();
      }
      // A writer that wins pointer installation must be observed and authorized on a fresh pass.
      if (pointer === null && !(await installFence(directory))) return "pending";
      signal?.throwIfAborted();
      const deleted =
        visible && committed && (await removeFile(join(directory, committed.entry, "body")));
      const accounted = await reconcileCandidates(directory, target, committed?.entry, signal);
      if (this.requireNamespace) await this.requireNamespace();
      signal?.throwIfAborted();
      if (!accounted) return "pending";
      return deleted ? "deleted" : "absent";
    });
  }
}
