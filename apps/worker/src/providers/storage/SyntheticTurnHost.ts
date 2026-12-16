import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import { z } from "zod";
import {
  chapterTurnProcessingResponses,
  type ChapterTurnSeal,
} from "../../../../../packages/validators/src/chapterTurnProcessing";
import { verifyChapterSegment } from "../../jobs/chapterSegment";
import { extractChapterTurnClip } from "../../jobs/chapterTurnClip";
import type { ChapterTurnSourceResolver } from "../../jobs/chapterTurnProcessing";

const sealSchema = chapterTurnProcessingResponses.claim.shape.job.unwrap().innerType().shape.seal;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const manifest = z
  .object({
    version: z.literal(1),
    environment: z.enum(["development", "test"]),
    directory: z.string(),
    sealHash: digest,
    firstSampleAtMs: z.number().int().safe().nonnegative(),
    sampleRate: z.number().int().min(8000).max(48000),
    sampleCount: z
      .number()
      .int()
      .positive()
      .max(48000 * 60),
    sha256: digest,
  })
  .strict();
const audioName = "submitted.wav";
const markerName = "synthetic-turn-v1.json";

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("synthetic_turn_unavailable");
}

function environment() {
  const { NODE_ENV, APP_ENV } = process.env;
  requireValid((NODE_ENV === "test" || NODE_ENV === "development") && APP_ENV === NODE_ENV);
  return NODE_ENV;
}

function hash(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

// The shared strict schema rebuilds both objects in schema order.
function sealHash(seal: ChapterTurnSeal) {
  const parsed = sealSchema.parse(seal);
  requireValid(
    parsed.track.environment === environment() && parsed.endMs < Number.MAX_SAFE_INTEGER,
  );
  return hash(JSON.stringify(parsed));
}

function identity(stats: BigIntStats) {
  requireValid(stats.ino !== 0n);
  return `${stats.dev}:${stats.ino}`;
}

async function directory(root: string) {
  environment();
  requireValid(
    isAbsolute(root) &&
      root === resolve(root) &&
      root !== parse(root).root &&
      !root.startsWith("\\\\"),
  );
  const stats = await lstat(root, { bigint: true });
  requireValid(stats.isDirectory() && (await realpath(root)) === root);
  return identity(stats);
}

function fileStamp(stats: BigIntStats, size: number) {
  requireValid(stats.isFile() && stats.nlink === 1n && stats.size === BigInt(size));
  return `${identity(stats)}:${stats.ctimeNs}:${stats.mtimeNs}`;
}

async function stamp(path: string, size: number) {
  return fileStamp(await lstat(path, { bigint: true }), size);
}

async function readExact(path: string, bytes: Buffer, expected: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  requireValid((await stamp(path, bytes.length)) === expected);
  const file = await open(path, "r");
  try {
    requireValid(fileStamp(await file.stat({ bigint: true }), bytes.length) === expected);
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        offset,
        Math.min(65536, bytes.length - offset),
        offset,
      );
      requireValid(bytesRead > 0);
      offset += bytesRead;
    }
    requireValid((await stamp(path, bytes.length)) === expected);
  } finally {
    await file.close();
  }
}

function fixtureWav(pcm: Buffer, rate: number) {
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

function checkClock(
  seal: ChapterTurnSeal,
  clock: { firstSampleAtMs: number; sampleRate: number; sampleCount: number },
) {
  requireValid(
    clock.firstSampleAtMs === seal.startMs &&
      clock.sampleCount * 1000 === (seal.endMs - seal.startMs) * clock.sampleRate,
  );
}

/** Seed one complete synthetic submitted interval in an existing, empty private directory. */
export async function seedSyntheticTurnSource(
  rootDirectory: string,
  seal: ChapterTurnSeal,
  {
    firstSampleAtMs,
    sampleRate,
    pcm,
  }: { firstSampleAtMs: number; sampleRate: number; pcm: Buffer },
): Promise<void> {
  const created = new Map<string, string>();
  let wav: Buffer | undefined;
  try {
    const binding = sealHash(seal);
    requireValid(Buffer.isBuffer(pcm) && pcm.length <= 2 * 48000 * 60);
    const clock = { firstSampleAtMs, sampleRate, sampleCount: pcm.length / 2 };
    checkClock(seal, clock);
    wav = fixtureWav(pcm, sampleRate);
    const runtime = environment();
    const id = await directory(rootDirectory);
    requireValid((await readdir(rootDirectory)).length === 0);
    const metadata = manifest.parse({
      version: 1,
      environment: runtime,
      directory: id,
      sealHash: binding,
      ...clock,
      sha256: hash(wav),
    });
    const entries = [
      [audioName, wav],
      [markerName, Buffer.from(JSON.stringify(metadata))],
    ] as const;
    for (const [name, data] of entries) {
      requireValid((await directory(rootDirectory)) === id && runtime === environment());
      const path = join(rootDirectory, name);
      const file = await open(path, "wx", 0o600);
      try {
        created.set(path, identity(await file.stat({ bigint: true })));
        await file.writeFile(data);
      } finally {
        await file.close();
      }
    }
  } catch {
    for (const [path, id] of created) {
      try {
        if (identity(await lstat(path, { bigint: true })) === id) await unlink(path);
      } catch {
        throw new Error("cleanup_failed");
      }
    }
    throw new Error("synthetic_turn_unavailable");
  } finally {
    wav?.fill(0);
  }
}

async function inspect(root: string) {
  const id = await directory(root);
  const marker = join(root, markerName);
  const audio = join(root, audioName);
  const size = (await lstat(marker)).size;
  requireValid(size > 0 && size <= 1024);
  const bytes = Buffer.alloc(size);
  const markerStamp = await stamp(marker, size);
  await readExact(marker, bytes, markerStamp);
  const metadata = manifest.parse(JSON.parse(bytes.toString("utf8")));
  requireValid(metadata.environment === environment() && metadata.directory === id);
  const length = 44 + metadata.sampleCount * 2;
  const audioStamp = await stamp(audio, length);
  async function validate() {
    const names = await readdir(root);
    requireValid(
      names.length === 2 &&
        names.includes(markerName) &&
        names.includes(audioName) &&
        (await directory(root)) === id &&
        metadata.environment === environment() &&
        (await stamp(marker, size)) === markerStamp &&
        (await stamp(audio, length)) === audioStamp,
    );
  }
  await validate();
  return { metadata, validate, audio, length, audioStamp };
}

export async function createSyntheticTurnHost(
  rootDirectory: string,
): Promise<ChapterTurnSourceResolver> {
  const fixture = await inspect(rootDirectory).catch(() => {
    throw new Error("synthetic_turn_unavailable");
  });
  const { metadata, validate, audio, length, audioStamp } = fixture;
  const { sampleCount, sampleRate, sha256, firstSampleAtMs } = metadata;
  return async (requested, lifetime) => {
    try {
      lifetime.throwIfAborted();
      const seal = sealSchema.parse(requested);
      requireValid(sealHash(seal) === metadata.sealHash);
      checkClock(seal, metadata);
      await validate();
      lifetime.throwIfAborted();
      const controller = new AbortController();
      let used = false;
      let delivered: Buffer | undefined;
      let reader: AbortSignal | undefined;
      function dispose() {
        controller.abort();
        delivered?.fill(0);
        delivered = undefined;
        lifetime.removeEventListener("abort", dispose);
        reader?.removeEventListener("abort", dispose);
      }
      lifetime.addEventListener("abort", dispose, { once: true });
      return {
        dispose,
        async read(input) {
          if (used || controller.signal.aborted)
            return { status: "failed", code: "source_unavailable" };
          used = true;
          reader = input.signal;
          reader.addEventListener("abort", dispose, { once: true });
          if (reader.aborted) dispose();
          const signal = controller.signal;
          let wav: Buffer | undefined;
          let keep = false;
          async function authorized(check: AbortSignal) {
            try {
              check.throwIfAborted();
              const current = await new Promise<ChapterTurnSeal | null>((accept, reject) => {
                const abort = () => reject(new Error("cancelled"));
                check.addEventListener("abort", abort, { once: true });
                void Promise.resolve()
                  .then(() => input.authorize(check))
                  .then(accept, reject)
                  .finally(() => check.removeEventListener("abort", abort));
              });
              return !check.aborted && current !== null && sealHash(current) === metadata.sealHash;
            } catch {
              return false;
            }
          }
          try {
            signal.throwIfAborted();
            if (sealHash(input.seal) !== metadata.sealHash || !(await authorized(signal))) {
              return { status: "failed", code: signal.aborted ? "cancelled" : "authority_denied" };
            }
            await validate();
            wav = Buffer.alloc(length);
            await readExact(audio, wav, audioStamp, signal);
            if (!(await authorized(signal)))
              return { status: "failed", code: signal.aborted ? "cancelled" : "authority_denied" };
            await validate();
            requireValid(hash(wav) === sha256);
            const source = wav;
            async function* chunks(check: AbortSignal) {
              for (let i = 0; i < source.length; i += 65536) {
                check.throwIfAborted();
                yield source.subarray(i, i + 65536);
              }
            }
            const scratchRoot = tmpdir();
            const evidence = await verifyChapterSegment({
              source: chunks(signal),
              expectedSha256: sha256,
              maxBytes: length,
              scratchRoot,
              signal,
              expectation: {
                kind: "audio",
                codec: "pcm_s16le",
                container: "wav",
                timebase: `1/${sampleRate}`,
                durationMs: seal.endMs - seal.startMs,
                durationToleranceMs: 0,
              },
            });
            if (evidence.status === "failed")
              return {
                status: "failed",
                code:
                  evidence.cleanup === "failed"
                    ? "cleanup_failed"
                    : signal.aborted
                      ? "cancelled"
                      : "source_verification_failed",
              };
            // Translate both clocks equally to preserve recording-relative zero.
            const shifted = { ...seal, startMs: seal.startMs + 1, endMs: seal.endMs + 1 };
            const clip = await extractChapterTurnClip({
              seal: shifted,
              segment: {
                track: { ...seal.track, source: "microphone" },
                evidence,
                clock: {
                  status: "exact_contiguous",
                  sha256,
                  firstSampleAtMs: firstSampleAtMs + 1,
                  sampleRate,
                  sampleCount,
                },
              },
              authorize: async (check) =>
                (await authorized(check))
                  ? {
                      seal: shifted,
                      currentAuthorityRevision: seal.authorityRevision,
                      segmentSha256: sha256,
                    }
                  : null,
              readSource: chunks,
              scratchRoot,
              signal,
            });
            if (clip.status === "failed") return clip;
            delivered = clip.wav;
            await validate();
            signal.throwIfAborted();
            requireValid(clip.wav.subarray(44).equals(source.subarray(44)));
            keep = true;
            return { ...clip, dispose };
          } catch {
            return { status: "failed", code: signal.aborted ? "cancelled" : "source_unavailable" };
          } finally {
            wav?.fill(0);
            if (!keep) dispose();
          }
        },
      };
    } catch {
      return null;
    }
  };
}
