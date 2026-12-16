import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import {
  chapterCompositionCommandSchema,
  type ChapterCompositionCommand,
  type ChapterCompositionObject,
} from "../../../../../packages/validators/src/chapterComposition";
import { createChapterCompositionClient } from "../../../../worker/src/providers/chapterCompositionClient";
import { LocalPrivateReplayStorage } from "../../../../worker/src/providers/storage/PrivateReplayStorage";
import { provisionLocalIllustrationStore } from "../../../../worker/src/providers/storage/LocalIllustrationIdentity";
import type { chapterIllustrationRequests } from "../../../../../packages/validators/src/chapterIllustration";
import type { createBackend } from "./backend";
import { compositionSecret } from "./bundle";

type Backend = ReturnType<typeof createBackend>;
type Commit = Extract<ChapterCompositionCommand, { op: "commit" }>;
const ffmpeg = promisify(execFile);
const durationMs = 4_000;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const serviceOrigin = "http://127.0.0.1";
const resources = ["video", "captions", "thumbnail"] as const;

function enterSyntheticEnvironment() {
  // The replay reader imports node:process directly, outside the bundle's global env shim.
  const environment: Record<string, string | undefined> = process.env;
  const names = ["APP_ENV", "NODE_ENV", "AI_MODE"] as const;
  const previous = names.map((name) => environment[name]);
  Object.assign(environment, { APP_ENV: "test", NODE_ENV: "test", AI_MODE: "mock" });
  return () => {
    for (const [index, name] of names.entries()) {
      const value = previous[index];
      if (value === undefined) delete environment[name];
      else environment[name] = value;
    }
  };
}

export async function createReplaySandbox() {
  const root = await mkdtemp(join(tmpdir(), "storytime-paired-replay-"));
  const scratchRoot = join(root, "worker");
  const restoreEnv = enterSyntheticEnvironment();
  try {
    await mkdir(scratchRoot);
    const privateRoot = join(root, "private");
    const captureRoots = {
      rootDirectory: join(root, "capture-spool"),
      producerStateDirectory: join(root, "capture-producer"),
    };
    await Promise.all([privateRoot, ...Object.values(captureRoots)].map((path) => mkdir(path)));
    const expectedId = await provisionLocalIllustrationStore(privateRoot);
    const storage = new LocalPrivateReplayStorage({ rootDirectory: privateRoot });
    return {
      storage,
      scratchRoot,
      privateRoot,
      captureRoots,
      localIllustrationStore: { rootDirectory: privateRoot, expectedId },
      physicalVersions: async (key: string) =>
        (await readdir(join(privateRoot, digest(Buffer.from(key))), { recursive: true })).filter(
          (path) => /(^|[\\/])body$/.test(path),
        ),
      async close() {
        try {
          expect(await readdir(scratchRoot)).toEqual([]);
        } finally {
          restoreEnv();
          await rm(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    restoreEnv();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export type ReplaySandbox = Awaited<ReturnType<typeof createReplaySandbox>>;

export async function createRawTrack(
  { scratchRoot, storage }: Pick<ReplaySandbox, "scratchRoot" | "storage">,
  objectKey: string,
  audio: boolean,
  index: number,
) {
  const directory = await mkdtemp(join(scratchRoot, "input-"));
  try {
    const output = join(directory, "track.mp4");
    const pcmPath = join(directory, "input.pcm");
    if (audio) {
      // Match the synthetic submitted-turn microphone samples from their first-sample origin.
      const pcm = Buffer.alloc(durationMs * 8 * 2);
      for (let sample = 0; sample < pcm.length / 2; sample++) {
        pcm.writeInt16LE((sample % 2048) - 1024, sample * 2);
      }
      await writeFile(pcmPath, pcm);
    }
    const color = ["red", "blue", "green", "purple"][index];
    const input = audio
      ? ["-f", "s16le", "-ar", "8000", "-ac", "1", "-i", pcmPath, "-c:a", "aac", "-ar", "48000"]
      : [
          "-f",
          "lavfi",
          "-i",
          `color=${color}:size=160x120:rate=30:duration=${durationMs / 1000}`,
          "-c:v",
          "libx264",
          "-threads",
          "1",
          "-video_track_timescale",
          "90000",
        ];
    await ffmpeg(
      process.env.FFMPEG_PATH ?? "ffmpeg",
      ["-hide_banner", "-v", "error", "-nostdin", ...input, output],
      { timeout: 10_000, windowsHide: true },
    );
    const bytes = await readFile(output);
    const sha256 = digest(bytes);
    const stored = await storage.createImmutable(objectKey, Readable.from([bytes]), {
      sha256,
      byteLength: bytes.length,
    });
    return {
      stored,
      expectation: {
        kind: audio ? ("audio" as const) : ("video" as const),
        codec: audio ? "aac" : "h264",
        container: "mov,mp4,m4a,3gp,3g2,mj2",
        timebase: audio ? "1/48000" : "1/90000",
        durationMs,
        durationToleranceMs: 0,
        sizeBytes: bytes.length,
        sha256,
      },
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function fontPath() {
  const paths = [
    process.env.STORYTIME_TEST_FONT,
    process.env.WINDIR && join(process.env.WINDIR, "Fonts", "arial.ttf"),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ];
  const font = paths.find((path): path is string => Boolean(path && existsSync(path)));
  if (!font) throw new Error("Set STORYTIME_TEST_FONT to a local TrueType font");
  return font;
}

export function storageReference(object: ChapterCompositionObject) {
  return {
    key: object.objectKey,
    version: object.objectVersion,
    byteLength: object.sizeBytes,
    sha256: object.sha256,
  };
}

export async function verifyPairedReplay(
  backend: Backend,
  sandbox: ReplaySandbox,
  expectNoReplay: () => Promise<void>,
  approvedImage: ReturnType<typeof chapterIllustrationRequests.confirm.shape.image.parse>,
) {
  const { storage, scratchRoot } = sandbox;
  const rows = (name: string) => backend.db.tables[name] ?? [];
  const boundary = structuredClone(backend.row("chapterReplayBoundaries"));
  const durableState = () =>
    structuredClone({
      publication: backend.row("chapterReplayPublications"),
      chapter: backend.row("chapters"),
      job: backend.row("chapterCompositionOutbox"),
      writes: rows("chapterCompositionWrites"),
      credits: rows("chapterCreditLedger"),
      creditAccount: backend.row("chapterCreditAccounts"),
      audit: rows("auditLogs").filter(({ action }) => action === "chapter.replay.ready"),
    });
  const commits: { body: string; result: unknown; command: Commit }[] = [];
  const originalCredits = structuredClone(rows("chapterCreditLedger"));
  let firstCommitState: ReturnType<typeof durableState> | undefined;
  let preCommitFailure: unknown;
  const queue = createChapterCompositionClient(
    serviceOrigin,
    compositionSecret,
    async (url, init) => {
      init?.signal?.throwIfAborted();
      if (
        String(url) !== serviceOrigin + "/internal/chapter-composition" ||
        typeof init?.body !== "string"
      ) {
        throw new Error("Unexpected synthetic composition transport");
      }
      const body = init.body;
      const command = chapterCompositionCommandSchema.parse(JSON.parse(body));
      if (command.op === "commit" && commits.length === 0) {
        // Hold the worker's verified result at ingress while both actors still need to be denied.
        try {
          expect(backend.row("chapters").status).toBe("COMPOSING");
          expect(backend.row("chapterCompositionOutbox").stageVerified).toBe(true);
          await expectNoReplay();
        } catch (error) {
          preCommitFailure = error;
          throw error;
        }
      }
      const response = await backend.compositionIngress(new Request(url, init));
      if (command.op === "commit") {
        const result: unknown = await response.clone().json();
        commits.push({ body, result, command });
        if (commits.length === 1 && response.ok && result === true) {
          firstCommitState = durableState();
          await response.body?.cancel();
          return new Response(null, { status: 503 });
        }
      }
      return response;
    },
  );
  const signal = AbortSignal.timeout(15_000);
  const claimed = await queue.execute({ op: "claim" }, signal);
  expect(claimed, "Claim the paired browser chapter's own outbox job").not.toBeNull();
  if (!claimed) throw new Error("Paired chapter composition was not claimable");
  expect(claimed.source.ledger).toEqual(boundary.ledger);
  expect(claimed.source.verifiedSegments).toEqual(boundary.inputs);
  expect(claimed.scenes).toMatchObject([
    {
      illustration: {
        image: approvedImage,
        localStoreId: sandbox.localIllustrationStore.expectedId,
      },
    },
    { sceneVersion: 2 },
  ]);
  expect(claimed.scenes[1]).not.toHaveProperty("illustration");
  expect(await queue.execute({ op: "claim" }, signal)).toBeNull();
  await expectNoReplay();

  const outcome = await backend.composeClaimedChapter(
    claimed,
    {
      queue,
      storage,
      scratchRoot,
      fontPath: fontPath(),
      localIllustrationStore: sandbox.localIllustrationStore,
    },
    signal,
  );
  if (preCommitFailure) throw preCommitFailure;
  const { status: jobStatus, failureCode } = backend.row("chapterCompositionOutbox");
  expect(outcome, `Composition outbox ${jobStatus} (${failureCode ?? "no failure code"})`).toBe(
    "published",
  );
  expect(commits).toHaveLength(2);
  const [first, retry] = commits;
  expect(first.result).toBe(true);
  expect(retry.body).toBe(first.body);
  expect(retry.result).toBe(true);
  const { verification } = first.command;
  const { finalObjects, timing } = verification;
  expect(verification).toMatchObject({
    status: "verified",
    decoded: true,
    privateImmutable: true,
    scratchRemoved: true,
    render: { width: 1280, height: 720, videoCodec: "h264", audioCodec: "aac" },
    captionCueCount: 2,
  });
  for (const value of [timing.startSkewMs, timing.endSkewMs, timing.driftMs]) {
    expect(Math.abs(value)).toBeLessThanOrEqual(250);
  }
  expect(firstCommitState).toBeDefined();
  expect(durableState()).toEqual(firstCommitState);
  expect(
    await queue.execute(
      {
        ...first.command,
        verification: { ...verification, durationMs: verification.durationMs + 1 },
      },
      signal,
    ),
  ).toBe(false);
  expect(await queue.execute({ op: "claim" }, signal)).toBeNull();
  const { chapter, job, publication, writes, credits, creditAccount, audit } = durableState();
  expect(durableState()).toEqual(firstCommitState);
  expect(chapter).toMatchObject({ _id: boundary.chapterId, status: "READY" });
  expect(job).toMatchObject({ status: "READY", attempt: 1, chapterVersion: chapter.version });
  expect(backend.row("chapterReplayBoundaries")).toEqual(boundary);
  expect(backend.row("chapterRecordings").version).toBe(boundary.recordingVersion);
  expect(audit).toHaveLength(1);
  expect(credits).toEqual(originalCredits);
  expect(credits.map(({ kind }) => kind)).toEqual(["RESERVE", "CONSUME"]);
  expect(creditAccount).toMatchObject({ reserved: 0, consumed: 1 });
  expect(publication).toMatchObject({
    ...finalObjects,
    chapterId: boundary.chapterId,
    jobId: job._id,
    chapterVersion: chapter.version,
    boundaryId: boundary._id,
    recordingId: boundary.recordingId,
    manifestVersion: 1,
    manifestSha256: verification.receipt.manifestSha256,
    durationMs: verification.durationMs,
    captionCueCount: verification.captionCueCount,
  });
  expect(
    Math.abs(verification.durationMs - (Number(boundary.stoppedAt) - Number(boundary.startedAt))),
  ).toBeLessThanOrEqual(250);

  const published = writes.filter(({ state }) => state === "PUBLISHED");
  expect(published).toHaveLength(resources.length);
  for (const resource of resources) {
    const object = finalObjects[resource];
    const staged = verification.receipt[resource];
    const ref = storageReference(object);
    expect(ref.version).not.toBe(staged.objectVersion);
    expect(object).toMatchObject({ sha256: staged.sha256, sizeBytes: staged.sizeBytes });
    expect(published.filter(({ objectKey }) => objectKey === ref.key)).toEqual([
      expect.objectContaining(object),
    ]);
    expect(await storage.head(ref.key, ref.version)).toEqual(ref);
    const bytes = await buffer(await storage.readPinned(ref, { signal }));
    expect(bytes.length).toBe(ref.byteLength);
    expect(digest(bytes)).toBe(ref.sha256);
    if (resource === "captions") {
      const captions = bytes.toString("utf8");
      expect(captions).toMatch(/^WEBVTT\b/);
      for (const scene of rows("chapterTurnScenes")) expect(captions).toContain(scene.caption);
    }
  }
  expect(await readdir(scratchRoot)).toEqual([]);
  return {
    publication,
    video: storageReference(finalObjects.video),
    evidence: {
      durationMs: verification.durationMs,
      width: verification.render.width,
      height: verification.render.height,
      captionCueCount: verification.captionCueCount,
      startSkewMs: timing.startSkewMs,
      endSkewMs: timing.endSkewMs,
      driftMs: timing.driftMs,
      videoBytes: finalObjects.video.sizeBytes,
      captionBytes: finalObjects.captions.sizeBytes,
      thumbnailBytes: finalObjects.thumbnail.sizeBytes,
    },
  };
}
