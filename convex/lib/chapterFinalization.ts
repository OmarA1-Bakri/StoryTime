import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  consumeChapterCredit,
  hasChapterDeletion,
  hasNoChapterWork,
  releaseChapterCredit,
} from "./chapterCredits";
import { refreshRecording } from "./chapterRecording";
import { readVerifiedChapterInputs } from "./chapterRetention";
import { readStoppedChapterTeardown, scheduleChapterFinalization } from "./chapterShutdown";

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Recording = Doc<"chapterRecordings">;
type Ledger = Doc<"chapterReplayBoundaries">["ledger"];
type Input = Doc<"chapterReplayBoundaries">["inputs"][number];
type Outcome = "ignored" | "waiting_teardown" | "ended" | "recovering" | "cancelled" | "stopped";

const recoveryDelayMs = 60_000;
const recoveryBatchSize = 16;
const maxLedgerEvents = 256;
const maxBoundaryBytes = 768 * 1024;
const setupCategories = ["character", "setting", "problem", "tone", "visualFormat"] as const;

const isSandbox = () => process.env.APP_ENV === "test" || process.env.APP_ENV === "development";

async function readScope(ctx: MutationCtx, recording: Recording) {
  if (!isSandbox() || recording.binding.environment !== process.env.APP_ENV) return null;
  const [call, chapter, recordings] = await Promise.all([
    ctx.db.get(recording.callId),
    ctx.db.get(recording.chapterId),
    ctx.db
      .query("chapterRecordings")
      .withIndex("by_call", (q) => q.eq("callId", recording.callId))
      .take(2),
  ]);
  if (
    !call ||
    !chapter ||
    recordings.length !== 1 ||
    recordings[0]._id !== recording._id ||
    call.environment !== recording.binding.environment ||
    call.chapterId !== chapter._id ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId ||
    (call.open ? call.status !== "ENDING" : call.status !== "ENDED")
  ) {
    return null;
  }
  return { call, chapter };
}

function coversLogicalStreams(inputs: Input[], durationMs: number) {
  const streamEnds = new Map<string, number>();
  const objectKeys = new Set<string>();
  const egressIds = new Set<string>();
  const tracks = new Map<string, string>();
  for (const { binding, evidence } of [...inputs].sort(
    (a, b) => a.binding.offsetMs - b.binding.offsetMs,
  )) {
    const stream = `${binding.role}/${binding.source}`;
    const end = binding.offsetMs + evidence.durationMs;
    if (
      binding.offsetMs < (streamEnds.get(stream) ?? 0) ||
      end > durationMs ||
      objectKeys.has(binding.objectKey) ||
      egressIds.has(binding.egressId) ||
      (tracks.has(binding.trackSid) && tracks.get(binding.trackSid) !== stream)
    ) {
      return false;
    }
    streamEnds.set(stream, end);
    objectKeys.add(binding.objectKey);
    egressIds.add(binding.egressId);
    tracks.set(binding.trackSid, stream);
  }
  return streamEnds.size === 4;
}

async function readSealableLedger(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  recording: Recording,
  stoppedAt: number,
): Promise<Ledger | null> {
  const [setups, batons, events, turns, jobs, scenes] = await Promise.all([
    ctx.db
      .query("chapterSetupStates")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
      .take(2),
    ctx.db
      .query("chapterBatons")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterSetupEvents")
      .withIndex("by_chapter_sequence", (q) => q.eq("chapterId", chapter._id))
      .take(maxLedgerEvents + 1),
    ctx.db
      .query("chapterTurns")
      .withIndex("by_chapter_sequence", (q) => q.eq("chapterId", chapter._id))
      .take(maxLedgerEvents + 1),
    ctx.db
      .query("chapterTurnJobs")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
      .take(maxLedgerEvents + 1),
    ctx.db
      .query("chapterTurnScenes")
      .withIndex("by_chapter_version", (q) => q.eq("chapterId", chapter._id))
      .take(maxLedgerEvents + 1),
  ]);
  const setup = setups[0];
  const baton = batons[0];
  const authorityRevision = recording.startAuthorityRevision;
  if (
    setups.length !== 1 ||
    batons.length !== 1 ||
    events.length < 8 ||
    events.length > maxLedgerEvents ||
    turns.length > maxLedgerEvents ||
    jobs.length > maxLedgerEvents ||
    scenes.length > maxLedgerEvents ||
    setup.phase !== "locked" ||
    setup.seed === undefined ||
    setup.lockedAt === undefined ||
    setup.choices.length !== setupCategories.length ||
    setup.callId !== call._id ||
    setup.familyId !== call.familyId ||
    setup.profileId !== call.profileId ||
    setup.environment !== call.environment ||
    setup.recordingId !== recording._id ||
    !sameValue(setup.binding, recording.binding) ||
    baton.setupId !== setup._id ||
    baton.chapterId !== chapter._id ||
    baton.authorityRevision !== authorityRevision ||
    baton.status !== "LOCKED" ||
    baton.dueAt !== undefined ||
    baton.resumeOnRecovery !== undefined
  ) {
    return null;
  }

  const turnsById = new Map(turns.map((turn) => [turn._id, turn]));
  const scenesByVersion = new Map(scenes.map((scene) => [scene.version, scene]));
  if (
    turns.some(
      (turn, index) =>
        turn.sequence !== index + 1 ||
        turn.callId !== call._id ||
        turn.batonId !== baton._id ||
        turn.recordingId !== recording._id ||
        (turn.state.kind !== "cancelled" && turn.state.kind !== "published"),
    ) ||
    jobs.some(
      (job) =>
        job.callId !== call._id ||
        job.environment !== call.environment ||
        !turnsById.has(job.turnId) ||
        job.terminalAt === undefined ||
        job.dueAt !== undefined ||
        job.leaseUntil !== undefined ||
        (job.status !== "published" && job.status !== "cancelled" && job.status !== "dead_letter"),
    )
  ) {
    return null;
  }

  const started = new Map<Id<"chapterTurns">, number>();
  const submitted = new Set<Id<"chapterTurns">>();
  const seenCaptures = new Set<Id<"chapterTurns">>();
  const sealed: Ledger["events"] = [];
  let ending = false;
  let terminalLock = false;
  let sceneVersion = 0;
  let previousSceneAt = recording.startedAt - 1;
  for (const [index, event] of events.entries()) {
    const { recordingOffsetMs, turnId, kind } = event;
    const previous = sealed.at(-1);
    const category = setupCategories[index];
    const choice = setup.choices[index];
    const turn = turnId === undefined ? undefined : turnsById.get(turnId);
    const isScene = kind === "scene_published" || kind === "scene_fallback";
    if (
      event.sequence !== index + 1 ||
      event.callId !== call._id ||
      event.setupId !== setup._id ||
      event.authorityRevision !== authorityRevision ||
      !Number.isSafeInteger(recordingOffsetMs) ||
      recordingOffsetMs === undefined ||
      recordingOffsetMs < 0 ||
      event.occurredAt > stoppedAt ||
      recordingOffsetMs !== event.occurredAt - recording.startedAt ||
      !Number.isSafeInteger(event.callVersion) ||
      event.callVersion < 1 ||
      event.callVersion > call.version ||
      !Number.isSafeInteger(event.chapterVersion) ||
      event.chapterVersion < 1 ||
      event.chapterVersion > chapter.version ||
      !Number.isSafeInteger(event.batonVersion) ||
      event.batonVersion < 0 ||
      event.batonVersion > baton.version ||
      (previous !== undefined &&
        (recordingOffsetMs < previous.recordingOffsetMs ||
          event.callVersion < previous.callVersion ||
          event.chapterVersion < previous.chapterVersion ||
          event.batonVersion < previous.batonVersion)) ||
      (category !== undefined
        ? kind !== "seed_choice" ||
          !choice ||
          choice.sequence !== event.sequence ||
          choice.category !== category ||
          event.category !== category ||
          !choice.optionId ||
          choice.optionId !== event.optionId ||
          choice.role !== event.role ||
          choice.decidedAt !== event.occurredAt
        : kind === "seed_choice" || event.category !== undefined || event.optionId !== undefined) ||
      (index === 5
        ? kind !== "seed_lock" || event.occurredAt !== setup.lockedAt
        : kind === "seed_lock") ||
      (index === 6 && kind !== "baton_open") ||
      (turnId !== undefined && (!turn || turn.role !== event.role)) ||
      (isScene ? event.sceneVersion !== sceneVersion + 1 : event.sceneVersion !== undefined)
    ) {
      return null;
    }

    if (
      terminalLock &&
      !(
        ending &&
        kind === "scene_published" &&
        turnId === undefined &&
        event.role === "remote" &&
        index === events.length - 1
      )
    ) {
      return null;
    }
    if (kind === "chapter_ending") ending = true;
    if (
      kind === "baton_locked" &&
      event.batonVersion === baton.version &&
      (event.reason === "closed" ||
        ((event.reason === "interrupted" || event.reason === "expired") &&
          index === events.length - 1))
    ) {
      terminalLock = true;
    }
    if (kind === "turn_started") {
      if (!turnId || seenCaptures.has(turnId)) return null;
      seenCaptures.add(turnId);
      started.set(turnId, recordingOffsetMs);
    }
    if (kind === "turn_submitted") {
      if (!turnId || (started.get(turnId) ?? Infinity) >= recordingOffsetMs) return null;
      started.delete(turnId);
      submitted.add(turnId);
    }
    if (kind === "turn_cancelled" && turnId) {
      if (turn?.state.kind !== "cancelled") return null;
      started.delete(turnId);
      submitted.delete(turnId);
    }
    if (isScene) {
      if (turnId ? turn?.state.kind !== "published" || !submitted.delete(turnId) : !terminalLock)
        return null;
      sceneVersion += 1;
      const scene = scenesByVersion.get(sceneVersion);
      if (
        !scene ||
        event.occurredAt <= previousSceneAt ||
        event.occurredAt >= stoppedAt ||
        scene.publishedAt !== event.occurredAt ||
        scene.fallback !== (kind === "scene_fallback") ||
        (turnId
          ? scene.source !== "reviewed_sample" ||
            scene.turnId !== turnId ||
            turn?.state.kind !== "published" ||
            turn.state.sceneId !== scene._id
          : scene.source !== "reviewed_ending")
      )
        return null;
      previousSceneAt = event.occurredAt;
    }
    sealed.push({
      schemaVersion: event.schemaVersion,
      setupId: event.setupId,
      callId: event.callId,
      chapterId: event.chapterId,
      sequence: event.sequence,
      kind,
      role: event.role,
      callVersion: event.callVersion,
      authorityRevision: event.authorityRevision,
      chapterVersion: event.chapterVersion,
      batonVersion: event.batonVersion,
      occurredAt: event.occurredAt,
      recordingOffsetMs,
      ...(event.category === undefined ? {} : { category: event.category }),
      ...(event.optionId === undefined ? {} : { optionId: event.optionId }),
      ...(turnId === undefined ? {} : { turnId }),
      ...(event.sceneVersion === undefined ? {} : { sceneVersion: event.sceneVersion }),
      ...(event.reason === undefined ? {} : { reason: event.reason }),
    });
  }
  if (!terminalLock || started.size || submitted.size || scenes.length !== sceneVersion)
    return null;
  return { setupId: setup._id, authorityRevision, closedSequence: sealed.length, events: sealed };
}

function sameValue(left: object, right: object) {
  const ordered = (_key: string, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value;
  return JSON.stringify(left, ordered) === JSON.stringify(right, ordered);
}

async function readRetainedEvidence(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  recording: Recording,
  stoppedAt: number,
  now: number,
) {
  const [inputs, ledger] = await Promise.all([
    readVerifiedChapterInputs(ctx, recording._id, now),
    readSealableLedger(ctx, call, chapter, recording, stoppedAt),
  ]);
  if (!inputs || !ledger || !coversLogicalStreams(inputs, stoppedAt - recording.startedAt)) {
    return null;
  }
  const segments = await ctx.db
    .query("chapterSegments")
    .withIndex("by_stream", (q) => q.eq("recordingId", recording._id))
    .take(inputs.length + 1);
  if (
    segments.length !== inputs.length ||
    segments.some(
      (segment) =>
        segment.dueAt !== undefined ||
        segment.leaseUntil !== undefined ||
        segment.deadLetterAt !== undefined,
    )
  ) {
    return null;
  }
  // Keep the immutable snapshot within the document size limit, with room for binding metadata.
  if (new TextEncoder().encode(JSON.stringify({ inputs, ledger })).byteLength > maxBoundaryBytes) {
    return null;
  }
  return { inputs, ledger };
}

async function markRecovering(ctx: MutationCtx, chapter: Chapter, now: number) {
  if (chapter.status === "FINALIZING") {
    await ctx.db.patch(chapter._id, {
      status: "RECOVERING",
      version: chapter.version + 1,
      updatedAt: now,
    });
  }
}

/**
 * Evidence edges can arrive in either order. Closing the call first releases the live-session
 * slot even when storage, the ledger, or settlement needs operator recovery.
 */
export async function reconcileChapterFinalization(
  ctx: MutationCtx,
  recordingId: Id<"chapterRecordings">,
  now: number,
): Promise<Outcome> {
  let recording = await ctx.db.get(recordingId);
  if (!recording || recording.finalizationDueAt === null) return "ignored";
  const scope = await readScope(ctx, recording);
  if (!scope) return "ignored";
  const { call, chapter } = scope;
  if (recording.phase !== "stopped" || recording.revocation?.status !== "confirmed") {
    await refreshRecording(ctx, recordingId, now);
    recording = await ctx.db.get(recordingId);
    if (!recording) return "ignored";
  }

  const teardown = await readStoppedChapterTeardown(ctx, call, recording, now);
  if (!teardown) {
    await markRecovering(ctx, chapter, now);
    return "waiting_teardown";
  }
  if (call.open) {
    await ctx.db.patch(call._id, {
      status: "ENDED",
      open: false,
      endedAt: now,
      version: call.version + 1,
      reconnect: undefined,
      updatedAt: now,
    });
    await ctx.db.insert("auditLogs", {
      action: "chapter.call.ended",
      targetType: "call_session",
      targetId: call._id,
      metadata: { callVersion: call.version + 1 },
      createdAt: now,
    });
    await markRecovering(ctx, chapter, now);
    await scheduleChapterFinalization(ctx, recordingId, now);
    return "ended";
  }
  if (chapter.status !== "FINALIZING" && chapter.status !== "RECOVERING") {
    await ctx.db.patch(recordingId, { finalizationDueAt: null });
    return "ignored";
  }
  const family = await ctx.db.get(call.familyId);
  if (family && !(await hasChapterDeletion(ctx, call, family.ownerUserId))) {
    if (await hasNoChapterWork(ctx, call, chapter, recording)) {
      await ctx.db.patch(chapter._id, {
        status: "CANCELLED",
        version: chapter.version + 1,
        updatedAt: now,
      });
      if (!(await releaseChapterCredit(ctx, call, now)))
        throw new Error("chapter_credit_release_denied");
      await ctx.db.patch(recordingId, { finalizationDueAt: null });
      return "cancelled";
    }

    const evidence = await readRetainedEvidence(
      ctx,
      call,
      chapter,
      recording,
      teardown.stoppedAt,
      now,
    );
    if (evidence) {
      const [existingBoundary, existingJob] = await Promise.all([
        ctx.db
          .query("chapterReplayBoundaries")
          .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
          .first(),
        ctx.db
          .query("chapterCompositionOutbox")
          .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
          .first(),
      ]);
      if (existingBoundary || existingJob) throw new Error("chapter_finalization_conflict");
      const chapterVersion = chapter.version + 1;
      const boundaryId = await ctx.db.insert("chapterReplayBoundaries", {
        schemaVersion: 1,
        environment: call.environment,
        familyId: call.familyId,
        profileId: call.profileId,
        callId: call._id,
        chapterId: chapter._id,
        recordingId,
        ...teardown,
        callVersion: call.version,
        authorityRevision: call.authorityRevision,
        chapterVersion,
        recordingVersion: recording.version,
        startedAt: recording.startedAt,
        ...evidence,
        createdAt: now,
      });
      await ctx.db.insert("chapterCompositionOutbox", {
        schemaVersion: 1,
        kind: "COMPOSE_REPLAY",
        status: "PENDING",
        chapterId: chapter._id,
        boundaryId,
        manifestVersion: 1,
        idempotencyKey: `compose:${chapter._id}:1`,
        attempt: 0,
        notBefore: now,
        createdAt: now,
      });
      await ctx.db.patch(chapter._id, {
        status: "STOPPED",
        version: chapterVersion,
        updatedAt: now,
      });
      if (!(await consumeChapterCredit(ctx, call, now)))
        throw new Error("chapter_credit_consume_denied");
      await ctx.db.patch(recordingId, { finalizationDueAt: null });
      return "stopped";
    }
  }
  await markRecovering(ctx, chapter, now);
  return "recovering";
}

/** Legacy or interrupted evidence wakes are re-armed independently in bounded indexed batches. */
export async function recoverChapterFinalizations(ctx: MutationCtx, now: number) {
  const environment = process.env.APP_ENV;
  if (environment !== "development" && environment !== "test") return 0;
  let scheduled = 0;
  for (const phase of ["stopping", "stopped"] as const) {
    const due = await ctx.db
      .query("chapterRecordings")
      .withIndex("by_phase_finalization_due", (q) =>
        q
          .eq("binding.environment", environment)
          .eq("phase", phase)
          .gt("finalizationDueAt", null)
          .lte("finalizationDueAt", now),
      )
      .take(recoveryBatchSize);
    const legacy = await ctx.db
      .query("chapterRecordings")
      .withIndex("by_phase_finalization_due", (q) =>
        q
          .eq("binding.environment", environment)
          .eq("phase", phase)
          .eq("finalizationDueAt", undefined),
      )
      .take(recoveryBatchSize);
    for (const recording of [...due, ...legacy]) {
      await ctx.db.patch(recording._id, { finalizationDueAt: now + recoveryDelayMs });
      await scheduleChapterFinalization(ctx, recording._id, now);
      scheduled += 1;
    }
  }
  return scheduled;
}

/** The repair path must re-prove current authority and re-read the complete sealed inputs. */
export async function hasRepairableStoppedChapter(ctx: MutationCtx, call: Call, now: number) {
  const [boundaries, jobs, chapter, family] = await Promise.all([
    ctx.db
      .query("chapterReplayBoundaries")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .take(2),
    ctx.db
      .query("chapterCompositionOutbox")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .take(2),
    ctx.db.get(call.chapterId),
    ctx.db.get(call.familyId),
  ]);
  const boundary = boundaries[0];
  if (
    boundaries.length !== 1 ||
    jobs.length !== 1 ||
    jobs[0].boundaryId !== boundary._id ||
    call.open ||
    call.status !== "ENDED" ||
    boundary.callId !== call._id ||
    boundary.callVersion !== call.version ||
    boundary.authorityRevision !== call.authorityRevision ||
    boundary.environment !== call.environment ||
    boundary.familyId !== call.familyId ||
    boundary.profileId !== call.profileId ||
    !chapter ||
    chapter.status !== "STOPPED" ||
    boundary.chapterVersion !== chapter.version ||
    !family ||
    (await hasChapterDeletion(ctx, call, family.ownerUserId))
  )
    return false;
  const recording = await ctx.db.get(boundary.recordingId);
  if (
    !recording ||
    recording.version !== boundary.recordingVersion ||
    recording.startedAt !== boundary.startedAt ||
    !(await readScope(ctx, recording))
  )
    return false;
  const teardown = await readStoppedChapterTeardown(ctx, call, recording, now);
  if (
    !teardown ||
    teardown.stoppedAt !== boundary.stoppedAt ||
    teardown.shutdownIntentId !== boundary.shutdownIntentId ||
    teardown.revocationRequestId !== boundary.revocationRequestId
  )
    return false;
  const evidence = await readRetainedEvidence(
    ctx,
    call,
    chapter,
    recording,
    teardown.stoppedAt,
    now,
  );
  return (
    evidence !== null &&
    sameValue(evidence.ledger, boundary.ledger) &&
    sameValue(evidence.inputs, boundary.inputs)
  );
}
