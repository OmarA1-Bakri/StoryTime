import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chapterCompositionCommandSchema,
  maxCompositionThumbnailBytes,
  type ChapterCompositionCommand,
} from "../../../../packages/validators/src/chapterComposition";
import {
  createChapterCompositionClient,
  type CompositionSnapshot,
} from "../providers/chapterCompositionClient";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "../providers/storage/LocalIllustrationIdentity";
import { privateIllustrationKey } from "../providers/storage/PrivateIllustrationStore";
import { LocalPrivateReplayStorage } from "../providers/storage/PrivateReplayStorage";
import { createSyntheticIllustrationProviders } from "../providers/SyntheticIllustration";
import type { ChapterObjectDraft, ReviewedChapterScene } from "./chapterAssets";
import {
  composeClaimedChapter,
  sweepChapterCompositionOrphan,
  type ChapterCompositionDependencies,
} from "./chapterComposition";
import { buildChapterManifest, type ClosedChapterManifestSource } from "./chapterManifest";
import * as renderer from "./chapterRender";
import type { VerifiedChapterInput } from "./chapterRetention";

const scope = {
  environment: "test",
  familyId: "family",
  callId: "call",
  chapterId: "chapter",
  recordingId: "recording",
} as const;
const start = 100_000;
const duration = 1600;
const testSecret = "synthetic-worker-test-secret-32-chars";
type Event = ClosedChapterManifestSource["ledger"]["events"][number];

function ledgerEvent(
  sequence: number,
  kind: Event["kind"],
  offset: number,
  extra: Partial<Event> = {},
): Event {
  return {
    schemaVersion: 1,
    setupId: "setup",
    callId: scope.callId,
    chapterId: scope.chapterId,
    sequence,
    kind,
    role: "remote",
    callVersion: 3,
    chapterVersion: sequence <= 5 ? 1 : sequence === 6 ? 2 : 3,
    authorityRevision: 3,
    batonVersion: Math.max(0, sequence - 6),
    occurredAt: start + offset,
    recordingOffsetMs: offset,
    ...extra,
  };
}

const categories = ["character", "setting", "problem", "tone", "visualFormat"] as const;
const events = [
  ...categories.map((category, i) =>
    ledgerEvent(i + 1, "seed_choice", i, {
      category,
      optionId: "option-" + i,
      role: i % 2 ? "remote" : "child",
    }),
  ),
  ledgerEvent(6, "seed_lock", 10),
  ledgerEvent(7, "baton_open", 10),
  ledgerEvent(8, "turn_started", 120, { turnId: "turn-1" }),
  ledgerEvent(9, "turn_submitted", 300, { turnId: "turn-1" }),
  ledgerEvent(10, "scene_published", 450, { turnId: "turn-1", sceneVersion: 1 }),
  ledgerEvent(11, "baton_passed", 450, { turnId: "turn-1", batonVersion: 4 }),
  ledgerEvent(12, "baton_open", 450, { turnId: "turn-2", role: "child", batonVersion: 4 }),
  ledgerEvent(13, "turn_cancelled", 1500, {
    turnId: "turn-2",
    role: "child",
    reason: "closed",
    batonVersion: 5,
  }),
  ledgerEvent(14, "baton_locked", 1500, {
    turnId: "turn-2",
    role: "child",
    reason: "closed",
    batonVersion: 5,
  }),
];

function assetKey(attemptId: string, kind: "scene" | "captions", linked = false) {
  const sceneExtension = linked ? "webp" : "png";
  return (
    "composition-assets/test/" + attemptId + "/1." + (kind === "scene" ? sceneExtension : "vtt")
  );
}

function fontPath() {
  const choices = [
    process.env.STORYTIME_TEST_FONT,
    process.env.WINDIR && join(process.env.WINDIR, "Fonts", "arial.ttf"),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ];
  const path = choices.find((value): value is string => Boolean(value && existsSync(value)));
  if (!path) throw new Error("Set STORYTIME_TEST_FONT to a local TrueType font");
  return path;
}

async function* contents(bytes: Uint8Array) {
  yield bytes;
}

type Hook = (command: ChapterCompositionCommand) => void | Promise<void>;
const renditions = ["video", "captions", "thumbnail"] as const;

function sealedCompute(command: ChapterCompositionCommand) {
  return command.op === "compute" && command.sealed;
}

function expectSealBeforeFailure(commands: ChapterCompositionCommand[], code?: string) {
  const seal = commands.findIndex(sealedCompute);
  const fail = commands.findIndex((command) => command.op === "fail");
  expect(seal).toBeGreaterThanOrEqual(0);
  expect(fail).toBeGreaterThan(seal);
  if (code) expect(commands[fail]).toMatchObject({ code });
}

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

describe("chapter composition worker with real FFmpeg and sandbox storage", () => {
  let root: string | undefined;
  let scratchRoot: string;
  let storage: LocalPrivateReplayStorage;
  let source: ClosedChapterManifestSource;
  let audio: Buffer;
  let video: Buffer;

  beforeAll(async () => {
    const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
    const options = { timeout: 15_000, windowsHide: true };
    const inputs = await mkdtemp(join(tmpdir(), "storytime-worker-composition-inputs-"));
    try {
      const audioPath = join(inputs, "microphone.wav");
      const videoPath = join(inputs, "camera.mp4");
      const common = ["-hide_banner", "-v", "error", "-nostdin", "-f", "lavfi", "-i"];
      execFileSync(
        ffmpeg,
        [...common, "sine=f=440:r=48000", "-t", "0.6", "-c:a", "pcm_s16le", audioPath],
        options,
      );
      execFileSync(
        ffmpeg,
        [
          ...common,
          "color=teal:s=160x120:r=30",
          "-t",
          "0.6",
          "-c:v",
          "libx264",
          "-threads",
          "1",
          videoPath,
        ],
        options,
      );
      [audio, video] = await Promise.all([readFile(audioPath), readFile(videoPath)]);
    } finally {
      await rm(inputs, { recursive: true, force: true });
    }
  }, 35_000);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "storytime-worker-composition-"));
    scratchRoot = join(root, "scratch");
    await mkdir(scratchRoot);
    storage = new LocalPrivateReplayStorage({ rootDirectory: join(root, "private") });
    const verifiedSegments: VerifiedChapterInput[] = [];
    for (const [role, track] of [
      ["remote", "microphone"],
      ["remote", "camera"],
      ["child", "microphone"],
      ["child", "camera"],
    ] as const) {
      const isAudio = track === "microphone";
      const bytes = isAudio ? audio : video;
      const id = track + "-" + role;
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const object = await storage.createImmutable("private/" + id, contents(bytes), {
        sha256,
        byteLength: bytes.length,
      });
      verifiedSegments.push({
        schemaVersion: 1,
        binding: {
          ...scope,
          role,
          source: track,
          objectKey: object.key,
          objectVersion: object.version,
          offsetMs: 0,
          segmentId: id,
          trackSid: "track-" + id,
          egressId: "egress-" + id,
          generation: 1,
        },
        evidence: {
          schemaVersion: 1,
          status: "verified",
          kind: isAudio ? "audio" : "video",
          codec: isAudio ? "pcm_s16le" : "h264",
          streamCount: 1,
          container: isAudio ? "wav" : "mov,mp4,m4a,3gp,3g2,mj2",
          timebase: isAudio ? "1/48000" : "1/15360",
          durationMs: 600,
          expectedDurationMs: 600,
          durationToleranceMs: 0,
          sha256,
          sizeBytes: bytes.length,
          decoded: true,
          scratchRemoved: true,
        },
      });
    }
    source = {
      scope,
      chapter: { status: "STOPPED", retention: "retained", version: 4 },
      recording: { phase: "stopped", version: 2, startedAt: start, stoppedAt: start + duration },
      attempt: { id: "attempt", manifestVersion: 1 },
      ledger: { setupId: "setup", authorityRevision: 3, closedSequence: events.length, events },
      expectedSegments: verifiedSegments.map(({ binding, evidence }) => ({
        binding,
        sha256: evidence.sha256,
        sizeBytes: evidence.sizeBytes,
      })),
      verifiedSegments,
      assets: [],
    };
  });

  afterEach(async () => {
    if (root) {
      try {
        expect(await readdir(scratchRoot)).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
        root = undefined;
      }
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function provisionIllustration() {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("AI_MODE", "mock");
    if (!root) throw new Error("Missing fixture root");
    const rootDirectory = join(root, "illustrations");
    const expectedId = await provisionLocalIllustrationStore(rootDirectory);
    const localIllustrationStore = { rootDirectory, expectedId };
    const turnId = "turn-1";
    const key = privateIllustrationKey({
      environment: "test",
      chapterId: scope.chapterId,
      turnId,
      status: "submitted",
    });
    const { bytes, ...metadata } = await createSyntheticIllustrationProviders().image.generate({
      prompt: "A synthetic garden",
      sessionId: scope.chapterId,
      turnId,
    });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const stored = await createLocalIllustrationStorage(localIllustrationStore).createImmutable(
      key,
      contents(bytes),
      { byteLength: bytes.length, sha256 },
    );
    return {
      bytes,
      illustration: { image: { ...stored, ...metadata }, localStoreId: expectedId },
      localIllustrationStore,
    };
  }

  function fixture(
    attemptId: string,
    options: {
      before?: Hook;
      loseCommitAck?: boolean;
      loseComputeSealAck?: boolean;
      denyOrphan?: boolean;
      illustration?: ReviewedChapterScene["illustration"];
      localIllustrationStore?: ChapterCompositionDependencies["localIllustrationStore"];
    } = {},
  ) {
    const lease = { jobId: "job", attemptId, leaseId: "lease-" + attemptId };
    const reviewed = {
      sceneVersion: 1,
      turnId: "turn-1",
      art: "garden",
      caption: "The birds sing a gentle tune, and a golden ray peeks out.",
      speaker: "narrator",
      interval: { startMs: 450, endMs: 1450 },
    } as const;
    const snapshot: CompositionSnapshot = {
      lease,
      leaseUntil: Date.now() + 90_000,
      source: { ...source, attempt: { id: attemptId, manifestVersion: 1 } },
      scenes: [
        { ...reviewed, ...(options.illustration && { illustration: options.illustration }) },
      ],
      receipt: null,
      stageVerified: false,
      finalObjects: null,
    };
    const ops: ChapterCompositionCommand[] = [];
    const intents = new Map<string, ChapterObjectDraft>();
    const recorded = new Map<string, string>();
    let finalKeys: string[] = [];
    let attemptedOrphan: ChapterObjectDraft | undefined;
    let active = true;
    let published = false;
    let lastCompute: Extract<ChapterCompositionCommand, { op: "compute" }> | undefined;
    let lostComputeSealAck = false;

    function reply(command: ChapterCompositionCommand): unknown {
      if ("lease" in command) expect(command.lease).toEqual(lease);
      if ("lease" in command && !active && command.op !== "commit")
        return ["load", "heartbeat", "assets"].includes(command.op) ? null : false;
      switch (command.op) {
        case "claim":
        case "load":
          return snapshot;
        case "heartbeat":
          return { leaseUntil: snapshot.leaseUntil };
        case "compute": {
          if (lastCompute) {
            expect(command.observations.slice(0, lastCompute.observations.length)).toEqual(
              lastCompute.observations,
            );
            if (lastCompute.sealed) expect(command).toEqual(lastCompute);
          }
          lastCompute = command;
          if (command.sealed && options.loseComputeSealAck && !lostComputeSealAck) {
            lostComputeSealAck = true;
            throw new Error("synthetic compute acknowledgement lost after persistence");
          }
          return true;
        }
        case "intent":
          expect(command.objects).toHaveLength(command.kind === "asset" ? 2 : 3);
          for (const draft of command.objects) intents.set(draft.objectKey, draft);
          if (command.kind === "final") {
            expect(snapshot.stageVerified).toBe(true);
            finalKeys = command.objects.map(({ objectKey }) => objectKey);
          }
          return true;
        case "object": {
          const { objectKey, objectVersion, ...meta } = command.object;
          expect(intents.get(objectKey)).toEqual({ objectKey, ...meta });
          recorded.set(objectKey, objectVersion);
          if (
            finalKeys.length === renditions.length &&
            finalKeys.every((key) => recorded.has(key))
          ) {
            const [video, captions, thumbnail] = finalKeys.map((key) => ({
              ...intents.get(key)!,
              objectVersion: recorded.get(key)!,
            }));
            snapshot.finalObjects = { video, captions, thumbnail };
          }
          return true;
        }
        case "assets":
          snapshot.source = {
            ...snapshot.source,
            assets: command.assets.map((asset) => {
              const { kind, ...object } = asset;
              expect(recorded.get(asset.objectKey)).toBe(asset.objectVersion);
              expect(asset.objectKey).toBe(assetKey(attemptId, kind, !!options.illustration));
              const common = {
                ...scope,
                ...object,
                schemaVersion: 1,
                approval: "verified_private_approved",
                assetId: kind + "-1",
                turnId: reviewed.turnId,
              } as const;
              return kind === "scene"
                ? { ...common, kind, format: options.illustration ? "image/webp" : "image/png" }
                : {
                    ...common,
                    kind,
                    format: "text/vtt",
                    interval: reviewed.interval,
                    speaker: reviewed.speaker,
                  };
            }),
          };
          return snapshot;
        case "receipt":
          for (const rendition of renditions) {
            const { objectKey, objectVersion } = command.receipt[rendition];
            expect(recorded.get(objectKey)).toBe(objectVersion);
          }
          snapshot.receipt = command.receipt;
          return true;
        case "stageVerified":
          expect(command.verification.receipt).toEqual(snapshot.receipt);
          snapshot.stageVerified = true;
          return true;
        case "commit":
          expect(command.verification.finalObjects).toEqual(snapshot.finalObjects);
          expect(command.verification.captionCueCount).toBe(1);
          expect(command.verification.decoded).toBe(true);
          if (!published) {
            published = true;
            if (options.loseCommitAck) throw new Error("synthetic commit acknowledgement lost");
          }
          return true;
        case "fail":
          active = false;
          return true;
        case "claimOrphan":
          return (
            (attemptedOrphan && {
              orphanId: "orphan",
              cleanupLeaseId: "cleanup",
              object: attemptedOrphan,
            }) ||
            null
          );
        case "authorizeOrphan":
          return !options.denyOrphan;
        case "completeOrphan":
          attemptedOrphan = undefined;
          return true;
      }
    }

    const queue = createChapterCompositionClient(
      "http://127.0.0.1:3211",
      testSecret,
      async (input, init) => {
        expect(String(input)).toBe("http://127.0.0.1:3211/internal/chapter-composition");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + testSecret);
        expect(init?.redirect).toBe("error");
        const command = chapterCompositionCommandSchema.parse(JSON.parse(String(init?.body)));
        ops.push(command);
        await options.before?.(command);
        return Response.json(reply(command));
      },
    );
    const deps: ChapterCompositionDependencies = {
      queue,
      storage,
      scratchRoot,
      fontPath: fontPath(),
      localIllustrationStore: options.localIllustrationStore,
    };
    async function run(signal = new AbortController().signal) {
      const claim = await queue.execute({ op: "claim" }, signal);
      if (!claim) throw new Error("synthetic claim missing");
      return composeClaimedChapter(claim, deps, signal);
    }
    return {
      ops,
      deps,
      snapshot,
      run,
      intents,
      recorded,
      get published() {
        return published;
      },
      revoke() {
        active = false;
      },
      orphan(draft: ChapterObjectDraft) {
        attemptedOrphan = draft;
      },
    };
  }

  it("verifies fresh immutable final versions, then recovers a lost commit acknowledgement", async () => {
    const render = vi.spyOn(renderer, "renderChapterReplay");
    const readPinned = vi.spyOn(storage, "readPinned");
    const job = fixture("success", { loseCommitAck: true, loseComputeSealAck: true });
    const result = await job.run();
    const manifest = buildChapterManifest(job.snapshot.source);
    expect(manifest.status === "built" ? "built" : manifest.code).toBe("built");
    const rendered = await render.mock.results.at(0)?.value;
    expect(rendered?.status === "staged" ? "staged" : rendered?.code).toBe("staged");
    expect(result, job.ops.map(({ op }) => op).join(", ")).toBe("published");
    expect(job.published).toBe(true);
    const commits = job.ops.filter(({ op }) => op === "commit");
    expect(commits).toHaveLength(2);
    expect(commits[0]).toEqual(commits[1]);
    const seals = job.ops.filter(sealedCompute);
    expect(seals).toHaveLength(2);
    expect(seals[0]).toEqual(seals[1]);
    expect(seals[0]).toMatchObject({
      op: "compute",
      lease: job.snapshot.lease,
      observations: expect.arrayContaining([
        { stage: "replayProbe", cpuMicros: null },
        expect.objectContaining({ stage: "render" }),
      ]),
    });
    expect(job.ops.indexOf(seals[1]!)).toBeLessThan(job.ops.indexOf(commits[0]!));
    expect(job.ops.some(({ op }) => op === "fail")).toBe(false);
    const { receipt, finalObjects } = job.snapshot;
    if (!receipt || !finalObjects) throw new Error("expected verified objects");
    for (const rendition of renditions) {
      const staged = receipt[rendition];
      const final = finalObjects[rendition];
      expect(final.sha256).toBe(staged.sha256);
      expect(final.sizeBytes).toBe(staged.sizeBytes);
      expect(final.objectVersion).not.toBe(staged.objectVersion);
      // Stage verify and promotion each read the pinned stage version; final verify reopens its copy.
      expect(
        readPinned.mock.calls.filter(
          ([obj]) => obj.key === staged.objectKey && obj.version === staged.objectVersion,
        ),
      ).toHaveLength(2);
      expect(
        readPinned.mock.calls.filter(
          ([obj]) => obj.key === final.objectKey && obj.version === final.objectVersion,
        ),
      ).toHaveLength(1);
    }
    expect(finalObjects.thumbnail.objectKey).toMatch(/\/thumbnail\.jpg$/);
    expect(finalObjects.thumbnail.sizeBytes).toBeLessThanOrEqual(maxCompositionThumbnailBytes);
  }, 30_000);

  it("registers the exact file-backed WebP and publishes a decoded replay", async () => {
    const approved = await provisionIllustration();
    const job = fixture("linked-webp", approved);
    const key = assetKey("linked-webp", "scene", true);

    expect(await job.run()).toBe("published");
    const { sha256, byteLength } = approved.illustration.image;
    expect(job.intents.get(key)).toEqual({ objectKey: key, sha256, sizeBytes: byteLength });
    expect(job.intents.has(assetKey("linked-webp", "scene"))).toBe(false);
    expect(job.intents.has(assetKey("linked-webp", "captions"))).toBe(true);
    const object = await storage.head(key);
    if (!object) throw new Error("Missing registered WebP");
    const chunks: Uint8Array[] = [];
    for await (const chunk of await storage.readPinned(object)) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(approved.bytes);
    expect(job.ops.find(({ op }) => op === "commit")).toMatchObject({
      verification: { decoded: true, captionCueCount: 1 },
    });
  }, 30_000);

  it.each(["changed pin", "changed lease", "revoked", "cancelled", "malformed snapshot"] as const)(
    "discards WebP bytes when the post-read load sees %s",
    async (variant) => {
      const approved = await provisionIllustration();
      const atSecondLoad = barrier();
      const reply = barrier();
      const stop = new AbortController();
      let loads = 0;
      const job = fixture("post-read", {
        ...approved,
        async before({ op }) {
          if (op === "load" && ++loads === 2) {
            atSecondLoad.release();
            await reply.reached;
          }
        },
      });
      const run = job.run(stop.signal);
      await Promise.race([atSecondLoad.reached, run]);
      try {
        expect(loads).toBe(2);
        switch (variant) {
          case "changed pin":
            job.snapshot.scenes = [
              {
                ...job.snapshot.scenes[0],
                illustration: {
                  ...approved.illustration,
                  image: { ...approved.illustration.image, sha256: "a".repeat(64) },
                },
              },
            ];
            break;
          case "changed lease":
            job.snapshot.lease = { ...job.snapshot.lease, leaseId: "replacement-lease" };
            break;
          case "revoked":
            job.revoke();
            break;
          case "cancelled":
            stop.abort();
            break;
          case "malformed snapshot":
            job.snapshot.scenes = [{ ...job.snapshot.scenes[0], sceneVersion: 0 }];
            break;
        }
      } finally {
        reply.release();
      }
      expect(await run).toBe(
        variant === "cancelled" || variant === "malformed snapshot" ? "failed" : "lease_lost",
      );
      expect(job.recorded.size).toBe(0);
      expect(job.ops.some(({ op }) => op === "assets" || op === "commit")).toBe(false);
      expect(await storage.head(assetKey("post-read", "scene", true))).toBeNull();

      if (variant === "revoked") {
        const retry = fixture("post-read-retry", approved);
        expect(await retry.run()).toBe("published");
        expect(await storage.head(assetKey("post-read-retry", "scene", true))).toMatchObject({
          sha256: approved.illustration.image.sha256,
        });
      }
    },
    30_000,
  );

  it.each([
    "missing binding",
    "wrong root",
    "wrong asset",
    "malformed ledger",
    "wrong environment",
  ] as const)("rejects linked scene composition with a %s", async (variant) => {
    const approved = await provisionIllustration();
    const job = fixture("invalid-webp", {
      ...approved,
      localIllustrationStore:
        variant === "missing binding"
          ? undefined
          : variant === "wrong root"
            ? { ...approved.localIllustrationStore, rootDirectory: scratchRoot }
            : approved.localIllustrationStore,
    });
    if (variant === "wrong asset") {
      job.snapshot.source = {
        ...job.snapshot.source,
        assets: [
          {
            ...scope,
            schemaVersion: 1,
            approval: "verified_private_approved",
            assetId: "linked-scene",
            sceneVersion: 1,
            turnId: "turn-1",
            kind: "scene",
            format: "image/webp",
            objectKey: assetKey("invalid-webp", "scene", true),
            objectVersion: "registered",
            sizeBytes: approved.illustration.image.byteLength,
            sha256: "0".repeat(64),
          },
        ],
      };
    }
    if (variant === "malformed ledger") {
      job.snapshot.source = {
        ...job.snapshot.source,
        ledger: { ...job.snapshot.source.ledger, closedSequence: 0 },
      };
    }
    if (variant === "wrong environment") {
      vi.stubEnv("APP_ENV", "development");
      vi.stubEnv("NODE_ENV", "development");
    }
    expect(await job.run()).toBe("failed");
    expect(job.recorded.size).toBe(0);
    if (variant !== "wrong root") expect(job.intents.size).toBe(0);
    expect(job.ops.some(({ op }) => op === "assets" || op === "commit")).toBe(false);
    expect(await storage.head(assetKey("invalid-webp", "scene", true))).toBeNull();
  });

  it.each([
    ["missing", undefined],
    ["empty", 0],
    ["oversized", maxCompositionThumbnailBytes + 1],
  ])("rejects a snapshot with a %s final thumbnail", async (_case, sizeBytes) => {
    const { snapshot } = fixture("invalid-snapshot");
    const object = { objectVersion: "version", sha256: "a".repeat(64), sizeBytes: 1 };
    const finalObjects = {
      video: { ...object, objectKey: "replays/test/invalid-snapshot/replay.mp4" },
      captions: { ...object, objectKey: "replays/test/invalid-snapshot/captions.vtt" },
      thumbnail:
        sizeBytes === undefined
          ? undefined
          : { ...object, objectKey: "replays/test/invalid-snapshot/thumbnail.jpg", sizeBytes },
    };
    const queue = createChapterCompositionClient("http://127.0.0.1:3211", testSecret, async () =>
      Response.json({ ...snapshot, finalObjects }),
    );
    await expect(queue.execute({ op: "claim" }, new AbortController().signal)).rejects.toThrow(
      "chapter_composition_service_request_failed",
    );
  });

  it("recovers a final thumbnail write interrupted before its receipt and retries under a new attempt", async () => {
    let missingReceipt: ChapterObjectDraft | undefined;
    const crashed = fixture("interrupted", {
      before(command) {
        if (
          command.op !== "object" ||
          !command.object.objectKey.startsWith("replays/") ||
          !command.object.objectKey.endsWith("/thumbnail.jpg")
        )
          return;
        const { objectKey, sha256, sizeBytes } = command.object;
        missingReceipt = { objectKey, sha256, sizeBytes };
        throw new Error("synthetic crash after private write");
      },
    });
    expect(await crashed.run()).toBe("failed");
    expectSealBeforeFailure(crashed.ops);
    expect(crashed.ops.find(sealedCompute)).toMatchObject({ lease: crashed.snapshot.lease });
    expect(crashed.published).toBe(false);
    if (!missingReceipt) throw new Error("expected an interrupted write");
    const { objectKey } = missingReceipt;
    expect(crashed.intents.get(objectKey)).toEqual(missingReceipt);
    expect(crashed.snapshot.finalObjects).toBeNull();
    expect(crashed.ops.some(({ op }) => op === "commit")).toBe(false);
    expect(crashed.recorded.has(objectKey)).toBe(false);
    const written = await storage.head(objectKey);
    expect(written).toMatchObject({
      sha256: missingReceipt.sha256,
      byteLength: missingReceipt.sizeBytes,
    });
    crashed.orphan(missingReceipt);
    expect(await sweepChapterCompositionOrphan(crashed.deps, new AbortController().signal)).toBe(
      true,
    );
    expect(crashed.ops.at(-1)).toMatchObject({
      op: "completeOrphan",
      objectVersion: written?.version,
    });
    expect(await storage.head(objectKey)).toBeNull();

    const retry = fixture("retry");
    expect(await retry.run()).toBe("published");
    expect(retry.ops.filter(sealedCompute)).toEqual([
      expect.objectContaining({ lease: retry.snapshot.lease }),
    ]);
    const retried = retry.snapshot.finalObjects?.thumbnail;
    expect(retried).toMatchObject({ sha256: missingReceipt.sha256 });
    expect(retried?.objectKey).not.toBe(objectKey);
  }, 45_000);

  it("prevents publication when deletion revokes authority during final verification", async () => {
    const job = fixture("deleted");
    const read = storage.readPinned.bind(storage);
    const readPinned = vi.spyOn(storage, "readPinned").mockImplementation((object, options) => {
      if (object.key.startsWith("replays/") && object.key.endsWith("/thumbnail.jpg")) job.revoke();
      return read(object, options);
    });
    expect(await job.run()).toBe("lease_lost");
    expect(
      readPinned.mock.calls.some(
        ([obj]) => obj.key.startsWith("replays/") && obj.key.endsWith("/thumbnail.jpg"),
      ),
    ).toBe(true);
    expect(job.ops.some(({ op }) => op === "commit")).toBe(false);
  }, 30_000);

  it("honors cancellation between final write intent and upload", async () => {
    const stop = new AbortController();
    const job = fixture("cancelled", {
      before(command) {
        if (command.op === "intent" && command.kind === "final") stop.abort();
      },
    });
    expect(await job.run(stop.signal)).toBe("failed");
    expectSealBeforeFailure(job.ops, "cancelled");
    const keys = [...job.intents.keys()].filter((key) => key.startsWith("replays/"));
    expect(keys).toHaveLength(3);
    for (const key of keys) expect(await storage.head(key)).toBeNull();
    expect(job.ops.some(({ op }) => op === "commit")).toBe(false);
  }, 30_000);

  it("fences a pending-intent key against a writer paused before atomic install", async () => {
    const job = fixture("paused");
    const arrived = barrier();
    const resume = barrier();
    const bytes = Buffer.from("synthetic stalled output");
    const draft = {
      objectKey: "staging/replays/test/paused/thumbnail.jpg",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
    };
    async function* pending() {
      arrived.release();
      await resume.reached;
      yield bytes;
    }
    const lateWrite = storage
      .createImmutable(draft.objectKey, pending(), {
        sha256: draft.sha256,
        byteLength: bytes.length,
      })
      .then(
        () => "installed",
        () => "rejected",
      );
    job.orphan(draft);
    await arrived.reached;
    try {
      expect(await sweepChapterCompositionOrphan(job.deps, new AbortController().signal)).toBe(
        true,
      );
      expect(job.ops.at(-1)).toMatchObject({ op: "completeOrphan", objectVersion: null });
    } finally {
      resume.release();
      expect(await lateWrite).toBe("rejected");
    }
    expect(await storage.head(draft.objectKey)).toBeNull();
  });

  it("leaves the exact object intact when the queue rejects cleanup authority", async () => {
    const job = fixture("cleanup-denied", { denyOrphan: true });
    const bytes = Buffer.from("synthetic referenced media");
    const key = "replays/test/referenced/replay.mp4";
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const object = await storage.createImmutable(key, contents(bytes), {
      sha256,
      byteLength: bytes.length,
    });
    job.orphan({ objectKey: key, sizeBytes: bytes.length, sha256 });
    expect(await sweepChapterCompositionOrphan(job.deps, new AbortController().signal)).toBe(false);
    expect(job.ops.at(-1)).toMatchObject({ op: "authorizeOrphan", objectVersion: object.version });
    expect(await storage.head(key)).toEqual(object);
  });
});
