import { createHash } from "node:crypto";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewedChapterScene } from "../../worker/src/jobs/chapterAssets";
import {
  buildChapterManifest,
  type ClosedChapterManifestSource,
} from "../../worker/src/jobs/chapterManifest";
import { chapterRenderStagingKeys } from "../../worker/src/jobs/chapterRender";
import type { VerifiedChapterInput } from "../../worker/src/jobs/chapterRetention";
import {
  chapterCompositionCommandSchema,
  compositionSceneCaption,
  type ChapterCompositionCommand,
  type ChapterCompositionDraft,
  type ChapterCompositionFinalVerification,
  type ChapterCompositionLease,
  type ChapterCompositionObject,
} from "../../../packages/validators/src/chapterComposition";
import { chapterIllustrationKey } from "../../../packages/validators/src/chapterIllustration";
import { chapterTurnStages } from "../../../packages/validators/src/chapterTurnProcessing";
import {
  createInvitationFixture,
  OWNER_ID,
  type Database,
  type Row,
} from "./fixtures/invitationDb";

const authority = vi.hoisted(() => ({
  readInputs: vi.fn(),
  readTeardown: vi.fn(),
}));

vi.mock("../../../convex/lib/chapterRetention", () => ({
  readVerifiedChapterInputs: authority.readInputs,
}));
vi.mock("../../../convex/lib/chapterShutdown", () => ({
  readStoppedChapterTeardown: authority.readTeardown,
}));
vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: convex.httpActionGeneric,
    internalMutation: convex.internalMutationGeneric,
  };
});
vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");

const start = 1_000_000;
const stop = start + 1000;
const now = stop + 500;
const scope = {
  environment: "test",
  familyId: "family",
  profileId: "profile",
  callId: "call",
  chapterId: "chapter",
  recordingId: "recording",
} as const;
const teardown = {
  stoppedAt: stop,
  shutdownIntentId: "shutdown",
  revocationRequestId: "revocation",
};
const hash = "a".repeat(64);
const stageId = "00000000-0000-4000-8000-000000000222";
const marker = "The stars are gone, but one little sparkle is waiting by the path.";
const secret = "synthetic-composition-service-material";
const privateKey = "private/synthetic";
const localStoreId = "00000000-0000-4000-8000-000000000001";
const otherStoreId = "00000000-0000-4000-8000-000000000002";
type Event = ClosedChapterManifestSource["ledger"]["events"][number];
type Claim = {
  lease: ChapterCompositionLease;
  source: ClosedChapterManifestSource;
  scenes: ReviewedChapterScene[];
  finalObjects: ChapterCompositionFinalVerification["finalObjects"] | null;
};
type Orphan = {
  orphanId: string;
  cleanupLeaseId: string;
  object: ChapterCompositionDraft & Partial<Pick<ChapterCompositionObject, "objectVersion">>;
};
type Result = Claim | Orphan | { leaseUntil: number } | boolean | null;
type Context = { db: Database & { normalizeId: (table: string, id: string) => string | null } };

const { execute, recoverDue } = await vi.importActual<{
  execute: { _handler: (ctx: Context, args: { body: string }) => Promise<Result> };
  recoverDue: { _handler: (ctx: Context, args: Record<string, never>) => Promise<number> };
}>("../../../convex/chapterComposition");

function tape(): Event[] {
  const categories = ["character", "setting", "problem", "tone", "visualFormat"] as const;
  const events: Event[] = [];
  function add(
    kind: Event["kind"],
    offset: number,
    batonVersion: number,
    extra: Partial<Event> = {},
  ) {
    const sequence = events.length + 1;
    events.push({
      schemaVersion: 1,
      setupId: "setup",
      chapterId: scope.chapterId,
      callId: scope.callId,
      sequence,
      kind,
      role: "remote",
      callVersion: 2,
      authorityRevision: 3,
      chapterVersion: sequence <= 5 ? 2 : sequence === 6 ? 3 : 4,
      batonVersion,
      occurredAt: start + offset,
      recordingOffsetMs: offset,
      ...extra,
    });
  }
  categories.forEach((category, index) =>
    add("seed_choice", index, 0, {
      category,
      optionId: category + "-option",
      role: index % 2 ? "remote" : "child",
    }),
  );
  add("seed_lock", 10, 0);
  add("baton_open", 10, 1);
  add("turn_started", 100, 2, { turnId: "turn" });
  add("turn_submitted", 200, 3, { turnId: "turn" });
  add("scene_published", 400, 4, { turnId: "turn", sceneVersion: 1 });
  add("baton_passed", 400, 4, { turnId: "turn" });
  add("baton_open", 400, 4, { turnId: "child-turn", role: "child" });
  add("turn_cancelled", 900, 5, { turnId: "child-turn", role: "child", reason: "closed" });
  add("baton_locked", 900, 5, { turnId: "child-turn", role: "child", reason: "closed" });
  return events;
}

function segment(role: "remote" | "child", source: "camera" | "microphone"): VerifiedChapterInput {
  const { profileId: _profileId, ...binding } = scope;
  const id = role + "-" + source;
  return {
    schemaVersion: 1,
    binding: {
      ...binding,
      role,
      source,
      segmentId: id,
      trackSid: "track-" + id,
      egressId: "egress-" + id,
      objectKey: `${privateKey}/${id}`,
      objectVersion: "v1",
      generation: 1,
      offsetMs: 0,
    },
    evidence: {
      schemaVersion: 1,
      status: "verified",
      kind: source === "camera" ? "video" : "audio",
      codec: source === "camera" ? "h264" : "aac",
      streamCount: 1,
      container: "mov,mp4",
      timebase: "1/48000",
      durationMs: 1000,
      expectedDurationMs: 1000,
      durationToleranceMs: 0,
      sha256: hash,
      sizeBytes: 100,
      decoded: true,
      scratchRemoved: true,
    },
  };
}

function copiedQuery(query: ReturnType<Database["query"]>): ReturnType<Database["query"]> {
  return {
    ...query,
    withIndex: (...args) => copiedQuery(query.withIndex(...args)),
    first: async () => structuredClone(await query.first()),
    take: async (limit) => structuredClone(await query.take(limit)),
  };
}

function fixture() {
  const events = tape();
  const inputs = [
    segment("remote", "microphone"),
    segment("remote", "camera"),
    segment("child", "microphone"),
    segment("child", "camera"),
  ];
  authority.readInputs.mockImplementation(async () => structuredClone(inputs));
  authority.readTeardown.mockResolvedValue(teardown);
  const data = createInvitationFixture({
    callSessions: [
      {
        _id: "call",
        schemaVersion: 1,
        ...scope,
        status: "ENDED",
        open: false,
        version: 5,
        authorityRevision: 4,
        callerAdultId: "user-owner",
        recipientAdultId: "user-guardian",
      },
    ],
    chapters: [
      {
        _id: "chapter",
        schemaVersion: 1,
        familyId: "family",
        profileId: "profile",
        status: "STOPPED",
        version: 6,
      },
      {
        _id: "legacy",
        schemaVersion: 1,
        familyId: "family",
        profileId: "profile",
        status: "STOPPED",
        version: 1,
      },
    ],
    chapterRecordings: [
      {
        _id: "recording",
        schemaVersion: 1,
        binding: { environment: scope.environment },
        callId: "call",
        chapterId: "chapter",
        phase: "stopped",
        version: 3,
        startedAt: start,
        stoppedAt: stop,
        startAuthorityRevision: 3,
        finalizationDueAt: null,
      },
    ],
    chapterTurnScenes: [
      {
        _id: "scene",
        schemaVersion: 1,
        sampleVersion: 1,
        chapterId: "chapter",
        turnId: "turn",
        source: "reviewed_sample",
        version: 1,
        art: "garden",
        caption: marker,
        fallback: false,
        publishedAt: start + 400,
      },
    ],
    chapterReplayBoundaries: [
      {
        _id: "seal",
        schemaVersion: 1,
        ...scope,
        ...teardown,
        callVersion: 5,
        authorityRevision: 4,
        startedAt: start,
        chapterVersion: 6,
        recordingVersion: 3,
        inputs,
        ledger: { setupId: "setup", authorityRevision: 3, closedSequence: events.length, events },
      },
    ],
    chapterCompositionOutbox: [
      {
        _id: "outbox",
        kind: "COMPOSE_REPLAY",
        schemaVersion: 1,
        status: "PENDING",
        chapterId: "chapter",
        boundaryId: "seal",
        manifestVersion: 1,
        idempotencyKey: "compose:chapter:1",
        attempt: 0,
        notBefore: now,
        createdAt: now,
      },
    ],
    chapterCompositionWrites: [],
    chapterReplayPublications: [],
    vaultInventories: [],
    dataRemovalRequests: [],
    chapterCreditLedger: [
      {
        _id: "consumption",
        schemaVersion: 1,
        ...scope,
        ownerUserId: "user-owner",
        kind: "CONSUME",
        quantity: 1,
        operationKey: "consume:chapter",
        evidence: { kind: "consume", chapterVersion: 6, callVersion: 5, recordingVersion: 3 },
      },
    ],
  });
  const db = {
    ...data.db,
    get: async (id: string) => structuredClone(await data.db.get(id)),
    query: (table: string) => copiedQuery(data.db.query(table)),
    normalizeId: (table: string, id: string) =>
      data.tables[table]?.some((row) => row._id === id) ? id : null,
    insert: (table: string, value: Record<string, unknown>) => data.db.insert(table, value),
  };
  const ctx = { db };
  return {
    ...data,
    db,
    run: (command: ChapterCompositionCommand, time = now) =>
      data.runMutation(() => {
        vi.setSystemTime(time);
        return execute._handler(ctx, { body: JSON.stringify(command) });
      }),
    recover: (time: number) =>
      data.runMutation(() => {
        vi.setSystemTime(time);
        return recoverDue._handler(ctx, {});
      }),
  };
}

type Fixture = ReturnType<typeof fixture>;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function reviewedCues(f: Fixture, count: number, linkedCount = count) {
  vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", localStoreId);
  const events = tape().slice(0, 7);
  const cueTemplate = tape()[9];
  function add(
    kind: Event["kind"],
    batonVersion: number,
    offset: number,
    turnId: string,
    role: Event["role"],
    extra: Partial<Event> = {},
  ) {
    const event = {
      ...cueTemplate,
      sequence: events.length + 1,
      kind,
      batonVersion,
      occurredAt: start + offset,
      recordingOffsetMs: offset,
      role,
      turnId,
      sceneVersion: undefined,
      ...extra,
    };
    events.push(event);
    return event;
  }
  const turns: Row[] = [];
  const jobs: Row[] = [];
  const scenes: Row[] = [];
  for (let version = 1; version <= count; version++) {
    const turnId = `turn-${version}`;
    const jobId = `image-job-${version}`;
    const sceneId = `scene-${version}`;
    const role = version % 2 === 1 ? "remote" : "child";
    const nextRole = role === "remote" ? "child" : "remote";
    const openedBatonVersion = 1 + (version - 1) * 3;
    const offset = 100 + (version - 1) * Math.floor(800 / count);
    const started = add("turn_started", openedBatonVersion + 1, offset, turnId, role);
    const submitted = add("turn_submitted", openedBatonVersion + 2, offset + 4, turnId, role);
    const cue = add("scene_published", openedBatonVersion + 3, offset + 8, turnId, role, {
      sceneVersion: version,
    });
    add("baton_passed", cue.batonVersion, cue.recordingOffsetMs, turnId, role);
    add("baton_open", cue.batonVersion, cue.recordingOffsetMs, `turn-${version + 1}`, nextRole);
    scenes.push({
      ...f.tables.chapterTurnScenes[0],
      _id: sceneId,
      turnId,
      version,
      publishedAt: cue.occurredAt,
      ...(version <= linkedCount ? { illustrationJobId: jobId } : {}),
    });
    if (version > linkedCount) continue;
    const image = {
      key: chapterIllustrationKey(digest([scope.environment, scope.chapterId, turnId])),
      version: `saved-image-${version}`,
      contentType: "image/webp" as const,
      byteLength: 115 + version,
      width: 32,
      height: 24,
      sha256: digest(["synthetic-approved-image", version]),
    };
    turns.push({
      _id: turnId,
      ...scope,
      schemaVersion: 1,
      role,
      openedBatonVersion,
      state: {
        kind: "published",
        sceneId,
        publishedAt: cue.occurredAt,
        interval: {
          authorityRevision: 3,
          startedAt: started.occurredAt,
          startOffsetMs: started.recordingOffsetMs,
          endedAt: submitted.occurredAt,
          endOffsetMs: submitted.recordingOffsetMs,
        },
      },
    });
    jobs.push({
      _id: jobId,
      ...scope,
      schemaVersion: 1,
      turnId,
      batonVersion: submitted.batonVersion,
      processingMode: "synthetic",
      status: "published",
      terminalAt: cue.occurredAt,
      attempt: 1,
      illustration: image,
      "illustration.key": image.key,
      illustrationLocalStoreId: localStoreId,
      settlements: [
        {
          outcome: "finished",
          attempt: 1,
          sceneDigest: digest(["garden", marker, false, [image.sha256, image.version]]),
          usage: chapterTurnStages.map((stage) => ({
            stage,
            provider: "fixture",
            model: "synthetic-v1",
            status: "succeeded",
            unit: stage === "stt" ? "audio_ms" : "request",
            units: stage === "stt" ? 8 : 1,
            costMicros: 0,
          })),
        },
      ],
    });
  }
  const last = events.at(-1)!;
  add("turn_cancelled", last.batonVersion + 1, 990, last.turnId!, last.role, { reason: "closed" });
  add("baton_locked", last.batonVersion + 1, 990, last.turnId!, last.role, { reason: "closed" });
  f.tables.chapterTurnScenes = scenes;
  f.tables.chapterTurns = turns;
  f.tables.chapterTurnJobs = jobs;
  f.tables.chapterReplayBoundaries[0].ledger = {
    setupId: "setup",
    authorityRevision: 3,
    closedSequence: events.length,
    events,
  };
}

async function requestProfileRemoval(f: Fixture) {
  await f.db.insert("dataRemovalRequests", {
    requestedByUserId: OWNER_ID,
    profileId: scope.profileId,
    status: "requested",
    scope: "profile",
    requestedAt: now,
  });
}

function claimed(result: Result): Claim {
  if (!result || typeof result !== "object" || !("source" in result))
    throw new Error("No chapter lease");
  return result;
}

function orphaned(result: Result): Orphan {
  if (!result || typeof result !== "object" || !("orphanId" in result))
    throw new Error("No orphan lease");
  return result;
}

function signal() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

function drafts(lease: ChapterCompositionLease, scenes?: ReviewedChapterScene[]) {
  if (scenes) {
    return scenes.flatMap(
      (scene): Extract<ChapterCompositionCommand, { op: "assets" }>["assets"] => {
        const stem = `composition-assets/test/${lease.attemptId}/${scene.sceneVersion}`;
        const base = { objectVersion: "immutable-version", sceneVersion: scene.sceneVersion };
        const image = scene.illustration?.image;
        const vtt = Buffer.from(compositionSceneCaption(scene));
        return [
          {
            ...base,
            kind: "scene",
            objectKey: stem + (image ? ".webp" : ".png"),
            sha256: image?.sha256 ?? hash,
            sizeBytes: image?.byteLength ?? 100,
          },
          {
            ...base,
            kind: "captions",
            objectKey: stem + ".vtt",
            sha256: createHash("sha256").update(vtt).digest("hex"),
            sizeBytes: vtt.byteLength,
          },
        ];
      },
    );
  }
  const base = {
    sha256: hash,
    sizeBytes: 100,
    objectVersion: "immutable-version",
    sceneVersion: 1,
  };
  const stem = `composition-assets/test/${lease.attemptId}/1`;
  const vtt = Buffer.from(`WEBVTT\n\n00:00:00.400 --> 00:00:01.000\n${marker}\n`);
  return [
    { ...base, kind: "scene", objectKey: stem + ".png" },
    {
      ...base,
      kind: "captions",
      objectKey: stem + ".vtt",
      sha256: createHash("sha256").update(vtt).digest("hex"),
      sizeBytes: vtt.byteLength,
    },
  ] as const;
}

function draft({
  objectKey,
  sha256,
  sizeBytes,
}: {
  objectKey: string;
  sha256: string;
  sizeBytes: number;
}) {
  return { objectKey, sha256, sizeBytes };
}

async function prepareStage(fixt: Fixture, lease: ChapterCompositionLease, assets = drafts(lease)) {
  const run = fixt.run;
  expect(await run({ op: "intent", lease, kind: "asset", objects: assets.map(draft) })).toBe(true);
  for (const asset of assets) {
    expect(
      await run({
        op: "object",
        lease,
        object: { ...draft(asset), objectVersion: asset.objectVersion },
      }),
    ).toBe(true);
  }
  const projection = claimed(await run({ op: "assets", lease, assets: [...assets] }));
  const built = buildChapterManifest(projection.source);
  expect(built).toHaveProperty("status", "built");
  if (built.status !== "built") throw new Error(built.code);
  const { manifest } = built;
  const keys = chapterRenderStagingKeys(manifest, lease.leaseId, stageId);
  const receipt = {
    schemaVersion: 1,
    binding: manifest.binding,
    manifestSha256: manifest.sha256,
    manifestVersion: 1,
    attemptId: lease.attemptId,
    leaseId: lease.leaseId,
    stageId,
    video: { objectKey: keys.videoKey, objectVersion: "stage-video", sha256: hash, sizeBytes: 200 },
    captions: {
      objectKey: keys.captionsKey,
      objectVersion: "stage-vtt",
      sha256: hash,
      sizeBytes: 50,
    },
    thumbnail: {
      objectKey: keys.thumbnailKey,
      objectVersion: "stage-thumbnail",
      sha256: "b".repeat(64),
      sizeBytes: 300,
    },
  } satisfies ChapterCompositionFinalVerification["receipt"];
  const objects = [receipt.video, receipt.captions, receipt.thumbnail];
  const intent = {
    op: "intent",
    lease,
    kind: "stage",
    stageId,
    manifestSha256: manifest.sha256,
    objects: objects.map(draft),
  } as const;
  return { manifest, receipt, objects, intent };
}

async function stage(fixt: Fixture, lease: ChapterCompositionLease, assets = drafts(lease)) {
  const {
    manifest,
    receipt,
    objects,
    intent: stageIntent,
  } = await prepareStage(fixt, lease, assets);
  const run = fixt.run;
  expect(await run(stageIntent)).toBe(true);
  for (const object of objects) {
    expect(await run({ op: "object", lease, object })).toBe(true);
  }
  expect(await run({ op: "receipt", lease, receipt })).toBe(true);
  const verified = {
    status: "verified",
    schemaVersion: 1,
    receipt,
    durationMs: 1000,
    render: manifest.render,
    timing: {
      videoStartMs: 0,
      videoEndMs: 1000,
      audioStartMs: 0,
      audioEndMs: 1000,
      startSkewMs: 0,
      endSkewMs: 0,
      driftMs: 0,
    },
    captionCueCount: assets.length / 2,
    decoded: true,
    privateImmutable: true,
    scratchRemoved: true,
  } as const;
  const finalObjects = {
    video: { ...receipt.video, objectKey: manifest.output.videoKey, objectVersion: "final-video" },
    captions: {
      ...receipt.captions,
      objectKey: manifest.output.captionsKey,
      objectVersion: "final-vtt",
    },
    thumbnail: {
      ...receipt.thumbnail,
      objectKey: manifest.output.thumbnailKey,
      objectVersion: "final-thumbnail",
    },
  };
  const intent = {
    op: "intent",
    lease,
    kind: "final",
    stageId,
    manifestSha256: manifest.sha256,
    objects: Object.values(finalObjects).map(draft),
  } as const;
  return { verified, finalObjects, intent: { ...intent, objects: [...intent.objects] } };
}

async function preparePublication(
  fixt: Fixture,
  lease: ChapterCompositionLease,
  assets = drafts(lease),
) {
  const { verified, finalObjects, intent } = await stage(fixt, lease, assets);
  expect(await fixt.run(intent)).toBe(false);
  expect(await fixt.run({ op: "stageVerified", lease, verification: verified })).toBe(true);
  expect(await fixt.run(intent)).toBe(true);
  for (const object of Object.values(finalObjects)) {
    expect(await fixt.run({ op: "object", lease, object })).toBe(true);
  }
  return { ...verified, finalObjects };
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CHAPTER_COMPOSITION_WORKER_SECRET", secret);
  vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", undefined);
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("sealed chapter composition", () => {
  it("gives a single concurrent lease and preserves the STOPPED snapshot and credit settlement", async () => {
    const f = fixture();
    const barrier = signal();
    const entered = signal();
    const read = authority.readInputs.getMockImplementation();
    authority.readInputs.mockImplementationOnce(async () => {
      entered.release();
      await barrier.wait;
      return read?.();
    });
    const before = f.snapshot();
    const first = f.run({ op: "claim" });
    await entered.wait;
    const second = f.run({ op: "claim" });
    barrier.release();
    const claim = claimed(await first);
    expect(await second).toBeNull();
    expect(f.tables.chapterCompositionOutbox[0].computeAttempts).toEqual([
      { attemptId: claim.lease.attemptId, claimedAt: now, observations: [], sealed: false },
    ]);
    expect(claim.source.chapter).toEqual({ status: "STOPPED", retention: "retained", version: 6 });
    expect(claim.source.ledger.authorityRevision).toBe(3);
    expect(f.tables.chapterCompositionOutbox[0].sceneSha256).toBe(
      digest([
        {
          art: "garden",
          caption: marker,
          interval: { endMs: 1000, startMs: 400 },
          sceneVersion: 1,
          speaker: "narrator",
          turnId: "turn",
        },
      ]),
    );
    expect(claim.source.verifiedSegments).toEqual(before.chapterReplayBoundaries[0].inputs);
    expect(f.tables.chapterReplayBoundaries).toEqual(before.chapterReplayBoundaries);
    expect(f.tables.chapterCreditLedger).toEqual(before.chapterCreditLedger);
    expect(f.tables.chapters).toMatchObject([
      { status: "COMPOSING", version: 7 },
      { _id: "legacy", status: "STOPPED", version: 1 },
    ]);
  });

  it("rolls back the claim and its compute entry if the chapter transition throws", async () => {
    const f = fixture();
    const before = f.snapshot();
    const patch = f.db.patch;
    const rejectChapter = vi.spyOn(f.db, "patch").mockImplementation(async (id, changes) => {
      if (id === "chapter") throw new Error("synthetic claim rollback");
      return patch(id, changes);
    });
    await expect(f.run({ op: "claim" })).rejects.toThrow("synthetic claim rollback");
    expect(f.snapshot()).toEqual(before);
    rejectChapter.mockRestore();
    const { lease } = claimed(await f.run({ op: "claim" }));
    expect(f.tables.chapterCompositionOutbox[0].computeAttempts).toEqual([
      { attemptId: lease.attemptId, claimedAt: now, observations: [], sealed: false },
    ]);
  });

  it("recovers expired leases with a new attempt and dead letters after bounded retries", async () => {
    const f = fixture();
    const first = claimed(await f.run({ op: "claim" }));
    const report = {
      op: "compute",
      lease: first.lease,
      observations: [{ stage: "render", cpuMicros: 1250 }],
      sealed: false,
    } satisfies ChapterCompositionCommand;
    expect(await f.run(report)).toBe(true);
    const expired = now + 60_000;
    expect(await f.run({ op: "heartbeat", lease: first.lease }, expired - 1)).toEqual({
      leaseUntil: expired + 59_999,
    });
    const due = expired + 59_999;
    expect(await f.run({ op: "load", lease: first.lease }, due)).toBeNull();
    expect(await f.run(report, due)).toBe(false);
    expect(await f.recover(due)).toBe(1);
    expect(await f.run({ op: "claim" }, due + 14_999)).toBeNull();
    const second = claimed(await f.run({ op: "claim" }, due + 15_000));
    expect(await f.run(report, due + 15_000)).toBe(false);
    expect(second.lease.attemptId).not.toBe(first.lease.attemptId);
    expect(second.source.chapter).toEqual(first.source.chapter);
    expect(
      await f.run(
        { op: "fail", lease: first.lease, code: "transient", retryable: true },
        due + 15_000,
      ),
    ).toBe(false);
    expect(
      await f.run(
        { op: "fail", lease: second.lease, code: "transient", retryable: true },
        due + 15_000,
      ),
    ).toBe(true);
    const third = claimed(await f.run({ op: "claim" }, due + 45_000));
    expect(await f.recover(due + 105_000)).toBe(1);
    expect(await f.run({ op: "claim" }, due + 200_000)).toBeNull();
    expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({
      status: "DEAD_LETTER",
      attempt: 3,
      failureCode: "lease_expired",
      computeAttempts: [
        {
          attemptId: first.lease.attemptId,
          claimedAt: now,
          observations: report.observations,
          sealed: false,
          terminalAt: due,
          outcome: "expired",
        },
        {
          attemptId: second.lease.attemptId,
          claimedAt: due + 15_000,
          observations: [],
          sealed: false,
          terminalAt: due + 15_000,
          outcome: "failed",
        },
        {
          attemptId: third.lease.attemptId,
          claimedAt: due + 45_000,
          observations: [],
          sealed: false,
          terminalAt: due + 105_000,
          outcome: "expired",
        },
      ],
    });
    expect(f.tables.chapters[0]).toMatchObject({ status: "COMPOSITION_FAILED", version: 8 });
    expect(await f.run({ op: "load", lease: third.lease }, due + 105_000)).toBeNull();
  });

  it("accepts cumulative CPU observations, deduplicates lost replies and freezes the sealed snapshot", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const render = { stage: "render", cpuMicros: 1250 } as const;
    const probe = { stage: "replayProbe", cpuMicros: null } as const;
    const report = {
      op: "compute",
      lease,
      observations: [render],
      sealed: false,
    } satisfies ChapterCompositionCommand;
    expect(await f.run(report, now + 1)).toBe(true);
    const afterFirst = f.snapshot();
    expect(await f.run(report, now + 2)).toBe(true);
    expect(f.snapshot()).toEqual(afterFirst);

    const append = { ...report, observations: [render, probe] };
    expect(await f.run(append, now + 3)).toBe(true);
    const afterAppend = f.snapshot();
    expect(await f.run(report, now + 4)).toBe(false);
    expect(
      await f.run({ ...append, observations: [{ ...render, cpuMicros: 0 }, probe] }, now + 4),
    ).toBe(false);
    expect(f.snapshot()).toEqual(afterAppend);

    const seal = { ...append, sealed: true };
    expect(await f.run(seal, now + 5)).toBe(true);
    const afterSeal = f.snapshot();
    expect(await f.run(seal, now + 6)).toBe(true);
    expect(await f.run(append, now + 6)).toBe(false);
    expect(await f.run({ ...seal, observations: [render, probe, render] }, now + 6)).toBe(false);
    expect(f.snapshot()).toEqual(afterSeal);
    expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({
      status: "RUNNING",
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      computeAttempts: [
        { attemptId: lease.attemptId, claimedAt: now, observations: [render, probe], sealed: true },
      ],
    });
    expect(f.tables.chapterReplayPublications).toEqual([]);
  });

  it("rejects CPU reports under a wrong lease, quarantine or a purged job", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const report = {
      op: "compute",
      lease,
      observations: [{ stage: "render", cpuMicros: 0 }],
      sealed: true,
    } satisfies ChapterCompositionCommand;
    expect(await f.run({ ...report, lease: { ...lease, leaseId: `${lease.leaseId}-old` } })).toBe(
      false,
    );
    expect(await f.run(report)).toBe(true);
    await requestProfileRemoval(f);
    const quarantined = f.snapshot();
    expect(await f.run(report)).toBe(false);
    expect(f.snapshot()).toEqual(quarantined);

    expect(await f.run({ op: "load", lease })).toBeNull();
    expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({
      status: "CANCELLED",
      computeAttempts: [
        { observations: report.observations, terminalAt: now, outcome: "cancelled" },
      ],
    });
    await f.db.delete(lease.jobId);
    const purged = f.snapshot();
    expect(await f.run(report)).toBe(false);
    expect(f.snapshot()).toEqual(purged);
  });

  it("leaves a legacy in-flight attempt unmeasured and starts history with the next claim", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    await f.db.patch(lease.jobId, { computeAttempts: undefined });
    expect(
      await f.run({
        op: "compute",
        lease,
        observations: [{ stage: "render", cpuMicros: 1 }],
        sealed: true,
      }),
    ).toBe(false);
    expect(await f.run({ op: "fail", lease, code: "transient", retryable: true })).toBe(true);
    expect(f.tables.chapterCompositionOutbox[0].computeAttempts).toBeUndefined();
    const retryAt = now + 15_000;
    const retry = claimed(await f.run({ op: "claim" }, retryAt));
    expect(f.tables.chapterCompositionOutbox[0].computeAttempts).toEqual([
      { attemptId: retry.lease.attemptId, claimedAt: retryAt, observations: [], sealed: false },
    ]);
  });

  it.each([
    "call revision",
    "recording-start revision",
    "recording version",
    "consent or membership",
    "deletion",
  ] as const)("refuses the initial claim when %s changed", async (change) => {
    const f = fixture();
    if (change === "call revision") await f.db.patch("call", { authorityRevision: 5 });
    if (change === "recording-start revision")
      await f.db.patch("recording", { startAuthorityRevision: 4 });
    if (change === "recording version") await f.db.patch("recording", { version: 4 });
    if (change === "consent or membership") authority.readInputs.mockResolvedValue(null);
    if (change === "deletion") {
      const control = fixture();
      expect(claimed(await control.run({ op: "claim" })).source.scope.chapterId).toBe(
        scope.chapterId,
      );
      await requestProfileRemoval(f);
    }
    expect(await f.run({ op: "claim" })).toBeNull();
    expect(f.tables.chapterReplayPublications).toEqual([]);
    expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({ status: "CANCELLED", attempt: 0 });
  });

  it("preserves a historical STOPPED row for the existing credit settlement repair", async () => {
    const f = fixture();
    const settlement = f.tables.chapterCreditLedger[0];
    await f.db.delete(settlement._id);
    expect(await f.run({ op: "claim" })).toBeNull();
    expect(f.tables.chapters[0]).toMatchObject({ status: "STOPPED", version: 6 });
    expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({ status: "PENDING", attempt: 0 });
    expect(f.tables.chapterCreditLedger).toEqual([]);
    f.tables.chapterCreditLedger.push(settlement);
    expect(await f.run({ op: "claim" }, now + 59_999)).toBeNull();
    expect(claimed(await f.run({ op: "claim" }, now + 60_000)).source.chapter.version).toBe(6);
    expect(await f.run({ op: "claim" }, now + 60_000)).toBeNull();
    expect(f.tables.chapterCreditLedger).toEqual([settlement]);
  });

  it("claims an eligible chapter behind a deferred historical row", async () => {
    const f = fixture();
    const oldScope = {
      callId: "historical-call",
      chapterId: "legacy",
      recordingId: "historical-recording",
    };
    const oldInputs = (f.tables.chapterReplayBoundaries[0].inputs as VerifiedChapterInput[]).map(
      (input) => ({ ...input, binding: { ...input.binding, ...oldScope } }),
    );
    const events = tape().map((event) => ({
      ...event,
      callId: oldScope.callId,
      chapterId: oldScope.chapterId,
    }));
    await f.db.patch("legacy", { version: 6 });
    f.tables.callSessions.push({
      ...f.tables.callSessions[0],
      ...oldScope,
      _id: oldScope.callId,
    });
    f.tables.chapterRecordings.push({
      ...f.tables.chapterRecordings[0],
      ...oldScope,
      _id: oldScope.recordingId,
    });
    f.tables.chapterTurnScenes.push({
      ...f.tables.chapterTurnScenes[0],
      chapterId: oldScope.chapterId,
      _id: "old-scene",
    });
    f.tables.chapterReplayBoundaries.push({
      ...f.tables.chapterReplayBoundaries[0],
      ...oldScope,
      _id: "old-seal",
      inputs: oldInputs,
      ledger: { setupId: "setup", authorityRevision: 3, closedSequence: events.length, events },
    });
    f.tables.chapterCompositionOutbox.push({
      ...f.tables.chapterCompositionOutbox[0],
      _id: "old-outbox",
      boundaryId: "old-seal",
      chapterId: oldScope.chapterId,
      idempotencyKey: "compose:legacy:1",
      notBefore: now - 1,
    });
    const read = authority.readInputs.getMockImplementation();
    authority.readInputs.mockImplementation(async (_ctx: unknown, recordingId: unknown) =>
      recordingId === oldScope.recordingId ? structuredClone(oldInputs) : read?.(),
    );

    expect(claimed(await f.run({ op: "claim" })).source.scope.chapterId).toBe("chapter");
    expect(f.tables.chapterCompositionOutbox[1]).toMatchObject({
      status: "PENDING",
      attempt: 0,
      notBefore: now + 60_000,
    });
    expect(f.tables.chapters[1]).toMatchObject({ status: "STOPPED", version: 6 });
    expect(f.tables.chapterCreditLedger).toHaveLength(1);
  });

  it.each(["missing", "conflicting"] as const)(
    "blocks publication with a %s settlement receipt",
    async (condition) => {
      const f = fixture();
      const { lease } = claimed(await f.run({ op: "claim" }));
      const verification = await preparePublication(f, lease);
      if (condition === "missing") await f.db.delete("consumption");
      else
        await f.db.insert("chapterCreditLedger", {
          ...f.tables.chapterCreditLedger[0],
          callId: "different-call",
        });
      const entries = f.snapshot().chapterCreditLedger;
      expect(await f.run({ op: "commit", lease, verification })).toBe(false);
      expect(f.tables.chapterReplayPublications).toEqual([]);
      expect(f.tables.chapterCreditLedger).toEqual(entries);
      expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({
        status: "DEAD_LETTER",
        failureCode: "credit_unsettled",
      });
    },
  );

  it("rejects unregistered assets, digest changes and scene edits under a lease", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const assets = drafts(lease);
    expect(await f.run({ op: "assets", lease, assets: [...assets] })).toBeNull();
    expect(
      await f.run({
        op: "intent",
        lease,
        kind: "asset",
        objects: [draft({ ...assets[0], objectKey: privateKey })],
      }),
    ).toBe(false);
    expect(
      await f.run({
        op: "intent",
        lease,
        kind: "asset",
        objects: [{ ...draft(assets[1]), sha256: "b".repeat(64) }],
      }),
    ).toBe(false);
    expect(await f.run({ op: "intent", lease, kind: "asset", objects: assets.map(draft) })).toBe(
      true,
    );
    expect(
      await f.run({
        op: "object",
        lease,
        object: { ...draft(assets[0]), objectVersion: "v1", sha256: "b".repeat(64) },
      }),
    ).toBe(false);
    await f.db.patch("scene", {
      caption: "The sparkle lights up a trail of tiny stars hiding in the clouds.",
    });
    expect(await f.run({ op: "load", lease })).toBeNull();
    expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({ status: "CANCELLED" });
  });

  it("uses the same failure outcome after response loss and retries verification outages", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const observations = [{ stage: "thumbnail", cpuMicros: null }] satisfies Extract<
      ChapterCompositionCommand,
      { op: "compute" }
    >["observations"];
    const report = { op: "compute", lease, observations, sealed: true } as const;
    expect(await f.run(report)).toBe(true);
    const command = { op: "fail", lease, code: "verification_failed", retryable: true } as const;
    expect(await f.run(command)).toBe(true);
    const afterFailure = f.snapshot();
    expect(await f.run(command)).toBe(true);
    expect(f.snapshot()).toEqual(afterFailure);
    const retryAt = now + 15_000;
    const retry = claimed(await f.run({ op: "claim" }, retryAt));
    expect(retry.lease.attemptId).not.toBe(lease.attemptId);
    expect(await f.run(command, retryAt)).toBe(false);
    expect(await f.run(report, retryAt)).toBe(false);
    expect(f.tables.chapterCompositionOutbox[0].computeAttempts).toEqual([
      {
        attemptId: lease.attemptId,
        claimedAt: now,
        observations,
        sealed: true,
        terminalAt: now,
        outcome: "failed",
      },
      { attemptId: retry.lease.attemptId, claimedAt: retryAt, observations: [], sealed: false },
    ]);
  });

  it("requires a distinct, bounded and exactly pinned staging thumbnail", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const { receipt, intent } = await prepareStage(f, lease);
    const { video, captions, thumbnail } = receipt;
    const receiptCommand = { op: "receipt", lease, receipt } as const;
    const legacyReceipt: Partial<typeof receipt> = { ...receipt };
    delete legacyReceipt.thumbnail;
    expect(
      chapterCompositionCommandSchema.safeParse({ ...receiptCommand, receipt: legacyReceipt })
        .success,
    ).toBe(false);
    expect(await f.run({ ...intent, objects: [draft(video), draft(captions)] })).toBe(false);
    const oversized = { ...thumbnail, sizeBytes: 262145 };
    expect(
      await f.run({ ...intent, objects: [draft(video), draft(captions), draft(oversized)] }),
    ).toBe(false);
    expect(
      chapterCompositionCommandSchema.safeParse({
        ...receiptCommand,
        receipt: { ...receipt, thumbnail: oversized },
      }).success,
    ).toBe(false);
    expect(await f.run(intent)).toBe(true);
    for (const object of [video, captions]) {
      expect(await f.run({ op: "object", lease, object })).toBe(true);
    }
    expect(await f.run(receiptCommand)).toBe(false);
    expect(await f.run({ op: "object", lease, object: thumbnail })).toBe(true);
    for (const badReceipt of [
      { ...receipt, thumbnail: captions, captions: thumbnail },
      { ...receipt, thumbnail: { ...thumbnail, objectVersion: "a-different-version" } },
    ]) {
      expect(await f.run({ ...receiptCommand, receipt: badReceipt })).toBe(false);
    }
    expect(await f.run(receiptCommand)).toBe(true);
  });

  it("requires all exact final versions and commits just once across concurrent deliveries", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const { verified, finalObjects, intent } = await stage(f, lease);
    expect(
      await f.run({ op: "stageVerified", lease, verification: { ...verified, durationMs: 2000 } }),
    ).toBe(false);
    expect(await f.run({ op: "stageVerified", lease, verification: verified })).toBe(true);
    expect(await f.run({ ...intent, objects: intent.objects.slice(0, 2) })).toBe(false);
    expect(
      await f.run({
        ...intent,
        objects: [
          draft(finalObjects.video),
          draft({ ...finalObjects.captions, objectKey: finalObjects.thumbnail.objectKey }),
          draft({ ...finalObjects.thumbnail, objectKey: finalObjects.captions.objectKey }),
        ],
      }),
    ).toBe(false);
    expect(await f.run(intent)).toBe(true);
    expect(await f.run({ op: "object", lease, object: finalObjects.video })).toBe(true);
    const command = { op: "commit", lease, verification: { ...verified, finalObjects } } as const;
    expect(await f.run(command)).toBe(false);
    expect(await f.run({ op: "object", lease, object: finalObjects.captions })).toBe(true);
    expect(claimed(await f.run({ op: "load", lease })).finalObjects).toBeNull();
    expect(await f.run(command)).toBe(false);
    expect(await f.run({ op: "object", lease, object: finalObjects.thumbnail })).toBe(true);
    expect(claimed(await f.run({ op: "load", lease })).finalObjects).toEqual(finalObjects);
    const wrongVersion = {
      ...command,
      verification: {
        ...command.verification,
        finalObjects: {
          ...finalObjects,
          thumbnail: { ...finalObjects.thumbnail, objectVersion: "wrong" },
        },
      },
    };
    const { video, captions } = finalObjects;
    expect(
      chapterCompositionCommandSchema.safeParse({
        ...command,
        verification: { ...command.verification, finalObjects: { video, captions } },
      }).success,
    ).toBe(false);
    expect(await f.run(wrongVersion)).toBe(false);
    expect(f.tables.vaultInventories).toEqual([]);
    expect(await Promise.all([f.run(command), f.run(command)])).toEqual([true, true]);
    expect(await f.run(wrongVersion)).toBe(false);
    expect(f.tables.chapterReplayPublications).toHaveLength(1);
    expect(f.tables.chapterReplayPublications[0]).toMatchObject({
      ...finalObjects,
      schemaVersion: 2,
      chapterVersion: 8,
    });
    expect(f.tables.chapters[0]).toMatchObject({ status: "READY", version: 8 });
    expect(f.tables.vaultInventories).toEqual([
      expect.objectContaining({
        schemaVersion: 1,
        environment: scope.environment,
        familyId: scope.familyId,
        generation: 1,
      }),
    ]);
    expect(f.tables.vaultInventories[0].snapshot).toBeUndefined();
    expect(f.tables.auditLogs).toHaveLength(1);
    expect(f.tables.chapterCreditLedger).toHaveLength(1);
  });

  it("advances only the publishing family and environment and counts all three verified objects", async () => {
    const f = fixture();
    const warm = {
      _id: "inventory",
      schemaVersion: 1,
      familyId: scope.familyId,
      environment: scope.environment,
      generation: 6,
      snapshot: { generation: 6, usedBytes: 1_000, calculatedAt: now - 1 },
    };
    const otherFamily = { ...warm, _id: "other-family-inventory", familyId: "other-family" };
    const otherEnvironment = { ...warm, _id: "development-inventory", environment: "development" };
    f.tables.vaultInventories.push(...structuredClone([warm, otherFamily, otherEnvironment]));
    const { lease } = claimed(await f.run({ op: "claim" }));
    const verification = await preparePublication(f, lease);
    const command = { op: "commit", lease, verification } as const;

    expect(await f.run(command)).toBe(true);
    expect(await f.run(command, now + 1)).toBe(true);
    expect(f.tables.vaultInventories).toHaveLength(3);
    expect(f.tables.vaultInventories[0]).toMatchObject({
      generation: 7,
      snapshot: { generation: 7, usedBytes: 1_550, calculatedAt: now },
    });
    expect(f.tables.vaultInventories.slice(1)).toEqual([otherFamily, otherEnvironment]);
  });

  it.each([
    { change: "none", expectedStatus: "READY" },
    { change: "revocation", expectedStatus: "COMPOSITION_FAILED" },
    { change: "profile deletion", expectedStatus: "COMPOSITION_FAILED" },
    { change: "profile deletion with chapter already deleting", expectedStatus: "DELETING" },
  ] as const)(
    "rechecks authority before publication with $change",
    async ({ change, expectedStatus }) => {
      const f = fixture();
      const { lease } = claimed(await f.run({ op: "claim" }));
      const verification = await preparePublication(f, lease);
      if (change === "none") {
        expect(await f.run({ op: "commit", lease, verification })).toBe(true);
        expect(f.tables.chapterReplayPublications).toHaveLength(1);
      } else {
        if (change === "revocation") authority.readInputs.mockResolvedValue(null);
        else await requestProfileRemoval(f);
        if (expectedStatus === "DELETING") {
          await f.db.patch("chapter", { status: "DELETING", version: 8 });
        }
        expect(await f.run({ op: "commit", lease, verification })).toBe(false);
        expect(f.tables.chapterReplayPublications).toEqual([]);
        expect(f.tables.vaultInventories).toEqual([]);
        expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({
          status: "CANCELLED",
          failureCode: "authority_lost",
        });
      }
      expect(f.tables.chapters[0].status).toBe(expectedStatus);
    },
  );

  it("rolls back READY, publication, inventory and retained object flags on a terminal transaction error", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const observations = [{ stage: "render" as const, cpuMicros: 1250 }];
    const report = { op: "compute", lease, observations, sealed: false } as const;
    expect(await f.run(report)).toBe(true);
    const verification = await preparePublication(f, lease);
    const before = f.snapshot();
    const insert = f.db.insert;
    const rejectAudit = vi.spyOn(f.db, "insert").mockImplementation(async (table, value) => {
      if (table === "auditLogs") throw new Error("synthetic rollback");
      return insert(table, value);
    });
    const command = { op: "commit", lease, verification } as const;
    await expect(f.run(command)).rejects.toThrow("synthetic rollback");
    expect(f.snapshot()).toEqual(before);
    expect(f.db.calls.insert.some(({ table }) => table === "vaultInventories")).toBe(true);
    rejectAudit.mockRestore();
    expect(await f.run(command, now + 1)).toBe(true);
    expect(await f.run({ ...report, sealed: true }, now + 2)).toBe(false);
    expect(f.tables.chapterCompositionOutbox[0].computeAttempts).toEqual([
      {
        attemptId: lease.attemptId,
        claimedAt: now,
        observations,
        sealed: false,
        terminalAt: now + 1,
        outcome: "committed",
      },
    ]);
    expect(f.tables.vaultInventories).toEqual([expect.objectContaining({ generation: 1 })]);
  });

  it("claims a crash orphan after the grace period and fences exact-version cleanup retries", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const object = draft(drafts(lease)[0]);
    expect(await f.run({ op: "intent", lease, kind: "asset", objects: [object] })).toBe(true);
    // The worker stopped after its create-only write and before its version receipt.
    expect(await f.recover(now + 60_000)).toBe(1);
    const due = now + 21 * 60_000;
    expect(await f.run({ op: "claimOrphan" }, due - 1)).toBeNull();
    const cleanup = orphaned(await f.run({ op: "claimOrphan" }, due));
    expect(cleanup.object).toEqual(object);
    const { orphanId, cleanupLeaseId } = cleanup;
    const exact = { orphanId, cleanupLeaseId, objectVersion: "recovered-v1" };
    expect(await f.run({ op: "completeOrphan", ...exact }, due)).toBe(false);
    expect(await f.run({ op: "authorizeOrphan", ...exact }, due)).toBe(true);
    expect(
      await f.run({ op: "authorizeOrphan", ...exact, objectVersion: "other-version" }, due),
    ).toBe(false);
    const renewed = orphaned(await f.run({ op: "claimOrphan" }, due + 60_000));
    expect(renewed.object.objectVersion).toBe("recovered-v1");
    expect(await f.run({ op: "completeOrphan", ...exact }, due + 60_000)).toBe(false);
    const retry = { ...exact, cleanupLeaseId: renewed.cleanupLeaseId };
    expect(await f.run({ op: "authorizeOrphan", ...retry }, due + 60_000)).toBe(true);
    expect(await f.run({ op: "completeOrphan", ...retry }, due + 60_000)).toBe(true);
    expect(await f.run({ op: "completeOrphan", ...retry }, due + 60_001)).toBe(true);
  });

  it("protects each published pointer from orphan cleanup even if a write is open", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const verification = await preparePublication(f, lease);
    expect(await f.run({ op: "commit", lease, verification })).toBe(true);
    const published = f.tables.chapterCompositionWrites.filter(
      (row: Row) => row.state === "PUBLISHED",
    );
    expect(published).toHaveLength(3);
    for (const row of published) await f.db.patch(row._id, { state: "OPEN" });
    const due = now + 21 * 60_000;
    const orphans = [];
    for (let index = 0; index < 5; index++)
      orphans.push(orphaned(await f.run({ op: "claimOrphan" }, due)));
    expect(orphans.map(({ object }) => object.objectKey)).toEqual(
      expect.arrayContaining([
        verification.receipt.video.objectKey,
        verification.receipt.captions.objectKey,
        verification.receipt.thumbnail.objectKey,
        ...drafts(lease).map(({ objectKey }) => objectKey),
      ]),
    );
    expect(await f.run({ op: "claimOrphan" }, due)).toBeNull();
  });

  it("protects a historical publication pair and can clean up its historical staging writes", async () => {
    const f = fixture();
    const { lease } = claimed(await f.run({ op: "claim" }));
    const verification = await preparePublication(f, lease);
    expect(await f.run({ op: "commit", lease, verification })).toBe(true);
    const publication = f.tables.chapterReplayPublications[0];
    const job = f.tables.chapterCompositionOutbox[0];
    const { thumbnail: finalThumbnail, ...finalPair } = verification.finalObjects;
    const { thumbnail: stageThumbnail, ...stagePair } = verification.receipt;
    await f.db.patch(publication._id, { schemaVersion: 1, thumbnail: undefined });
    await f.db.patch(job._id, { stagingReceipt: stagePair, finalObjects: finalPair });
    for (const row of f.tables.chapterCompositionWrites.slice()) {
      if ([stageThumbnail.objectKey, finalThumbnail.objectKey].includes(String(row.objectKey))) {
        await f.db.delete(row._id);
      } else if (row.state === "PUBLISHED") {
        await f.db.patch(row._id, { state: "OPEN" });
      }
    }

    const due = now + 21 * 60_000;
    const obsolete = [];
    for (let index = 0; index < 4; index++) {
      obsolete.push(orphaned(await f.run({ op: "claimOrphan" }, due)).object.objectKey);
    }
    expect(obsolete).toEqual(
      expect.arrayContaining([
        stagePair.video.objectKey,
        stagePair.captions.objectKey,
        ...drafts(lease).map(({ objectKey }) => objectKey),
      ]),
    );
    expect(await f.run({ op: "claimOrphan" }, due)).toBeNull();
  });
  it("retries after a crash following final writes and reaps only the expired destination versions", async () => {
    const f = fixture();
    const first = claimed(await f.run({ op: "claim" }));
    const stale = await preparePublication(f, first.lease);
    expect(f.tables.chapterReplayPublications).toEqual([]);
    expect(await f.recover(now + 60_000)).toBe(1);

    const retryAt = now + 75_000;
    const retry = claimed(await f.run({ op: "claim" }, retryAt));
    expect(await f.run({ op: "commit", lease: first.lease, verification: stale }, retryAt)).toBe(
      false,
    );
    const current = await preparePublication(
      {
        ...f,
        run: (command, time = retryAt) => f.run(command, time),
      },
      retry.lease,
    );
    expect(current.finalObjects.video.objectKey).not.toBe(stale.finalObjects.video.objectKey);
    expect(await f.run({ op: "commit", lease: retry.lease, verification: current }, retryAt)).toBe(
      true,
    );

    const due = now + 21 * 60_000;
    const obsolete = [];
    for (let count = 0; count < 8; count++) {
      const orphan = orphaned(await f.run({ op: "claimOrphan" }, due));
      obsolete.push(orphan.object);
      const fence = {
        orphanId: orphan.orphanId,
        cleanupLeaseId: orphan.cleanupLeaseId,
        objectVersion: orphan.object.objectVersion ?? null,
      };
      expect(await f.run({ op: "authorizeOrphan", ...fence }, due)).toBe(true);
      expect(await f.run({ op: "completeOrphan", ...fence }, due)).toBe(true);
    }
    expect(obsolete).toEqual(expect.arrayContaining(Object.values(stale.finalObjects)));
    expect(await f.run({ op: "claimOrphan" }, due)).toBeNull();
    expect(f.tables.chapterReplayPublications).toEqual([
      expect.objectContaining(current.finalObjects),
    ]);
  });
});

describe("saved illustrations in sealed chapter composition", () => {
  it("pins mixed WebP, PNG and captions and recovers a lost asset or commit response", async () => {
    const f = fixture();
    reviewedCues(f, 2, 1);
    const { lease, scenes } = claimed(await f.run({ op: "claim" }));
    expect(scenes[0].illustration).toEqual({
      image: f.tables.chapterTurnJobs[0].illustration,
      localStoreId,
    });
    expect(scenes[1]).not.toHaveProperty("illustration");
    const assets = [...drafts(lease, scenes)];
    const [art, captions] = assets;
    const intent = { op: "intent", lease, kind: "asset", objects: assets.map(draft) } as const;
    const pin = { op: "assets", lease, assets } as const;
    for (const invalid of [
      { ...art, objectKey: art.objectKey.replace(/\.webp$/, ".png") },
      { ...art, sha256: hash },
      { ...art, sizeBytes: art.sizeBytes + 1 },
      { ...art, objectKey: art.objectKey.replace(lease.attemptId, "another-attempt") },
      { ...art, objectKey: scenes[0].illustration!.image.key },
    ]) {
      expect(await f.run({ ...intent, objects: [draft(invalid), draft(captions)] })).toBe(false);
      expect(await f.run({ ...pin, assets: [invalid, ...assets.slice(1)] })).toBeNull();
    }
    expect(f.tables.chapterCompositionWrites).toHaveLength(0);
    expect(await f.run(intent)).toBe(true);
    expect(
      await f.run({
        op: "object",
        lease,
        object: { ...draft(art), objectVersion: "wrong", sha256: hash },
      }),
    ).toBe(false);
    expect(await f.run(pin)).toBeNull();
    const verification = await preparePublication(f, lease, assets);
    const projected = claimed(await f.run(pin));
    expect(claimed(await f.run({ op: "load", lease })).source.assets).toEqual(
      projected.source.assets,
    );
    expect(
      projected.source.assets.map(({ format, sceneVersion, kind }) => [sceneVersion, kind, format]),
    ).toEqual([
      [1, "captions", "text/vtt"],
      [1, "scene", "image/webp"],
      [2, "captions", "text/vtt"],
      [2, "scene", "image/png"],
    ]);
    const command = { op: "commit", lease, verification } as const;
    expect(await f.run(command)).toBe(true);
    await f.db.delete(
      f.tables.chapterCompositionWrites.find((write) => write.objectKey === art.objectKey)!._id,
    );
    expect(await f.run(command)).toBe(true);
    expect(f.tables.chapterReplayPublications).toHaveLength(1);
  });

  it.each([
    "missing marker",
    "missing settlement",
    "missing configuration",
    "foreign store",
  ] as const)("refuses linked art with %s before granting a lease", async (condition) => {
    const f = fixture();
    reviewedCues(f, 1);
    const job = f.tables.chapterTurnJobs[0];
    switch (condition) {
      case "missing marker":
        delete job.illustrationLocalStoreId;
        break;
      case "missing settlement":
        job.settlements = [];
        break;
      case "missing configuration":
        vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", undefined);
        break;
      case "foreign store":
        vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", otherStoreId);
        break;
    }
    expect(await f.run({ op: "claim" })).toBeNull();
    expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({ status: "CANCELLED", attempt: 0 });
    expect(f.tables.chapterCompositionWrites).toHaveLength(0);
  });

  it.each(["image length", "receipt version", "store", "consent", "deletion"] as const)(
    "denies settlement after %s changes between verification and commit",
    async (condition) => {
      const f = fixture();
      reviewedCues(f, 1);
      const { lease, scenes } = claimed(await f.run({ op: "claim" }));
      const verification = await preparePublication(f, lease, drafts(lease, scenes));
      const saved = f.tables.chapterTurnJobs[0];
      switch (condition) {
        case "image length":
          saved.illustration = { ...scenes[0].illustration!.image, byteLength: 133 };
          break;
        case "receipt version": {
          const derivative = f.tables.chapterCompositionWrites.find(
            (write) => write.objectKey === drafts(lease, scenes)[0].objectKey,
          )!;
          derivative.objectVersion = "unregistered-version";
          break;
        }
        case "store":
          vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", otherStoreId);
          break;
        case "consent":
          authority.readInputs.mockResolvedValue(null);
          break;
        case "deletion":
          await requestProfileRemoval(f);
          break;
      }
      expect(await f.run({ op: "commit", lease, verification })).toBe(false);
      expect(await f.run({ op: "load", lease })).toBeNull();
      expect(f.tables.chapterReplayPublications).toHaveLength(0);
      expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({ status: "CANCELLED" });
    },
  );

  it("does not adopt a new valid image pin on a composition retry", async () => {
    const f = fixture();
    reviewedCues(f, 1);
    const { lease } = claimed(await f.run({ op: "claim" }));
    expect(await f.run({ op: "fail", lease, retryable: true, code: "transient" })).toBe(true);
    const job = f.tables.chapterTurnJobs[0];
    const image = {
      ...(job.illustration as NonNullable<ReviewedChapterScene["illustration"]>["image"]),
      version: "replaced-image",
      sha256: hash,
    };
    job.illustration = image;
    const [previous] = job.settlements as { sceneDigest: string }[];
    job.settlements = [
      {
        ...previous,
        sceneDigest: digest(["garden", marker, false, [image.sha256, image.version]]),
      },
    ];
    expect(await f.run({ op: "claim" }, now + 15_000)).toBeNull();
    expect(await f.run({ op: "load", lease }, now + 15_000)).toBeNull();
    expect(f.tables.chapterCompositionOutbox[0]).toMatchObject({ status: "CANCELLED", attempt: 1 });
  });

  it("reads the chapter authority once at the 48-cue limit and rejects the 49th cue before job reads", async () => {
    const f = fixture();
    reviewedCues(f, 48);
    const { lease, scenes } = claimed(await f.run({ op: "claim" }));
    const assets = [...drafts(lease, scenes)];
    expect(await f.run({ op: "intent", lease, kind: "asset", objects: assets.map(draft) })).toBe(
      true,
    );
    const versions = new Map(assets.map((asset) => [asset.objectKey, asset.objectVersion]));
    for (const receipt of f.tables.chapterCompositionWrites) {
      await f.db.patch(receipt._id, { objectVersion: versions.get(String(receipt.objectKey)) });
    }
    const pinned = claimed(await f.run({ op: "assets", lease, assets }));
    f.db.calls.get.length = 0;
    f.db.calls.take.length = 0;
    authority.readInputs.mockClear();
    authority.readTeardown.mockClear();
    const resumed = claimed(await f.run({ op: "load", lease }));
    expect(resumed.scenes).toHaveLength(48);
    expect(resumed.source.assets).toHaveLength(96);
    expect(resumed.source.assets).toEqual(pinned.source.assets);
    expect(authority.readInputs).toHaveBeenCalledTimes(1);
    expect(authority.readTeardown).toHaveBeenCalledTimes(1);
    expect(f.db.calls.get).toHaveLength(102);
    for (const id of ["seal", "call", "chapter", "recording", "family"]) {
      expect(f.db.calls.get.filter((key) => key === id)).toHaveLength(1);
    }
    expect(
      f.db.calls.take.filter(({ table }) => table === "chapterReplayBoundaries"),
    ).toMatchObject([{ limit: 2 }]);
    expect(f.db.calls.take.filter(({ table }) => table === "chapterTurnScenes")).toMatchObject([
      { limit: 49 },
    ]);
    const ownerQueries = f.db.calls.take.filter(({ table }) => table === "chapterTurnJobs");
    expect(ownerQueries).toHaveLength(48);
    expect(
      ownerQueries.every(({ limit, index }) => limit === 2 && index === "by_illustration_key"),
    ).toBe(true);
    const receiptQueries = f.db.calls.take.filter(
      ({ table }) => table === "chapterCompositionWrites",
    );
    expect(receiptQueries).toHaveLength(48);
    expect(
      receiptQueries.every(({ limit, index }) => limit === 2 && index === "by_object_key"),
    ).toBe(true);
    expect(f.db.calls.take).toHaveLength(99);
    const art = assets[0];
    const storedReceipt = f.tables.chapterCompositionWrites.find(
      (write) => write.objectKey === art.objectKey,
    )!;
    await f.db.patch(storedReceipt._id, { sizeBytes: art.sizeBytes + 1 });
    expect(await f.run({ op: "load", lease })).toBeNull();

    const excess = fixture();
    reviewedCues(excess, 49);
    expect(await excess.run({ op: "claim" })).toBeNull();
    expect(excess.db.calls.get.some((key) => key.startsWith("image-job-"))).toBe(false);
  });
});

describe("composition service ingress", () => {
  it("requires a dedicated bearer and sandbox, rejects oversized or invalid input, and returns no-store JSON", async () => {
    const runMutation = vi.fn((_ref: FunctionReference<"mutation">, _args: { body: string }) =>
      Promise.resolve(null),
    );
    const path = "/internal/chapter-composition";
    const match = http.lookup(path, "POST");
    if (!match) throw new Error("Missing composition ingress");
    const [handler] = match as unknown as [
      {
        _handler: (ctx: { runMutation: typeof runMutation }, request: Request) => Promise<Response>;
      },
    ];
    const post = (body: string, credential: string) =>
      handler._handler(
        { runMutation },
        new Request("https://synthetic.convex.site" + path, {
          method: "POST",
          headers: { authorization: "Bearer " + credential },
          body,
        }),
      );
    const body = JSON.stringify({ op: "claim" });
    expect((await post(body, "synthetic-wrong-worker-service-material")).status).toBe(401);
    vi.stubEnv("APP_ENV", "production");
    expect((await post(body, secret)).status).toBe(404);
    vi.stubEnv("APP_ENV", "test");
    expect((await post(" ".repeat(256 * 1024 + 1), secret)).status).toBe(413);
    expect(
      (await post(JSON.stringify({ op: "claim", privateMarker: marker }), secret)).status,
    ).toBe(400);
    expect(runMutation).toHaveBeenCalledTimes(0);
    const response = await post(body, secret);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toBeNull();
    expect(runMutation).toHaveBeenCalledTimes(1);
    expect(getFunctionName(runMutation.mock.calls[0][0])).toBe("chapterComposition:execute");
    expect(runMutation.mock.calls[0][1]).toEqual({ body });
  });
});
