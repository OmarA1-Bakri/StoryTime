import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { LocalPrivateReplayStorage, type PrivateReplayStorage } from "./PrivateReplayStorage";

const markerName = ".storytime-illustration-store-v1";
const generationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const generationLength = 36;
const maxMarkerBytes = 256;
const illustrationMaxBytes = 4 * 1024 * 1024;
const illustrationKeyPattern = /^private\/illustrations\/v1\/[a-f0-9]{64}\.webp(?![\s\S])/u;

type IllustrationStorage = Pick<
  PrivateReplayStorage,
  "createImmutable" | "readPinned" | "purgeKey"
>;

function unavailable(): Error {
  return new Error("PRIVATE_ILLUSTRATION_STORE_IDENTITY_UNAVAILABLE");
}

function sandboxRoot(rootDirectory: string): string {
  const { APP_ENV, NODE_ENV } = process.env;
  if (
    (APP_ENV !== "development" && APP_ENV !== "test") ||
    (NODE_ENV !== "development" && NODE_ENV !== "test")
  ) {
    throw new Error("PRIVATE_ILLUSTRATION_STORE_SANDBOX_DISABLED");
  }
  if (typeof rootDirectory !== "string" || !isAbsolute(rootDirectory)) throw unavailable();
  return resolve(rootDirectory);
}

function isGeneration(value: unknown): value is string {
  return (
    typeof value === "string" && value.length === generationLength && generationPattern.test(value)
  );
}

function fileIdentity(stats: BigIntStats): string {
  if (stats.ino === 0n) throw unavailable();
  return `${stats.dev}:${stats.ino}`;
}

async function rootIdentity(root: string): Promise<string> {
  const stats = await lstat(root, { bigint: true });
  if (!stats.isDirectory()) throw unavailable();
  return fileIdentity(stats);
}

function markerBytes(generation: string, directory: string, file: string): Buffer {
  return Buffer.from(`${generation}\n${directory}\n${file}\n`, "ascii");
}

async function readGeneration(root: string): Promise<string> {
  const directory = await rootIdentity(root);
  const path = join(root, markerName);
  const atPath = await lstat(path, { bigint: true });
  if (!atPath.isFile()) throw unavailable();
  const file = await open(path, "r");
  try {
    const opened = await file.stat({ bigint: true });
    const identity = fileIdentity(opened);
    if (!opened.isFile() || identity !== fileIdentity(atPath)) throw unavailable();
    const buffer = Buffer.alloc(maxMarkerBytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    const generation = bytes.subarray(0, generationLength).toString("latin1");
    const current = await lstat(path, { bigint: true });
    if (
      !isGeneration(generation) ||
      !bytes.equals(markerBytes(generation, directory, identity)) ||
      !current.isFile() ||
      current.size !== BigInt(bytesRead) ||
      fileIdentity(current) !== identity ||
      (await rootIdentity(root)) !== directory
    ) {
      throw unavailable();
    }
    return generation;
  } finally {
    await file.close();
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Explicit, idempotent provisioning. The expected ID is configured separately on consumers. */
export async function provisionLocalIllustrationStore(rootDirectory: string): Promise<string> {
  const root = sandboxRoot(rootDirectory);
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const directory = await rootIdentity(root);
    const path = join(root, markerName);
    try {
      await lstat(path);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      const generation = randomUUID();
      const candidate = join(root, `${markerName}.${generation}`);
      const file = await open(candidate, "wx", 0o600);
      try {
        try {
          const identity = fileIdentity(await file.stat({ bigint: true }));
          await file.writeFile(markerBytes(generation, directory, identity));
          await file.sync();
        } finally {
          await file.close();
        }
        if ((await rootIdentity(root)) !== directory) throw unavailable();
        // Publish the complete marker exactly once, including between independent processes.
        await link(candidate, path).catch((error: unknown) => {
          if (!hasCode(error, "EEXIST")) throw error;
        });
      } finally {
        await unlink(candidate);
      }
    }
    return await readGeneration(root);
  } catch {
    throw unavailable();
  }
}

export async function verifyLocalIllustrationStore(
  rootDirectory: string,
  expectedId: string,
): Promise<void> {
  const root = sandboxRoot(rootDirectory);
  try {
    if (!isGeneration(expectedId) || (await readGeneration(root)) !== expectedId) {
      throw unavailable();
    }
  } catch {
    throw unavailable();
  }
}

function requireIllustrationKey(key: string): void {
  if (!illustrationKeyPattern.test(key)) throw new Error("PRIVATE_ILLUSTRATION_INVALID_KEY");
}

export function createLocalIllustrationStorage({
  rootDirectory,
  expectedId,
}: {
  rootDirectory: string;
  expectedId: string;
}): IllustrationStorage {
  const root = sandboxRoot(rootDirectory);
  const storage = new LocalPrivateReplayStorage({
    rootDirectory: root,
    maxObjectBytes: illustrationMaxBytes,
    requireNamespace: () => verifyLocalIllustrationStore(root, expectedId),
  });
  return {
    async createImmutable(key, source, options) {
      requireIllustrationKey(key);
      return storage.createImmutable(key, source, options);
    },
    async readPinned(reference, options) {
      requireIllustrationKey(reference.key);
      return storage.readPinned(reference, options);
    },
    async purgeKey(target, authorize, signal) {
      requireIllustrationKey(target.key);
      return storage.purgeKey(target, authorize, signal);
    },
  };
}
