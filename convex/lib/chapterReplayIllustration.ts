import { chapterIllustrationRequests } from "../../packages/validators/src/chapterIllustration";
import {
  chapterTurnMaxAttempts,
  chapterTurnProcessingRequests,
} from "../../packages/validators/src/chapterTurnProcessing";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { hasChapterDeletion } from "./chapterCredits";
import { reviewSampleScene } from "./chapterSampleScene";
import { illustrationKey, localIllustrationStoreId } from "./chapterTurnProcessing";
import { readProfileConsentAuthority } from "./consentGrants";
import { sha256 } from "./turnProcessorRetention";

type Boundary = Doc<"chapterReplayBoundaries">;
type Event = Boundary["ledger"]["events"][number];
type Scene = Doc<"chapterTurnScenes">;
const imageSchema = chapterIllustrationRequests.confirm.shape.image;
type Image = ReturnType<typeof imageSchema.parse>;

export type ReplaySceneIllustration =
  | { kind: "catalogue" }
  | { kind: "invalid" }
  | { kind: "approved"; image: Image; localStoreId?: string };

const invalid = { kind: "invalid" } as const;

export function matchesClosedReplayBoundary(
  boundary: Boundary,
  call: Doc<"callSessions"> | null,
  chapter: Doc<"chapters"> | null,
  recording: Doc<"chapterRecordings"> | null,
  now: number,
) {
  return (
    boundary.schemaVersion === 1 &&
    Number.isSafeInteger(now) &&
    Number.isSafeInteger(boundary.startedAt) &&
    Number.isSafeInteger(boundary.stoppedAt) &&
    boundary.startedAt >= 0 &&
    boundary.startedAt < boundary.stoppedAt &&
    boundary.stoppedAt <= now &&
    boundary.ledger.closedSequence === boundary.ledger.events.length &&
    call?.schemaVersion === 1 &&
    call._id === boundary.callId &&
    !call.open &&
    call.status === "ENDED" &&
    call.environment === boundary.environment &&
    call.chapterId === boundary.chapterId &&
    call.familyId === boundary.familyId &&
    call.profileId === boundary.profileId &&
    call.version === boundary.callVersion &&
    call.authorityRevision === boundary.authorityRevision &&
    chapter?.schemaVersion === 1 &&
    chapter._id === boundary.chapterId &&
    chapter.familyId === boundary.familyId &&
    chapter.profileId === boundary.profileId &&
    (chapter.status === "STOPPED" ||
      chapter.status === "COMPOSING" ||
      chapter.status === "READY") &&
    chapter.version ===
      boundary.chapterVersion +
        (chapter.status === "READY" ? 2 : chapter.status === "COMPOSING" ? 1 : 0) &&
    recording?.schemaVersion === 1 &&
    recording._id === boundary.recordingId &&
    recording.phase === "stopped" &&
    recording.callId === boundary.callId &&
    recording.chapterId === boundary.chapterId &&
    recording.binding.environment === boundary.environment &&
    recording.version === boundary.recordingVersion &&
    recording.finalizationDueAt === null &&
    recording.startedAt === boundary.startedAt &&
    recording.stoppedAt === boundary.stoppedAt &&
    recording.startAuthorityRevision === boundary.ledger.authorityRevision &&
    recording.startAuthorityRevision + 1 === boundary.authorityRevision
  );
}

async function canReadClosedScene(ctx: QueryCtx, boundary: Boundary, now: number) {
  const [boundaries, call, chapter, recording, family] = await Promise.all([
    ctx.db
      .query("chapterReplayBoundaries")
      .withIndex("by_chapter", (q) => q.eq("chapterId", boundary.chapterId))
      .take(2),
    ctx.db.get(boundary.callId),
    ctx.db.get(boundary.chapterId),
    ctx.db.get(boundary.recordingId),
    ctx.db.get(boundary.familyId),
  ]);
  if (
    boundaries.length !== 1 ||
    boundaries[0]._id !== boundary._id ||
    !call ||
    !matchesClosedReplayBoundary(boundary, call, chapter, recording, now) ||
    !family
  ) {
    return false;
  }

  const [consent, deleting] = await Promise.all([
    readProfileConsentAuthority(
      ctx,
      { familyId: boundary.familyId, profileId: boundary.profileId },
      ["child_session", "chapter_capture", "private_replay"],
      now,
    ),
    hasChapterDeletion(ctx, call, family.ownerUserId),
  ]);
  return (
    !deleting &&
    consent.allowed &&
    consent.grantId === call.consentGrantId &&
    consent.grantVersion === call.consentGrantVersion
  );
}

export function isScopedReplayEvent(boundary: Boundary, event: Event) {
  return (
    event.schemaVersion === 1 &&
    event.setupId === boundary.ledger.setupId &&
    event.callId === boundary.callId &&
    event.chapterId === boundary.chapterId &&
    event.authorityRevision === boundary.ledger.authorityRevision &&
    Number.isSafeInteger(event.sequence) &&
    event.sequence > 0 &&
    boundary.ledger.events[event.sequence - 1] === event &&
    Number.isSafeInteger(event.recordingOffsetMs) &&
    event.recordingOffsetMs >= 0 &&
    event.occurredAt === boundary.startedAt + event.recordingOffsetMs &&
    event.occurredAt < boundary.stoppedAt
  );
}

async function readClosedCue(ctx: QueryCtx, boundary: Boundary, scene: Scene) {
  const scenes = await ctx.db
    .query("chapterTurnScenes")
    .withIndex("by_chapter_version", (q) =>
      q.eq("chapterId", boundary.chapterId).eq("version", scene.version),
    )
    .take(2);
  const turnId = scene.source === "reviewed_sample" ? scene.turnId : undefined;
  const cues = boundary.ledger.events.filter(
    (event) =>
      (event.kind === "scene_published" || event.kind === "scene_fallback") &&
      (event.sceneVersion === scene.version || (turnId !== undefined && event.turnId === turnId)),
  );
  const cue = cues[0];
  const review = reviewSampleScene({
    art: scene.art,
    caption: scene.caption,
    review: scene.fallback ? "blocked" : "approved",
  });
  return scenes.length === 1 &&
    scenes[0]._id === scene._id &&
    cues.length === 1 &&
    isScopedReplayEvent(boundary, cue) &&
    cue.sceneVersion === scene.version &&
    cue.turnId === turnId &&
    cue.occurredAt === scene.publishedAt &&
    cue.kind === (scene.fallback ? "scene_fallback" : "scene_published") &&
    review?.caption === scene.caption &&
    review.art === scene.art &&
    review.fallback === scene.fallback
    ? cue
    : null;
}

/**
 * Resolves persisted illustration ownership for one closed cue. The composition caller must
 * also authorize its lease, stopped teardown, and retained recording inputs before using it.
 */
export async function readReplaySceneIllustration(
  ctx: QueryCtx,
  boundaryId: Id<"chapterReplayBoundaries">,
  sceneId: Id<"chapterTurnScenes">,
  now: number,
): Promise<ReplaySceneIllustration> {
  const env = process.env.APP_ENV;
  const mode = process.env.NODE_ENV;
  if ((env !== "development" && env !== "test") || (mode !== "development" && mode !== "test")) {
    return invalid;
  }
  const [boundary, scene] = await Promise.all([ctx.db.get(boundaryId), ctx.db.get(sceneId)]);
  if (
    boundary?.schemaVersion !== 1 ||
    boundary.environment !== env ||
    scene?.schemaVersion !== 1 ||
    scene.sampleVersion !== 1 ||
    scene.chapterId !== boundary.chapterId ||
    !Number.isSafeInteger(scene.version) ||
    scene.version < 1
  ) {
    return invalid;
  }
  const [cue, authorized] = await Promise.all([
    readClosedCue(ctx, boundary, scene),
    canReadClosedScene(ctx, boundary, now),
  ]);
  if (!cue || !authorized) return invalid;
  return createReplaySceneIllustrationResolver(ctx, boundary)(scene, cue);
}

export function hasReplayIllustrationLink(scene: Scene) {
  return "illustrationJobId" in scene && scene.illustrationJobId !== undefined;
}

/** Reuses the sealed ledger for all cues after the caller has authorized the chapter and cues. */
export function createReplaySceneIllustrationResolver(ctx: QueryCtx, boundary: Boundary) {
  const configuredStoreId = localIllustrationStoreId();
  const byTurn = new Map<string, { starts: Event[]; submissions: Event[]; cues: Event[] }>();
  for (const event of boundary.ledger.events) {
    if (!event.turnId) continue;
    const turnEvents = byTurn.get(event.turnId) ?? { starts: [], submissions: [], cues: [] };
    switch (event.kind) {
      case "turn_started":
        turnEvents.starts.push(event);
        break;
      case "turn_submitted":
        turnEvents.submissions.push(event);
        break;
      case "scene_fallback":
      case "scene_published":
        turnEvents.cues.push(event);
        break;
      default:
        continue;
    }
    byTurn.set(event.turnId, turnEvents);
  }
  return (scene: Scene, cue: Event) =>
    resolveReplaySceneIllustration(ctx, boundary, scene, cue, configuredStoreId, byTurn);
}

async function resolveReplaySceneIllustration(
  ctx: QueryCtx,
  boundary: Boundary,
  scene: Scene,
  cue: Event,
  configuredStoreId: ReturnType<typeof localIllustrationStoreId>,
  byTurn: ReadonlyMap<string, { starts: Event[]; submissions: Event[]; cues: Event[] }>,
): Promise<ReplaySceneIllustration> {
  const jobId = "illustrationJobId" in scene ? scene.illustrationJobId : undefined;
  if (jobId === undefined) return { kind: "catalogue" };
  if (!jobId || scene.source !== "reviewed_sample" || scene.fallback) return invalid;

  const turnEvents = byTurn.get(scene.turnId);
  if (
    !turnEvents ||
    turnEvents.starts.length !== 1 ||
    turnEvents.submissions.length !== 1 ||
    turnEvents.cues.length !== 1 ||
    turnEvents.cues[0] !== cue
  )
    return invalid;
  const { starts, submissions } = turnEvents;
  const started = starts[0];
  const submitted = submissions[0];
  const [turn, job] = await Promise.all([ctx.db.get(scene.turnId), ctx.db.get(jobId)]);
  if (
    !isScopedReplayEvent(boundary, started) ||
    !isScopedReplayEvent(boundary, submitted) ||
    started.sequence >= submitted.sequence ||
    submitted.sequence >= cue.sequence ||
    started.occurredAt >= submitted.occurredAt ||
    submitted.occurredAt > cue.occurredAt ||
    turn?.schemaVersion !== 1 ||
    turn.callId !== boundary.callId ||
    turn.chapterId !== boundary.chapterId ||
    turn.recordingId !== boundary.recordingId ||
    turn.role !== started.role ||
    turn.role !== submitted.role ||
    turn.role !== cue.role ||
    turn.state.kind !== "published" ||
    turn.state.sceneId !== scene._id ||
    turn.state.publishedAt !== cue.occurredAt ||
    turn.state.interval.authorityRevision !== boundary.ledger.authorityRevision ||
    turn.state.interval.startedAt !== started.occurredAt ||
    turn.state.interval.startOffsetMs !== started.recordingOffsetMs ||
    turn.state.interval.endedAt !== submitted.occurredAt ||
    turn.state.interval.endOffsetMs !== submitted.recordingOffsetMs ||
    job?.schemaVersion !== 1 ||
    job.environment !== boundary.environment ||
    job.processingMode !== "synthetic" ||
    job.callId !== boundary.callId ||
    job.chapterId !== boundary.chapterId ||
    job.turnId !== turn._id ||
    job.status !== "published" ||
    job.terminalAt !== cue.occurredAt ||
    !Number.isSafeInteger(job.batonVersion) ||
    !Number.isSafeInteger(turn.openedBatonVersion) ||
    job.batonVersion <= turn.openedBatonVersion ||
    job.batonVersion !== submitted.batonVersion ||
    cue.batonVersion !== job.batonVersion + 1 ||
    !Number.isSafeInteger(job.attempt) ||
    job.attempt < 1 ||
    job.attempt > chapterTurnMaxAttempts
  ) {
    return invalid;
  }

  const image = imageSchema.safeParse(job.illustration);
  const localStoreId = job.illustrationLocalStoreId;
  if (
    !image.success ||
    image.data.key !== (await illustrationKey(job)) ||
    (localStoreId !== undefined &&
      (typeof configuredStoreId !== "string" || localStoreId !== configuredStoreId))
  ) {
    return invalid;
  }
  const [owners, sceneDigest] = await Promise.all([
    ctx.db
      .query("chapterTurnJobs")
      .withIndex("by_illustration_key", (q) => q.eq("illustration.key", image.data.key))
      .take(2),
    sha256(
      JSON.stringify([
        scene.art,
        scene.caption,
        scene.fallback,
        [image.data.sha256, image.data.version],
      ]),
    ),
  ]);
  const receipts = job.settlements?.filter((receipt) => receipt.attempt === job.attempt);
  if (
    owners.length !== 1 ||
    owners[0]._id !== job._id ||
    receipts?.length !== 1 ||
    receipts[0].outcome !== "finished" ||
    receipts[0].sceneDigest !== sceneDigest ||
    !chapterTurnProcessingRequests.finish.shape.output.shape.usage.safeParse(receipts[0].usage)
      .success
  ) {
    return invalid;
  }
  return {
    kind: "approved",
    image: image.data,
    ...(localStoreId === undefined ? {} : { localStoreId }),
  };
}
