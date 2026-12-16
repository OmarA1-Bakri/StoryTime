import { createHash } from "node:crypto";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import { CHAPTER_SEGMENT_MAX_BYTES } from "../../jobs/chapterSegment";

export type ChapterCaptureLocator = Readonly<{
  environment: "dev" | "test";
  egressId: string;
}>;

export interface ChapterCaptureSource {
  loadManifest(locator: ChapterCaptureLocator, signal: AbortSignal): Promise<unknown>;
  /** Returns an owned, abortable stream. Its caller waits for close on every path. */
  openBody(
    locator: ChapterCaptureLocator,
    expectedBytes: number,
    signal: AbortSignal,
  ): Promise<Readable | null>;
}

const MAX_MANIFEST_BYTES = 8192;

export function captureSandboxAllowed(environment: unknown): boolean {
  if (environment !== "dev" && environment !== "test") return false;
  const { APP_ENV, NODE_ENV } = process.env;
  return [APP_ENV, NODE_ENV].every(
    (value) => value === undefined || value === "development" || value === "test",
  );
}

export function chapterCaptureBasename({ environment, egressId }: ChapterCaptureLocator): string {
  if (
    !captureSandboxAllowed(environment) ||
    typeof egressId !== "string" ||
    !/^[A-Za-z0-9_.~-]{1,256}$/.test(egressId)
  ) {
    throw new Error("chapter_capture_invalid_locator");
  }
  return createHash("sha256")
    .update(JSON.stringify([environment, egressId]))
    .digest("hex");
}

/** An operator-controlled synthetic spool, with independent manifests and separate raw bytes. */
export class LocalChapterCaptureSource implements ChapterCaptureSource {
  private readonly root: string;
  private readonly environment: ChapterCaptureLocator["environment"];

  constructor({
    rootDirectory,
    environment,
  }: {
    rootDirectory: string;
    environment: ChapterCaptureLocator["environment"];
  }) {
    if (!captureSandboxAllowed(environment) || !isAbsolute(rootDirectory)) {
      throw new Error("chapter_capture_sandbox_disabled");
    }
    this.root = rootDirectory;
    this.environment = environment;
  }

  async loadManifest(locator: ChapterCaptureLocator, signal: AbortSignal): Promise<unknown> {
    const file = await this.openFile(locator, "json", signal);
    if (!file) return null;
    try {
      const data = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
      let total = 0;
      while (total < data.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(data, total, data.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > MAX_MANIFEST_BYTES) throw new Error("chapter_capture_manifest_invalid");
      if (total === 0) throw new Error("chapter_capture_manifest_invalid");
      try {
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, total)),
        );
      } catch {
        throw new Error("chapter_capture_manifest_invalid");
      }
    } finally {
      await file.close();
    }
  }

  async openBody(
    locator: ChapterCaptureLocator,
    expectedBytes: number,
    signal: AbortSignal,
  ): Promise<Readable | null> {
    if (
      !Number.isSafeInteger(expectedBytes) ||
      expectedBytes < 1 ||
      expectedBytes > CHAPTER_SEGMENT_MAX_BYTES
    ) {
      throw new Error("chapter_capture_size_mismatch");
    }
    const file = await this.openFile(locator, "body", signal);
    if (!file) return null;
    try {
      if ((await file.stat()).size !== expectedBytes)
        throw new Error("chapter_capture_size_mismatch");
      signal.throwIfAborted();
      // An extra byte detects growth after stat without reading an unbounded file.
      return file.createReadStream({
        start: 0,
        end: expectedBytes,
        highWaterMark: 64 * 1024,
        signal,
      });
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  private async openFile(
    locator: ChapterCaptureLocator,
    extension: "json" | "body",
    signal: AbortSignal,
  ): Promise<FileHandle | null> {
    signal.throwIfAborted();
    if (locator.environment !== this.environment)
      throw new Error("chapter_capture_invalid_locator");
    const filename = join(this.root, chapterCaptureBasename(locator) + "." + extension);
    try {
      const root = await lstat(this.root);
      const before = await lstat(filename);
      if (!root.isDirectory() || !before.isFile()) throw new Error("chapter_capture_invalid_file");
      const file = await open(filename, "r");
      try {
        const current = await file.stat();
        if (!current.isFile() || current.ino !== before.ino || current.dev !== before.dev) {
          throw new Error("chapter_capture_invalid_file");
        }
        signal.throwIfAborted();
        return file;
      } catch (error) {
        await file.close();
        throw error;
      }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }
}
