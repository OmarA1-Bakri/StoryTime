import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, link, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  chapterCaptureManifestSchema,
  type ChapterCaptureManifest,
} from "../../../../../packages/validators/src/chapterCapture";
import { CHAPTER_SEGMENT_MAX_BYTES } from "../../jobs/chapterSegment";
import { chapterCaptureBasename, type ChapterCaptureLocator } from "./ChapterCaptureSource";

export type ChapterCaptureClosureTarget = ChapterCaptureLocator &
  Readonly<{
    kind: "capture";
    familyId: string;
    chapterId: string;
    recordingId: string;
    segmentId: string;
    key: string;
    sha256: string;
    byteLength: number;
  }>;

export type ChapterCaptureClosureOutcome =
  "deleted" | "absent" | "retryable" | "conflict" | "lease_lost";

export type ChapterCaptureProbeTarget = Omit<ChapterCaptureClosureTarget, "kind" | "sha256"> &
  Readonly<{ kind: "capture_probe"; sha256: string | null }>;

export type ChapterCaptureProbeOutcome =
  { status: "provider_final"; sha256: string } | { status: "provider_pending" };

type Options = Readonly<{
  rootDirectory: string;
  producerStateDirectory: string;
  environment: ChapterCaptureLocator["environment"];
}>;
type FileProof = { identity: string; sha256: string };
type Finality = {
  version: 1;
  binding: string;
  spool: string;
  writerClaim: string;
  body: FileProof;
  manifest: FileProof;
};

const maxMetadataBytes = 8192;
const opaque = /^[A-Za-z0-9_.~-]{1,256}$/;
const sha256 = /^[a-f0-9]{64}$/;

function digest(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function exists(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

class CaptureConflict extends Error {
  constructor() {
    super("chapter_capture_closure_conflict");
  }
}

function directoryIdentity(stat: BigIntStats): string {
  if (stat.ino === 0n) throw new CaptureConflict();
  return `${stat.dev}:${stat.ino}`;
}

function fileIdentity(stat: BigIntStats): string {
  if (!stat.isFile() || stat.nlink !== 1n) throw new CaptureConflict();
  return `${directoryIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function assertSandbox(environment: unknown): void {
  const { APP_ENV, NODE_ENV } = process.env;
  if (
    !(
      (environment === "dev" && APP_ENV === "development") ||
      (environment === "test" && APP_ENV === "test")
    ) ||
    (NODE_ENV !== "development" && NODE_ENV !== "test")
  ) {
    throw new Error("chapter_capture_closure_sandbox_disabled");
  }
}

async function directory(path: string): Promise<string> {
  const stat = await lstat(path, { bigint: true });
  const canonical = await realpath(path);
  const normalized = resolve(path);
  const samePath =
    process.platform === "win32"
      ? canonical.toLowerCase() === normalized.toLowerCase()
      : canonical === normalized;
  if (!stat.isDirectory() || !samePath) throw new CaptureConflict();
  return directoryIdentity(stat);
}

async function optionalDirectory(path: string): Promise<string | null> {
  try {
    return await directory(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

function overlaps(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
}

async function spoolPaths(options: Options, locator: ChapterCaptureLocator) {
  assertSandbox(options.environment);
  if (locator.environment !== options.environment) throw new CaptureConflict();
  const root = options.rootDirectory;
  const stateRoot = options.producerStateDirectory;
  if (
    !isAbsolute(root) ||
    !isAbsolute(stateRoot) ||
    overlaps(root, stateRoot) ||
    overlaps(stateRoot, root)
  ) {
    throw new CaptureConflict();
  }
  const basename = chapterCaptureBasename(locator);
  const [spoolIdentity, stateIdentity] = await Promise.all([directory(root), directory(stateRoot)]);
  const state = join(stateRoot, basename);
  return {
    body: join(root, basename + ".body"),
    manifest: join(root, basename + ".json"),
    finality: join(state, "finality.json"),
    writerClaim: join(root, "." + basename + ".producer"),
    state,
    spoolIdentity,
    async verifyRoots() {
      if (
        (await directory(root)) !== spoolIdentity ||
        (await directory(stateRoot)) !== stateIdentity
      )
        throw new CaptureConflict();
    },
  };
}

function targetBinding(target: ChapterCaptureClosureTarget): string {
  const ids = [
    target.familyId,
    target.chapterId,
    target.recordingId,
    target.segmentId,
    target.egressId,
  ];
  if (
    target.kind !== "capture" ||
    ids.some((id) => typeof id !== "string" || !opaque.test(id)) ||
    typeof target.key !== "string" ||
    !/^[A-Za-z0-9_./-]{1,1024}$/.test(target.key) ||
    target.key.split("/").some((part) => part === "" || part === "." || part === "..") ||
    typeof target.sha256 !== "string" ||
    !sha256.test(target.sha256) ||
    !Number.isSafeInteger(target.byteLength) ||
    target.byteLength < 1 ||
    target.byteLength > CHAPTER_SEGMENT_MAX_BYTES
  ) {
    throw new CaptureConflict();
  }
  return digest(
    JSON.stringify([target.environment, ...ids, target.key, target.sha256, target.byteLength]),
  );
}

function manifestTarget(manifest: ChapterCaptureManifest): ChapterCaptureClosureTarget {
  return {
    kind: "capture",
    environment: manifest.environment,
    familyId: manifest.familyId,
    chapterId: manifest.chapterId,
    recordingId: manifest.recordingId,
    segmentId: manifest.segmentId,
    egressId: manifest.egressId,
    key: manifest.objectKey,
    sha256: manifest.expectation.sha256,
    byteLength: manifest.expectation.sizeBytes,
  };
}

async function observe(path: string): Promise<string | null> {
  try {
    return fileIdentity(await lstat(path, { bigint: true }));
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function readVerified(
  path: string,
  limit: number,
  signal: AbortSignal,
  collect: boolean,
): Promise<(FileProof & { data: Buffer; bytes: number }) | null> {
  signal.throwIfAborted();
  const identity = await observe(path);
  if (!identity) return null;
  const file = await open(path, "r");
  try {
    const stat = await file.stat({ bigint: true });
    if (fileIdentity(stat) !== identity || stat.size <= 0n || stat.size > BigInt(limit))
      throw new CaptureConflict();
    const hash = createHash("sha256");
    const data = Buffer.alloc(collect ? Number(stat.size) : 0);
    const chunk = Buffer.alloc(Math.min(limit + 1, 64 * 1024));
    let bytes = 0;
    while (bytes <= limit) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        chunk,
        0,
        Math.min(chunk.length, limit + 1 - bytes),
        bytes,
      );
      if (!bytesRead) break;
      hash.update(chunk.subarray(0, bytesRead));
      if (collect) chunk.copy(data, bytes, 0, bytesRead);
      bytes += bytesRead;
    }
    if (BigInt(bytes) !== stat.size || (await observe(path)) !== identity)
      throw new CaptureConflict();
    return { identity, data, sha256: hash.digest("hex"), bytes };
  } finally {
    await file.close();
  }
}

async function writeExclusive(path: string, data: string | Uint8Array): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function publishExclusive(path: string, data: string): Promise<boolean> {
  const temporary = path + "." + randomUUID() + ".pending";
  await writeExclusive(temporary, data);
  try {
    try {
      await link(temporary, path);
      return true;
    } catch (error) {
      if (exists(error)) return false;
      throw error;
    }
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
  }
}

function parseMetadata(data: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
  } catch {
    throw new CaptureConflict();
  }
}

function isFileProof(value: unknown): value is FileProof {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 2 &&
    "identity" in value &&
    typeof value.identity === "string" &&
    /^\d+:\d+:\d+:-?\d+:-?\d+$/.test(value.identity) &&
    "sha256" in value &&
    typeof value.sha256 === "string" &&
    sha256.test(value.sha256)
  );
}

function parseFinality(value: unknown): Finality {
  if (
    typeof value !== "object" ||
    value === null ||
    Object.keys(value).length !== 6 ||
    !("version" in value) ||
    value.version !== 1 ||
    !("binding" in value) ||
    typeof value.binding !== "string" ||
    !("spool" in value) ||
    typeof value.spool !== "string" ||
    !("writerClaim" in value) ||
    typeof value.writerClaim !== "string" ||
    !("body" in value) ||
    !isFileProof(value.body) ||
    !("manifest" in value) ||
    !isFileProof(value.manifest)
  ) {
    throw new CaptureConflict();
  }
  return {
    version: 1,
    binding: value.binding,
    spool: value.spool,
    writerClaim: value.writerClaim,
    body: value.body,
    manifest: value.manifest,
  };
}

async function loadFinality(options: Options, locator: ChapterCaptureLocator, signal: AbortSignal) {
  const paths = await spoolPaths(options, locator);
  const stateIdentity = await directory(paths.state);
  const seal = await readVerified(paths.finality, maxMetadataBytes, signal, true);
  if (!seal) return null;
  const finality = parseFinality(parseMetadata(seal.data));
  if (finality.spool !== paths.spoolIdentity) throw new CaptureConflict();

  return {
    paths,
    finality,
    intent: join(paths.state, "purging-" + seal.sha256),
    async verifyFence() {
      await paths.verifyRoots();
      if (
        (await directory(paths.state)) !== stateIdentity ||
        (await directory(paths.writerClaim)) !== finality.writerClaim ||
        (await observe(paths.finality)) !== seal.identity
      ) {
        throw new CaptureConflict();
      }
    },
  };
}

async function readFinalizedFiles(
  paths: Awaited<ReturnType<typeof spoolPaths>>,
  finality: Finality,
  byteLength: number,
  signal: AbortSignal,
) {
  const body = await readVerified(paths.body, byteLength, signal, false);
  const manifest = await readVerified(paths.manifest, maxMetadataBytes, signal, true);
  const parsed = manifest && chapterCaptureManifestSchema.safeParse(parseMetadata(manifest.data));
  if (
    (body &&
      (body.bytes !== byteLength ||
        body.identity !== finality.body.identity ||
        body.sha256 !== finality.body.sha256)) ||
    (manifest &&
      (manifest.identity !== finality.manifest.identity ||
        manifest.sha256 !== finality.manifest.sha256 ||
        !parsed?.success ||
        targetBinding(manifestTarget(parsed.data)) !== finality.binding))
  ) {
    throw new CaptureConflict();
  }
  return { body, manifest };
}

/** The sole writer protocol for new synthetic spool entries. */
export class LocalChapterCaptureProducer {
  constructor(private readonly options: Options) {
    assertSandbox(options.environment);
  }

  async publish(
    input: ChapterCaptureManifest,
    loadBody: () => Promise<Uint8Array>,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const manifest = chapterCaptureManifestSchema.parse(input);
    const paths = await spoolPaths(this.options, manifest);
    const bodyHash = manifest.expectation.sha256;
    const manifestText = JSON.stringify(manifest);
    if (Buffer.byteLength(manifestText) > maxMetadataBytes) throw new CaptureConflict();

    // The exclusive claim is permanent, including across producer failure and process restart.
    await mkdir(paths.writerClaim, { mode: 0o700 });
    const writerClaim = await directory(paths.writerClaim);
    await mkdir(paths.state, { mode: 0o700 });
    const bytes = await loadBody();
    signal.throwIfAborted();
    if (bytes.byteLength !== manifest.expectation.sizeBytes) throw new CaptureConflict();
    const body = Buffer.from(bytes);
    if (digest(body) !== bodyHash) throw new CaptureConflict();
    await paths.verifyRoots();
    if ((await observe(paths.body)) || (await observe(paths.manifest))) throw new CaptureConflict();
    await writeExclusive(paths.body, body);
    if (!(await publishExclusive(paths.manifest, manifestText))) throw new CaptureConflict();
    signal.throwIfAborted();
    const bodyIdentity = await observe(paths.body);
    const manifestIdentity = await observe(paths.manifest);
    if (!bodyIdentity || !manifestIdentity) throw new CaptureConflict();
    const finality: Finality = {
      version: 1,
      binding: targetBinding(manifestTarget(manifest)),
      spool: paths.spoolIdentity,
      writerClaim,
      body: { identity: bodyIdentity, sha256: bodyHash },
      manifest: { identity: manifestIdentity, sha256: digest(manifestText) },
    };
    const pendingFinality = paths.finality + ".pending";
    await writeExclusive(pendingFinality, JSON.stringify(finality));
    // The private claim directory has one producer. Publishing by rename is atomic.
    await rename(pendingFinality, paths.finality);
  }
}

/** Inspects or purges an independently bound synthetic spool entry. */
export class LocalChapterCaptureClosure {
  constructor(private readonly options: Options) {
    assertSandbox(options.environment);
  }

  async inspectExact(
    target: ChapterCaptureProbeTarget,
    signal: AbortSignal,
  ): Promise<ChapterCaptureProbeOutcome> {
    const pending = { status: "provider_pending" } as const;
    try {
      signal.throwIfAborted();
      if (target.kind !== "capture_probe") return pending;
      const evidence = await loadFinality(this.options, target, signal);
      if (!evidence) return pending;
      const { paths, finality, intent, verifyFence } = evidence;
      const digest = finality.body.sha256;
      if (
        (target.sha256 !== null && target.sha256 !== digest) ||
        targetBinding({ ...target, kind: "capture", sha256: digest }) !== finality.binding
      ) {
        return pending;
      }

      await verifyFence();
      const { body, manifest } = await readFinalizedFiles(
        paths,
        finality,
        target.byteLength,
        signal,
      );
      // A missing member is evidence only when an earlier authorized close verified the pair.
      const intentIdentity = body && manifest ? null : await optionalDirectory(intent);
      if ((!body || !manifest) && !intentIdentity) return pending;
      await verifyFence();
      if (
        (await observe(paths.body)) !== (body?.identity ?? null) ||
        (await observe(paths.manifest)) !== (manifest?.identity ?? null) ||
        (intentIdentity && (await directory(intent)) !== intentIdentity)
      ) {
        return pending;
      }
      signal.throwIfAborted();
      return { status: "provider_final", sha256: digest };
    } catch {
      return pending;
    }
  }

  async closeExact(
    target: ChapterCaptureClosureTarget,
    authorize: () => Promise<boolean>,
    signal: AbortSignal,
  ): Promise<ChapterCaptureClosureOutcome> {
    let denied = false;
    const freshAuthorization = async () => {
      signal.throwIfAborted();
      denied = (await authorize()) !== true;
      signal.throwIfAborted();
      return !denied;
    };

    try {
      const binding = targetBinding(target);
      const evidence = await loadFinality(this.options, target, signal);
      if (!evidence) return "retryable";
      const { paths, finality, intent, verifyFence } = evidence;
      if (finality.binding !== binding || finality.body.sha256 !== target.sha256) {
        return "conflict";
      }

      if (!(await freshAuthorization())) return "lease_lost";
      await verifyFence();
      const { body, manifest } = await readFinalizedFiles(
        paths,
        finality,
        target.byteLength,
        signal,
      );
      let intentIdentity = await optionalDirectory(intent);
      if (!intentIdentity) {
        // Missing bytes alone cannot create deletion evidence. A prior authorized attempt can.
        if (!body || !manifest) return "retryable";
        if (!(await freshAuthorization())) return "lease_lost";
        await verifyFence();
        if (
          (await observe(paths.body)) !== body.identity ||
          (await observe(paths.manifest)) !== manifest.identity
        )
          return "retryable";
        await mkdir(intent, { mode: 0o700 }).catch((error: unknown) => {
          if (!exists(error)) throw error;
        });
        intentIdentity = await directory(intent);
      }

      let removed = false;
      for (const [path, proof] of [
        [paths.body, body],
        [paths.manifest, manifest],
      ] as const) {
        if (!proof) continue;
        if (!(await freshAuthorization())) return "lease_lost";
        await verifyFence();
        if ((await directory(intent)) !== intentIdentity) return "retryable";
        const current = await observe(path);
        if (!current) continue;
        if (current !== proof.identity) return "conflict";
        try {
          await unlink(path);
          removed = true;
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
      if (!(await freshAuthorization())) return "lease_lost";
      await verifyFence();
      if (
        (await directory(intent)) !== intentIdentity ||
        (await observe(paths.body)) ||
        (await observe(paths.manifest))
      ) {
        return "conflict";
      }
      return removed ? "deleted" : "absent";
    } catch (error) {
      if (denied || signal.aborted) return "lease_lost";
      return error instanceof CaptureConflict ? "conflict" : "retryable";
    }
  }
}
