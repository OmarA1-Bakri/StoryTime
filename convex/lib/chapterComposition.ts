import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  compositionSceneCaption,
  maxCompositionThumbnailBytes,
  type ChapterCompositionCommand,
  type ChapterCompositionDraft,
  type ChapterCompositionLease,
  type ChapterCompositionObject,
  type ChapterCompositionReceipt,
  type ChapterCompositionVerification,
} from "../../packages/validators/src/chapterComposition";
import type { ClosedChapterManifestSource } from "../../apps/worker/src/jobs/chapterManifest";
import type { ReviewedChapterScene } from "../../apps/worker/src/jobs/chapterAssets";
import { hasChapterDeletion } from "./chapterCredits";
import {
  createReplaySceneIllustrationResolver,
  hasReplayIllustrationLink,
  isScopedReplayEvent,
  matchesClosedReplayBoundary,
} from "./chapterReplayIllustration";
import { readVerifiedChapterInputs } from "./chapterRetention";
import { reviewSampleScene } from "./chapterSampleScene";
import { readStoppedChapterTeardown } from "./chapterShutdown";
import { noteVaultInsert } from "./vaultInventory";

type Job = Doc<"chapterCompositionOutbox">;
type Boundary = Doc<"chapterReplayBoundaries">;
type Asset = NonNullable<Job["assets"]>[number];
type ComputeAttempt = NonNullable<Job["computeAttempts"]>[number];
type Write = Doc<"chapterCompositionWrites">;
type Command<T extends ChapterCompositionCommand["op"]> = Extract<
  ChapterCompositionCommand,
  { op: T }
>;
type Context = MutationCtx;
type Scope = ClosedChapterManifestSource["scope"];
type FailureCode =
  | Command<"fail">["code"]
  | "authority_lost"
  | "lease_expired"
  | "attempt_limit"
  | "credit_unsettled";

const leaseMs = 60_000;
const attemptMs = 20 * 60_000;
const cleanupGraceMs = 60_000;
const batchSize = 16;
const maxAttempts = 3;
const maxScenes = 48;
const maxDurationMs = 30 * 60_000;
const toleranceMs = 250;

function environment() {
  const env = process.env.APP_ENV;
  return env === "development" || env === "test" ? env : null;
}

function canonical(value: unknown) {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry,
  );
}

function same(a: unknown, b: unknown) {
  return canonical(a) === canonical(b);
}

async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readScenes(ctx: Context, boundary: Boundary) {
  const events = boundary.ledger.events.filter(
    (event) => event.kind === "scene_published" || event.kind === "scene_fallback",
  );
  const rows = await ctx.db
    .query("chapterTurnScenes")
    .withIndex("by_chapter_version", (q) => q.eq("chapterId", boundary.chapterId))
    .take(maxScenes + 1);
  if (rows.length !== events.length || rows.length > maxScenes) return null;
  const scenes: ReviewedChapterScene[] = [];
  for (const [index, row] of rows.entries()) {
    const event = events[index];
    const turnId = row.source === "reviewed_sample" ? row.turnId : undefined;
    const startMs = event.recordingOffsetMs;
    const endMs = events[index + 1]?.recordingOffsetMs ?? boundary.stoppedAt - boundary.startedAt;
    const review = reviewSampleScene({
      art: row.art,
      caption: row.caption,
      review: row.fallback ? "blocked" : "approved",
    });
    if (
      row.schemaVersion !== 1 ||
      row.sampleVersion !== 1 ||
      row.version !== index + 1 ||
      row.version !== event.sceneVersion ||
      !isScopedReplayEvent(boundary, event) ||
      row.publishedAt !== event.occurredAt ||
      row.fallback !== (event.kind === "scene_fallback") ||
      turnId !== event.turnId ||
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startMs < 0 ||
      startMs >= endMs ||
      endMs > boundary.stoppedAt - boundary.startedAt ||
      !review ||
      review.art !== row.art ||
      review.caption !== row.caption ||
      review.fallback !== row.fallback ||
      row.caption.trim() !== row.caption ||
      row.caption.length < 1 ||
      [...row.caption].length > 160 ||
      /[<>&\p{Cc}\p{Bidi_Control}]|-->/u.test(row.caption)
    )
      return null;
    scenes.push({
      sceneVersion: row.version,
      ...(turnId ? { turnId } : {}),
      art: row.art,
      caption: row.caption,
      speaker: "narrator" as const,
      interval: { startMs, endMs },
    });
  }
  if (!rows.some(hasReplayIllustrationLink)) return scenes;

  const resolve = createReplaySceneIllustrationResolver(ctx, boundary);
  const resolved = await Promise.all(
    rows.map(async (row, index) => {
      const scene = scenes[index];
      if (!hasReplayIllustrationLink(row)) return scene;
      const pin = await resolve(row, events[index]);
      if (pin.kind !== "approved" || pin.localStoreId === undefined) return null;
      return { ...scene, illustration: { image: pin.image, localStoreId: pin.localStoreId } };
    }),
  );
  return resolved.every((scene) => scene !== null) ? resolved : null;
}

async function readAuthority(ctx: Context, job: Job, boundary: Boundary | null, now: number) {
  if (!boundary || boundary.environment !== environment()) return null;
  const [chapter, jobs, boundaries] = await Promise.all([
    ctx.db.get(job.chapterId),
    ctx.db
      .query("chapterCompositionOutbox")
      .withIndex("by_chapter", (q) => q.eq("chapterId", job.chapterId))
      .take(2),
    ctx.db
      .query("chapterReplayBoundaries")
      .withIndex("by_chapter", (q) => q.eq("chapterId", job.chapterId))
      .take(2),
  ]);
  if (
    jobs.length !== 1 ||
    jobs[0]._id !== job._id ||
    boundaries.length !== 1 ||
    boundaries[0]._id !== boundary._id ||
    !chapter ||
    chapter.status !==
      (job.status === "READY" ? "READY" : job.attempt === 0 ? "STOPPED" : "COMPOSING") ||
    chapter.version !== (job.chapterVersion ?? boundary.chapterVersion) ||
    job.idempotencyKey !== `compose:${chapter._id}:1`
  )
    return null;
  const [call, recording, family] = await Promise.all([
    ctx.db.get(boundary.callId),
    ctx.db.get(boundary.recordingId),
    ctx.db.get(boundary.familyId),
  ]);
  if (
    !call ||
    !family ||
    !boundary.inputs.length ||
    !recording ||
    !matchesClosedReplayBoundary(boundary, call, chapter, recording, now) ||
    boundary.ledger.events.some(
      (event) => event.authorityRevision !== boundary.ledger.authorityRevision,
    ) ||
    boundary.stoppedAt - boundary.startedAt > maxDurationMs ||
    (await hasChapterDeletion(ctx, call, family.ownerUserId))
  )
    return null;
  // The retention resolver rechecks both adults' membership and devices, the current matching
  // consent grant and scopes, deletion, and every raw receipt against the historical inventory.
  const [teardown, receipts] = await Promise.all([
    readStoppedChapterTeardown(ctx, call, recording, now),
    readVerifiedChapterInputs(ctx, recording._id, now),
  ]);
  if (
    !teardown ||
    teardown.stoppedAt !== boundary.stoppedAt ||
    teardown.revocationRequestId !== boundary.revocationRequestId ||
    teardown.shutdownIntentId !== boundary.shutdownIntentId ||
    !same(receipts, boundary.inputs)
  )
    return null;
  const scenes = await readScenes(ctx, boundary);
  if (!scenes) return null;
  const linked = scenes.some((scene) => scene.illustration !== undefined);
  const sceneSha256 = await digest(canonical(scenes));
  if (job.sceneSha256 !== undefined ? job.sceneSha256 !== sceneSha256 : linked && job.attempt > 0)
    return null;
  const scope: Scope = {
    environment: boundary.environment === "development" ? "dev" : "test",
    familyId: boundary.familyId,
    callId: boundary.callId,
    chapterId: boundary.chapterId,
    recordingId: boundary.recordingId,
  };
  if (linked && !job.assets && (job.stagingReceipt || job.status === "READY")) return null;
  if (job.assets) {
    if (!job.attemptId || !validAssets(job.assets, scope, job.attemptId, scenes)) return null;
    // Published replays outlive their intermediate writes, which orphan cleanup can remove.
    if (linked && job.status !== "READY") {
      const linkedAssets = job.assets.filter(
        (asset) => asset.kind === "scene" && scenes[asset.sceneVersion - 1].illustration,
      );
      if (!(await registeredObjects(ctx, job, linkedAssets, "asset"))) return null;
    }
  }
  return { boundary, chapter, scope, scenes, sceneSha256, ownerUserId: family.ownerUserId };
}

type Authority = NonNullable<Awaited<ReturnType<typeof readAuthority>>>;

async function hasCreditSettlement(ctx: Context, { boundary, ownerUserId }: Authority) {
  const rows = await ctx.db
    .query("chapterCreditLedger")
    .withIndex("by_operation_key", (q) => q.eq("operationKey", `consume:${boundary.chapterId}`))
    .take(2);
  const credit = rows[0];
  return (
    rows.length === 1 &&
    credit.kind === "CONSUME" &&
    credit.schemaVersion === 1 &&
    credit.quantity === 1 &&
    credit.ownerUserId === ownerUserId &&
    credit.environment === boundary.environment &&
    credit.callId === boundary.callId &&
    credit.chapterId === boundary.chapterId &&
    credit.familyId === boundary.familyId &&
    credit.profileId === boundary.profileId &&
    credit.evidence.kind === "consume" &&
    credit.evidence.callVersion === boundary.callVersion &&
    credit.evidence.chapterVersion === boundary.chapterVersion &&
    credit.evidence.recordingVersion === boundary.recordingVersion
  );
}

function projection(job: Job, authority: Authority, lease: ChapterCompositionLease) {
  const { boundary, scope, scenes } = authority;
  const assets: ClosedChapterManifestSource["assets"] = (job.assets ?? []).flatMap(
    (asset): ClosedChapterManifestSource["assets"] => {
      const scene = scenes[asset.sceneVersion - 1];
      if (!scene) return [];
      const { kind, ...object } = asset;
      const base = {
        ...scope,
        ...object,
        schemaVersion: 1 as const,
        approval: "verified_private_approved" as const,
        assetId: `${lease.attemptId}-${asset.sceneVersion}-${kind}`,
        ...(scene.turnId ? { turnId: scene.turnId } : {}),
      };
      return [
        kind === "scene"
          ? { ...base, kind, format: scene.illustration?.image.contentType ?? "image/png" }
          : { ...base, kind, format: "text/vtt", speaker: scene.speaker, interval: scene.interval },
      ];
    },
  );
  const source: ClosedChapterManifestSource = {
    scope,
    chapter: { status: "STOPPED", retention: "retained", version: boundary.chapterVersion },
    recording: {
      phase: "stopped",
      version: boundary.recordingVersion,
      startedAt: boundary.startedAt,
      stoppedAt: boundary.stoppedAt,
    },
    attempt: { id: lease.attemptId, manifestVersion: job.manifestVersion },
    ledger: boundary.ledger,
    expectedSegments: boundary.inputs.map(({ binding, evidence }) => ({
      binding,
      sha256: evidence.sha256,
      sizeBytes: evidence.sizeBytes,
    })),
    verifiedSegments: boundary.inputs,
    assets,
  };
  const receipt =
    job.stagingReceipt && "thumbnail" in job.stagingReceipt ? job.stagingReceipt : null;
  const finalObjects =
    job.finalObjects && "thumbnail" in job.finalObjects ? job.finalObjects : null;
  return {
    lease,
    leaseUntil: job.leaseUntil,
    source,
    scenes,
    receipt,
    stageVerified: receipt !== null && job.stageVerified === true,
    finalObjects,
  };
}

async function getJob(ctx: Context, lease: ChapterCompositionLease) {
  const jobId = ctx.db.normalizeId("chapterCompositionOutbox", lease.jobId);
  const job = jobId && (await ctx.db.get(jobId));
  return job && job.attemptId === lease.attemptId && job.leaseId === lease.leaseId ? job : null;
}

async function leasedJob(ctx: Context, lease: ChapterCompositionLease, now: number) {
  const job = await getJob(ctx, lease);
  if (
    !job ||
    job.status !== "RUNNING" ||
    job.leaseUntil === undefined ||
    job.attemptDeadline === undefined ||
    job.leaseUntil <= now ||
    job.attemptDeadline <= now
  )
    return null;
  const boundary = await ctx.db.get(job.boundaryId);
  if (boundary && boundary.environment !== environment()) return null;
  return { job, boundary, attemptDeadline: job.attemptDeadline };
}

async function running(ctx: Context, lease: ChapterCompositionLease, now: number) {
  const active = await leasedJob(ctx, lease, now);
  if (!active) return null;
  const { job } = active;
  const authority = await readAuthority(ctx, job, active.boundary, now);
  if (!authority) {
    await failAttempt(ctx, job, now, "authority_lost", false);
    return null;
  }
  return { ...active, authority };
}

async function recordCompute(ctx: Context, command: Command<"compute">, now: number) {
  const active = await leasedJob(ctx, command.lease, now);
  if (!active) return false;
  const { job } = active;
  const history = job.computeAttempts;
  const attempt = history?.at(-1);
  if (
    !history ||
    !attempt ||
    attempt.attemptId !== job.attemptId ||
    attempt.terminalAt !== undefined
  )
    return false;
  if (!(await readAuthority(ctx, job, active.boundary, now))) return false;

  const { observations, sealed } = command;
  const count = attempt.observations.length;
  if (!same(attempt.observations, observations.slice(0, count))) return false;
  if (observations.length === count && sealed === attempt.sealed) return true;
  if (attempt.sealed) return false;

  await ctx.db.patch(job._id, {
    computeAttempts: [...history.slice(0, -1), { ...attempt, observations, sealed }],
  });
  return true;
}

function closeComputeAttempt(
  job: Job,
  now: number,
  outcome: NonNullable<ComputeAttempt["outcome"]>,
) {
  const history = job.computeAttempts;
  const attempt = history?.at(-1);
  if (
    !history ||
    !attempt ||
    attempt.attemptId !== job.attemptId ||
    attempt.terminalAt !== undefined
  )
    return history;
  return [...history.slice(0, -1), { ...attempt, terminalAt: now, outcome }];
}

async function failAttempt(
  ctx: Context,
  job: Job,
  now: number,
  code: FailureCode,
  retryable: boolean,
) {
  const retry = retryable && job.attempt < maxAttempts;
  const status = retry ? "PENDING" : code === "authority_lost" ? "CANCELLED" : "DEAD_LETTER";
  const outcome =
    code === "lease_expired" ? "expired" : status === "CANCELLED" ? "cancelled" : "failed";
  await ctx.db.patch(job._id, {
    status,
    failureCode: code,
    notBefore: now + (retry ? 15_000 * 2 ** (job.attempt - 1) : 0),
    leaseUntil: undefined,
    heartbeatAt: undefined,
    terminalAt: retry ? undefined : now,
    computeAttempts: closeComputeAttempt(job, now, outcome),
    assets: undefined,
    stagingReceipt: undefined,
    stageVerified: undefined,
    finalObjects: undefined,
  });
  if (retry) return;
  const chapter = await ctx.db.get(job.chapterId);
  const boundary = await ctx.db.get(job.boundaryId);
  if (
    chapter &&
    boundary &&
    chapter.version === (job.chapterVersion ?? boundary.chapterVersion) &&
    chapter.status === (job.attempt === 0 ? "STOPPED" : "COMPOSING")
  ) {
    await ctx.db.patch(chapter._id, {
      status: "COMPOSITION_FAILED",
      version: chapter.version + 1,
      updatedAt: now,
    });
  }
}

export async function recoverComposition(ctx: Context, now: number) {
  if (!environment()) return 0;
  const expired = await ctx.db
    .query("chapterCompositionOutbox")
    .withIndex("by_status_lease", (q) => q.eq("status", "RUNNING").lte("leaseUntil", now))
    .take(batchSize);
  let recovered = 0;
  for (const job of expired) {
    const boundary = await ctx.db.get(job.boundaryId);
    if (boundary?.environment !== environment()) continue;
    const authority = await readAuthority(ctx, job, boundary, now);
    await failAttempt(ctx, job, now, authority ? "lease_expired" : "authority_lost", !!authority);
    recovered++;
  }
  return recovered;
}

export async function claimComposition(ctx: Context, now: number) {
  if (!environment()) return null;
  const jobs = await ctx.db
    .query("chapterCompositionOutbox")
    .withIndex("by_status_not_before", (q) => q.eq("status", "PENDING").lte("notBefore", now))
    .take(batchSize);
  for (const job of jobs) {
    const boundary = await ctx.db.get(job.boundaryId);
    if (boundary && boundary.environment !== environment()) continue;
    const authority = await readAuthority(ctx, job, boundary, now);
    if (!authority || job.attempt >= maxAttempts) {
      await failAttempt(ctx, job, now, authority ? "attempt_limit" : "authority_lost", false);
      continue;
    }
    if (!(await hasCreditSettlement(ctx, authority))) {
      if (job.attempt === 0) {
        // An older sealed chapter can still use the existing STOPPED settlement repair.
        await ctx.db.patch(job._id, { notBefore: now + leaseMs });
      } else {
        await failAttempt(ctx, job, now, "credit_unsettled", false);
      }
      continue;
    }
    const { chapter, sceneSha256 } = authority;
    const attempt = job.attempt + 1;
    const lease = {
      jobId: job._id,
      attemptId: `${job._id}-${attempt}`,
      leaseId: `${job._id}-lease-${attempt}`,
    };
    const chapterVersion = chapter.status === "STOPPED" ? chapter.version + 1 : chapter.version;
    const fields = {
      status: "RUNNING" as const,
      attempt,
      attemptId: lease.attemptId,
      leaseId: lease.leaseId,
      chapterVersion,
      sceneSha256,
      attemptDeadline: now + attemptMs,
      leaseUntil: now + leaseMs,
      heartbeatAt: now,
      failureCode: undefined,
      computeAttempts: [
        ...(job.computeAttempts ?? []),
        { attemptId: lease.attemptId, claimedAt: now, observations: [], sealed: false },
      ],
    };
    await ctx.db.patch(job._id, fields);
    if (chapter.status === "STOPPED") {
      await ctx.db.patch(chapter._id, {
        status: "COMPOSING",
        version: chapterVersion,
        updatedAt: now,
      });
    }
    return projection({ ...job, ...fields }, authority, lease);
  }
  return null;
}

type Active = NonNullable<Awaited<ReturnType<typeof running>>>;

function assetKey(
  scope: Scope,
  attemptId: string,
  scene: ReviewedChapterScene,
  kind: "scene" | "captions",
) {
  const ext = kind === "captions" ? "vtt" : scene.illustration ? "webp" : "png";
  return `composition-assets/${scope.environment}/${attemptId}/${scene.sceneVersion}.${ext}`;
}

function matchesSceneBytes(
  scene: ReviewedChapterScene,
  { sizeBytes, sha256 }: ChapterCompositionDraft,
) {
  const image = scene.illustration?.image;
  return image
    ? sizeBytes === image.byteLength && sha256 === image.sha256
    : sizeBytes <= 16 * 1024 * 1024;
}

function validAssets(
  assets: Asset[],
  scope: Scope,
  attemptId: string,
  scenes: ReviewedChapterScene[],
) {
  return (
    assets.length === scenes.length * 2 &&
    new Set(assets.map(({ objectKey }) => objectKey)).size === assets.length &&
    assets.every((asset) => {
      const scene = scenes[asset.sceneVersion - 1];
      return (
        scene &&
        asset.objectKey === assetKey(scope, attemptId, scene, asset.kind) &&
        (asset.kind === "captions" || matchesSceneBytes(scene, asset))
      );
    })
  );
}

function replayKeys(prefix: string) {
  return {
    video: `${prefix}/replay.mp4`,
    captions: `${prefix}/captions.vtt`,
    thumbnail: `${prefix}/thumbnail.jpg`,
  };
}

async function outputKeys(scope: Scope, attemptId: string, manifestVersion: number) {
  const namespace = await digest(canonical({ ...scope, attemptId, manifestVersion }));
  return replayKeys(`replays/${scope.environment}/${namespace}`);
}

async function stagingKeys(scope: Scope, manifestSha256: string, leaseId: string, stageId: string) {
  const namespace = await digest(JSON.stringify([manifestSha256, leaseId, stageId]));
  return replayKeys(`staging/replays/${scope.environment}/${namespace}`);
}

function sameBytes(left: ChapterCompositionDraft, right: ChapterCompositionDraft) {
  return left.sha256 === right.sha256 && left.sizeBytes === right.sizeBytes;
}

async function readWrite(ctx: Context, objectKey: string) {
  const rows = await ctx.db
    .query("chapterCompositionWrites")
    .withIndex("by_object_key", (q) => q.eq("objectKey", objectKey))
    .take(2);
  if (rows.length > 1) throw new Error("composition_write_conflict");
  return rows[0];
}

function ownsWrite(write: Write | undefined, job: Job) {
  return write?.state === "OPEN" && write.jobId === job._id && write.attemptId === job.attemptId;
}

async function registeredObjects(
  ctx: Context,
  job: Job,
  objects: ChapterCompositionObject[],
  kind?: Write["kind"],
) {
  const writes = await Promise.all(objects.map((object) => readWrite(ctx, object.objectKey)));
  if (
    !writes.every(
      (write, index): write is Write =>
        write !== undefined &&
        ownsWrite(write, job) &&
        (kind === undefined || kind === write.kind) &&
        write.objectVersion === objects[index].objectVersion &&
        sameBytes(write, objects[index]),
    )
  )
    return null;
  return writes;
}

async function registerIntent(ctx: Context, active: Active, command: Command<"intent">) {
  const { job, authority } = active;
  const { kind, lease, objects, manifestSha256, stageId } = command;
  const { scenes, scope, boundary } = authority;
  const keys = new Set(objects.map(({ objectKey }) => objectKey));
  if (keys.size !== objects.length) return false;
  if (kind === "asset") {
    if (manifestSha256 !== undefined || stageId !== undefined) return false;
    const art = new Map(
      scenes.map((scene) => [assetKey(scope, lease.attemptId, scene, "scene"), scene]),
    );
    const captions = new Map(
      scenes.map((scene) => [assetKey(scope, lease.attemptId, scene, "captions"), scene]),
    );
    for (const object of objects) {
      const { objectKey, sizeBytes, sha256 } = object;
      const artwork = art.get(objectKey);
      if (artwork) {
        if (!matchesSceneBytes(artwork, object)) return false;
        continue;
      }
      const scene = captions.get(objectKey);
      if (!scene) return false;
      const vtt = compositionSceneCaption(scene);
      if (
        sizeBytes !== new TextEncoder().encode(vtt).byteLength ||
        sha256 !== (await digest(vtt))
      ) {
        return false;
      }
    }
  } else {
    if (
      !manifestSha256 ||
      !stageId ||
      objects.length !== 3 ||
      job.assets?.length !== 2 * scenes.length
    )
      return false;
    const expected =
      kind === "stage"
        ? await stagingKeys(scope, manifestSha256, lease.leaseId, stageId)
        : await outputKeys(scope, lease.attemptId, job.manifestVersion);
    const video = objects.find(({ objectKey }) => objectKey === expected.video);
    const captions = objects.find(({ objectKey }) => objectKey === expected.captions);
    const thumbnail = objects.find(({ objectKey }) => objectKey === expected.thumbnail);
    if (
      !video ||
      !captions ||
      !thumbnail ||
      captions.sizeBytes > maxScenes * 1024 ||
      thumbnail.sizeBytes > maxCompositionThumbnailBytes
    )
      return false;
    if (kind === "stage") {
      const existing = await ctx.db
        .query("chapterCompositionWrites")
        .withIndex("by_job_attempt_kind", (q) =>
          q.eq("jobId", job._id).eq("attemptId", lease.attemptId).eq("kind", "stage"),
        )
        .take(4);
      if (existing.some((write) => !keys.has(write.objectKey))) return false;
    } else {
      const stage = job.stagingReceipt;
      if (
        !stage ||
        !("thumbnail" in stage) ||
        !job.stageVerified ||
        stage.stageId !== stageId ||
        stage.manifestSha256 !== manifestSha256 ||
        !sameBytes(video, stage.video) ||
        !sameBytes(captions, stage.captions) ||
        !sameBytes(thumbnail, stage.thumbnail)
      )
        return false;
    }
  }
  const rows = await Promise.all(objects.map((object) => readWrite(ctx, object.objectKey)));
  if (
    rows.some(
      (row, index) =>
        row &&
        (!ownsWrite(row, job) ||
          row.kind !== kind ||
          row.manifestSha256 !== manifestSha256 ||
          row.stageId !== stageId ||
          !sameBytes(row, objects[index])),
    )
  )
    return false;
  for (const [index, object] of objects.entries()) {
    if (rows[index]) continue;
    await ctx.db.insert("chapterCompositionWrites", {
      ...object,
      schemaVersion: 1,
      environment: boundary.environment,
      jobId: job._id,
      chapterId: job.chapterId,
      attemptId: lease.attemptId,
      kind,
      ...(manifestSha256 === undefined ? {} : { manifestSha256 }),
      ...(stageId === undefined ? {} : { stageId }),
      state: "OPEN",
      cleanupAt: active.attemptDeadline + cleanupGraceMs,
      cleanupAttempt: 0,
    });
  }
  return true;
}

async function pinWrite(ctx: Context, active: Active, object: ChapterCompositionObject) {
  const { job, authority } = active;
  const row = await readWrite(ctx, object.objectKey);
  if (!row || !ownsWrite(row, job) || !sameBytes(row, object)) return false;
  if (row.objectVersion && row.objectVersion !== object.objectVersion) return false;
  if (!row.objectVersion) await ctx.db.patch(row._id, { objectVersion: object.objectVersion });
  if (row.kind === "final") {
    const keys = await outputKeys(authority.scope, row.attemptId, job.manifestVersion);
    const [video, captions, thumbnail] = await Promise.all([
      readWrite(ctx, keys.video),
      readWrite(ctx, keys.captions),
      readWrite(ctx, keys.thumbnail),
    ]);
    if (video?.objectVersion && captions?.objectVersion && thumbnail?.objectVersion) {
      const ref = (write: Write & { objectVersion: string }) => ({
        objectKey: write.objectKey,
        objectVersion: write.objectVersion,
        sizeBytes: write.sizeBytes,
        sha256: write.sha256,
      });
      await ctx.db.patch(job._id, {
        finalObjects: {
          video: ref({ ...video, objectVersion: video.objectVersion }),
          captions: ref({ ...captions, objectVersion: captions.objectVersion }),
          thumbnail: ref({ ...thumbnail, objectVersion: thumbnail.objectVersion }),
        },
      });
    }
  }
  return true;
}

async function pinAssets(ctx: Context, active: Active, command: Command<"assets">) {
  const { job, authority } = active;
  const assets = [...command.assets].sort(
    (a, b) => a.sceneVersion - b.sceneVersion || a.kind.localeCompare(b.kind),
  );
  if (!validAssets(assets, authority.scope, command.lease.attemptId, authority.scenes)) return null;
  if (job.assets)
    return same(assets, job.assets) ? projection(job, authority, command.lease) : null;
  if (!(await registeredObjects(ctx, job, assets, "asset"))) return null;
  await ctx.db.patch(job._id, { assets });
  return projection({ ...job, assets }, authority, command.lease);
}

async function pinStage(ctx: Context, active: Active, receipt: ChapterCompositionReceipt) {
  const { job, authority } = active;
  if (
    receipt.leaseId !== job.leaseId ||
    receipt.attemptId !== job.attemptId ||
    receipt.manifestVersion !== job.manifestVersion ||
    !same(receipt.binding, authority.scope)
  )
    return false;
  if (job.stagingReceipt) return same(job.stagingReceipt, receipt);
  const keys = await stagingKeys(
    authority.scope,
    receipt.manifestSha256,
    receipt.leaseId,
    receipt.stageId,
  );
  const { video, captions, thumbnail } = receipt;
  if (
    video.objectKey !== keys.video ||
    captions.objectKey !== keys.captions ||
    thumbnail.objectKey !== keys.thumbnail
  )
    return false;
  const writes = await registeredObjects(ctx, job, [video, captions, thumbnail], "stage");
  if (
    !writes ||
    writes.some(
      (write) =>
        write.stageId !== receipt.stageId || write.manifestSha256 !== receipt.manifestSha256,
    )
  )
    return false;
  await ctx.db.patch(job._id, { stagingReceipt: receipt });
  return true;
}

function validVerification(active: Active, verification: ChapterCompositionVerification) {
  const { boundary, scenes } = active.authority;
  const duration = boundary.stoppedAt - boundary.startedAt;
  const t = verification.timing;
  return (
    same(active.job.stagingReceipt, verification.receipt) &&
    verification.captionCueCount === scenes.length &&
    t.videoEndMs > t.videoStartMs &&
    t.audioEndMs > t.audioStartMs &&
    [
      verification.durationMs - duration,
      t.videoStartMs,
      t.audioStartMs,
      t.videoEndMs - duration,
      t.audioEndMs - duration,
      t.startSkewMs,
      t.endSkewMs,
      t.driftMs,
    ].every((delta) => Math.abs(delta) <= toleranceMs) &&
    Math.abs(t.startSkewMs - (t.audioStartMs - t.videoStartMs)) < 0.001 &&
    Math.abs(t.endSkewMs - (t.audioEndMs - t.videoEndMs)) < 0.001 &&
    Math.abs(t.driftMs - (t.endSkewMs - t.startSkewMs)) < 0.001
  );
}

function readPublication(ctx: Context, chapterId: Job["chapterId"]) {
  return ctx.db
    .query("chapterReplayPublications")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
    .first();
}

async function commit(ctx: Context, command: Command<"commit">, now: number) {
  const verification = command.verification;
  const { video, captions, thumbnail } = verification.finalObjects;
  const commitSha256 = await digest(canonical(verification));
  const prior = await getJob(ctx, command.lease);
  if (prior?.status === "READY") {
    if (
      prior.commitSha256 !== commitSha256 ||
      !(await readAuthority(ctx, prior, await ctx.db.get(prior.boundaryId), now))
    )
      return false;
    const publication = await readPublication(ctx, prior.chapterId);
    return (
      publication?.schemaVersion === 2 &&
      publication.jobId === prior._id &&
      same(publication.video, video) &&
      same(publication.captions, captions) &&
      same(publication.thumbnail, thumbnail)
    );
  }
  const active = await running(ctx, command.lease, now);
  if (!active || !active.job.stageVerified || !validVerification(active, verification))
    return false;
  if (!(await hasCreditSettlement(ctx, active.authority))) {
    await failAttempt(ctx, active.job, now, "credit_unsettled", false);
    return false;
  }
  const {
    job,
    authority: { chapter, boundary },
  } = active;
  if (
    !same(job.finalObjects, verification.finalObjects) ||
    !sameBytes(video, verification.receipt.video) ||
    !sameBytes(captions, verification.receipt.captions) ||
    !sameBytes(thumbnail, verification.receipt.thumbnail)
  )
    return false;
  const [writes, existing] = await Promise.all([
    registeredObjects(ctx, job, [video, captions, thumbnail], "final"),
    readPublication(ctx, chapter._id),
  ]);
  if (!writes || existing) return false;
  const chapterVersion = chapter.version + 1;
  const publicationId = await ctx.db.insert("chapterReplayPublications", {
    schemaVersion: 2,
    environment: boundary.environment,
    jobId: job._id,
    boundaryId: boundary._id,
    chapterId: chapter._id,
    familyId: boundary.familyId,
    profileId: boundary.profileId,
    callId: boundary.callId,
    recordingId: boundary.recordingId,
    chapterVersion,
    manifestVersion: job.manifestVersion,
    manifestSha256: verification.receipt.manifestSha256,
    video,
    captions,
    thumbnail,
    durationMs: verification.durationMs,
    captionCueCount: verification.captionCueCount,
    createdAt: now,
  });
  const publication = await ctx.db.get(publicationId);
  if (!publication) throw new Error("composition_publication_missing");
  await noteVaultInsert(ctx, publication, now);
  for (const write of writes) await ctx.db.patch(write._id, { state: "PUBLISHED" });
  await ctx.db.patch(chapter._id, { status: "READY", version: chapterVersion, updatedAt: now });
  await ctx.db.patch(job._id, {
    status: "READY",
    chapterVersion,
    commitSha256,
    terminalAt: now,
    computeAttempts: closeComputeAttempt(job, now, "committed"),
    leaseUntil: undefined,
    heartbeatAt: undefined,
  });
  await ctx.db.insert("auditLogs", {
    action: "chapter.replay.ready",
    targetType: "chapter",
    targetId: chapter._id,
    metadata: { chapterVersion, attempt: job.attempt },
    createdAt: now,
  });
  return true;
}

async function isUnreferenced(ctx: Context, write: Write) {
  const [job, publication] = await Promise.all([
    ctx.db.get(write.jobId),
    readPublication(ctx, write.chapterId),
  ]);
  return (
    write.state === "OPEN" &&
    !(job?.status === "RUNNING" && job.attemptId === write.attemptId) &&
    !(
      publication &&
      [
        publication.video,
        publication.captions,
        publication.schemaVersion === 2 ? publication.thumbnail : undefined,
      ].some((object) => object?.objectKey === write.objectKey)
    )
  );
}

async function claimOrphan(ctx: Context, now: number) {
  const env = environment();
  if (!env) return null;
  const due = await ctx.db
    .query("chapterCompositionWrites")
    .withIndex("by_cleanup_due", (q) =>
      q.eq("environment", env).eq("state", "OPEN").lte("cleanupAt", now),
    )
    .take(batchSize);
  for (const write of due) {
    if (!(await isUnreferenced(ctx, write))) continue;
    const cleanupAttempt = write.cleanupAttempt + 1;
    const cleanupLeaseId = `${write._id}-cleanup-${cleanupAttempt}`;
    await ctx.db.patch(write._id, {
      cleanupAttempt,
      cleanupLeaseId,
      cleanupAt: now + leaseMs,
      cleanupVersion: undefined,
    });
    return {
      orphanId: write._id,
      cleanupLeaseId,
      object: {
        objectKey: write.objectKey,
        sizeBytes: write.sizeBytes,
        sha256: write.sha256,
        ...(write.objectVersion ? { objectVersion: write.objectVersion } : {}),
      },
    };
  }
  return null;
}

async function settleOrphan(
  ctx: Context,
  command: Command<"authorizeOrphan" | "completeOrphan">,
  now: number,
) {
  const id = ctx.db.normalizeId("chapterCompositionWrites", command.orphanId);
  const row = id && (await ctx.db.get(id));
  if (!row || row.environment !== environment() || row.cleanupLeaseId !== command.cleanupLeaseId)
    return false;
  if (row.state === "REMOVED")
    return command.op === "completeOrphan" && row.cleanupVersion === command.objectVersion;
  if (row.cleanupAt <= now || !(await isUnreferenced(ctx, row))) return false;
  if (command.op === "completeOrphan") {
    if (row.cleanupVersion !== command.objectVersion) return false;
    await ctx.db.patch(row._id, { state: "REMOVED" });
  } else {
    const version = command.objectVersion;
    if (row.cleanupVersion !== undefined && row.cleanupVersion !== version) return false;
    if (version !== null && row.objectVersion !== undefined && row.objectVersion !== version)
      return false;
    await ctx.db.patch(row._id, {
      cleanupVersion: version,
      objectVersion: version === null ? row.objectVersion : version,
    });
  }
  return true;
}

export async function executeChapterComposition(
  ctx: Context,
  command: ChapterCompositionCommand,
  now: number,
) {
  if (!environment()) return command.op === "compute" ? false : null;
  switch (command.op) {
    case "claim":
      return claimComposition(ctx, now);
    case "claimOrphan":
      return claimOrphan(ctx, now);
    case "authorizeOrphan":
    case "completeOrphan":
      return settleOrphan(ctx, command, now);
    case "commit":
      return commit(ctx, command, now);
    case "compute":
      return recordCompute(ctx, command, now);
  }
  const active = await running(ctx, command.lease, now);
  if (!active && command.op === "fail") {
    const prior = await getJob(ctx, command.lease);
    const boundary = prior && (await ctx.db.get(prior.boundaryId));
    return (
      !!prior &&
      boundary?.environment === environment() &&
      (prior.status === "PENDING" || prior.status === "DEAD_LETTER") &&
      prior.failureCode === command.code
    );
  }
  if (!active)
    return command.op === "load" || command.op === "heartbeat" || command.op === "assets"
      ? null
      : false;
  const { job, authority } = active;
  switch (command.op) {
    case "load":
      return projection(job, authority, command.lease);
    case "heartbeat": {
      const leaseUntil = Math.min(active.attemptDeadline, now + leaseMs);
      await ctx.db.patch(job._id, { heartbeatAt: now, leaseUntil });
      return { leaseUntil };
    }
    case "intent":
      return registerIntent(ctx, active, command);
    case "object":
      return pinWrite(ctx, active, command.object);
    case "assets":
      return pinAssets(ctx, active, command);
    case "receipt":
      return pinStage(ctx, active, command.receipt);
    case "stageVerified": {
      if (!validVerification(active, command.verification)) return false;
      await ctx.db.patch(job._id, { stageVerified: true });
      return true;
    }
    case "fail":
      await failAttempt(
        ctx,
        job,
        now,
        command.code,
        command.retryable && command.code !== "invalid_input",
      );
      return true;
  }
}
