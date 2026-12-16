import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { syntheticChapterTurnEnvironment } from "../../packages/validators/src/chapterTurnProcessing";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { actingAdultDevice } from "./calls";
import { requireChapterActingDevice } from "./childMode";
import { hasCurrentChapterAuthority } from "./chapterPresence";
import {
  closeTimedRecording,
  readChapterRecording,
  recoverRecordingHardEnds,
  stopChapterAtHardEnd,
} from "./chapterRecording";
import { selectSampleScene, type ChapterSampleScene } from "./chapterSampleScene";
import { readPublishedSceneIllustration } from "./chapterSceneIllustration";
import {
  allocateChapterTurn,
  chapterIdentity,
  isDenial,
  readLiveSetupAuthority,
  readLockedSetup,
  readSetupAuthority,
  sandboxEnvironment,
  validParticipantSid,
  validVersion,
  type ChapterSetupRole,
  type LiveSetupAuthority,
} from "./chapterSetup";
import {
  chapterExtensionMs,
  chapterHardLimitMs,
  firstChapterCheckpointMs,
} from "./chapterSetupTables";
import type { chapterTurnView, turnCommand } from "./chapterTurnTables";
import { readProfileConsentAuthority } from "./consentGrants";

type Context = QueryCtx | MutationCtx;
type Baton = Doc<"chapterBatons">;
type Turn = Doc<"chapterTurns">;
type Job = Doc<"chapterTurnJobs">;
type Recording = Doc<"chapterRecordings">;
type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Event = Doc<"chapterSetupEvents">;
type Capture = Extract<Turn["state"], { kind: "capturing" }>["capture"];
type TurnView = Infer<typeof chapterTurnView>;
type ReadArgs = { callId: Id<"callSessions">; participantSid: string };
type CommandArgs = ReadArgs & {
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedChapterVersion: number;
  expectedBatonVersion: number;
  requestId: string;
  command: Infer<typeof turnCommand>;
};

const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const captureMs = 60_000;
const fallbackMs = 12_000;
const leaseMs = 4_000;
const maxAttempts = 3;
const recoverLimit = 25;

const expireRef = makeFunctionReference<"mutation", { batonId: Baton["_id"] }>(
  "chapterTurns:expire",
);
const claimRef = makeFunctionReference<"mutation", { jobId: Job["_id"] }>("chapterTurns:claim");
const completeRef = makeFunctionReference<"mutation", { jobId: Job["_id"]; attempt: number }>(
  "chapterTurns:complete",
);

const phase: Record<Baton["status"], TurnView["phase"]> = {
  OPEN: "open",
  CAPTURING: "capturing",
  PROCESSING: "processing",
  CHECKPOINT: "checkpoint",
  LOCKED: "locked",
};

function nextRole(role: ChapterSetupRole): ChapterSetupRole {
  return role === "remote" ? "child" : "remote";
}

function chapterDeadline(recording: Recording) {
  return recording.startedAt + chapterHardLimitMs;
}

function storyBoundary(baton: Baton, recording: Recording) {
  return Math.min(
    baton.checkpointAt ?? recording.startedAt + firstChapterCheckpointMs,
    chapterDeadline(recording),
  );
}

function checkpointElapsed(baton: Baton, chapter: Chapter, recording: Recording, now: number) {
  const boundary = storyBoundary(baton, recording);
  return (
    chapter.status === "STORY_ACTIVE" && now >= boundary && boundary < chapterDeadline(recording)
  );
}

async function batonForCall(ctx: Context, callId: Call["_id"]) {
  const rows = await ctx.db
    .query("chapterBatons")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(2);
  return rows.length === 1 ? rows[0] : null;
}

async function getStory(ctx: Context, authority: LiveSetupAuthority) {
  if (authority.chapter.status !== "STORY_ACTIVE" && authority.chapter.status !== "CHECKPOINT")
    return null;
  const setup = await readLockedSetup(ctx, authority);
  if (!setup) return null;
  const baton = await batonForCall(ctx, authority.call._id);
  if (
    !baton ||
    baton.schemaVersion !== 1 ||
    (baton.status === "CHECKPOINT") !== (authority.chapter.status === "CHECKPOINT") ||
    baton.setupId !== setup._id ||
    baton.chapterId !== authority.chapter._id ||
    baton.chapterVersion !== authority.chapter.version ||
    baton.authorityRevision !== authority.call.authorityRevision ||
    baton.callVersion > authority.call.version ||
    baton.holderParticipantId !== chapterIdentity(authority.room, baton.holderRole)
  ) {
    return null;
  }
  const turn = baton.currentTurnId ? await ctx.db.get(baton.currentTurnId) : null;
  if (turn) {
    if (
      turn.callId !== baton.callId ||
      turn.chapterId !== baton.chapterId ||
      turn.batonId !== baton._id ||
      turn.recordingId !== authority.recording._id ||
      turn.role !== baton.holderRole ||
      turn.speakerId !== baton.holderParticipantId ||
      (baton.status === "OPEN" && turn.state.kind !== "open") ||
      (baton.status === "CAPTURING" && turn.state.kind !== "capturing") ||
      (baton.status === "PROCESSING" && turn.state.kind !== "submitted")
    ) {
      return null;
    }
  } else if (
    baton.currentTurnId ||
    (baton.status !== "CHECKPOINT" && (baton.status !== "OPEN" || baton.version !== 1))
  ) {
    return null;
  }
  const scene = baton.sceneId ? await ctx.db.get(baton.sceneId) : null;
  if (baton.sceneId && (!scene || scene.chapterId !== baton.chapterId)) return null;
  return { setup, baton, turn, scene };
}

type Story = NonNullable<Awaited<ReturnType<typeof getStory>>>;

async function forParticipant(ctx: Context, args: ReadArgs, now: number, adultOnly = false) {
  const environment = sandboxEnvironment();
  if (!environment || !validParticipantSid(args.participantSid)) return null;
  try {
    const { adult, device } = adultOnly
      ? await actingAdultDevice(ctx, environment)
      : await requireChapterActingDevice(ctx, environment, args.callId);
    const authority = await readSetupAuthority(
      ctx,
      environment,
      device,
      args.callId,
      args.participantSid,
      now,
      true,
    );
    if (!authority) return null;
    const story = await getStory(ctx, authority);
    return story ? { adult, device, authority, ...story } : null;
  } catch (error) {
    if (isDenial(error)) return null;
    throw error;
  }
}

function viewFor(
  authority: {
    call: Call;
    chapter: Chapter;
    recording: Recording;
    role: ChapterSetupRole;
  },
  baton: Baton,
  scene: Story["scene"],
): TurnView {
  const serverNow = Date.now();
  const hardEndAt = chapterDeadline(authority.recording);
  const boundary = storyBoundary(baton, authority.recording);
  const projectHardEnd = !baton.chapterClosed && serverNow >= hardEndAt;
  const closed = baton.chapterClosed || projectHardEnd;
  // Queries cannot write a missed clock transition. Project the single versioned checkpoint
  // transition a command or scheduled mutation will commit before evaluating its CAS.
  const projectCheckpoint = checkpointElapsed(
    baton,
    authority.chapter,
    authority.recording,
    serverNow,
  );
  const status = closed ? "LOCKED" : projectCheckpoint ? "CHECKPOINT" : baton.status;
  return {
    callId: baton.callId,
    version: authority.call.version,
    authorityRevision: authority.call.authorityRevision,
    chapterVersion: authority.chapter.version + Number(projectCheckpoint),
    role: authority.role,
    holder: baton.holderRole,
    batonVersion: baton.version + Number(projectCheckpoint) + Number(projectHardEnd),
    phase: phase[status],
    serverNow,
    checkpointAt: !closed && boundary < hardEndAt ? boundary : null,
    hardEndAt,
    expiresAt:
      status === "OPEN" || status === "CAPTURING" ? Math.min(baton.expiresAt, boundary) : null,
    scene: scene && {
      version: scene.version,
      art: scene.art,
      caption: scene.caption,
      fallback: scene.fallback,
    },
  };
}

export async function readChapterTurn(ctx: QueryCtx, args: ReadArgs): Promise<TurnView | null> {
  const now = Date.now();
  const current = await forParticipant(ctx, args, now);
  if (current) return viewFor(current.authority, current.baton, current.scene);
  const closed = await readClosedStory(ctx, args, now);
  return closed ? viewFor(closed, closed.baton, closed.scene) : null;
}

export async function resolveActiveChapterIllustration(
  ctx: QueryCtx,
  args: ReadArgs & { sceneVersion: number },
) {
  const environment = syntheticChapterTurnEnvironment(process.env);
  if (!environment || !validVersion(args.sceneVersion, 1)) return null;

  const now = Date.now();
  const current = await forParticipant(ctx, args, now);
  if (
    !current ||
    current.authority.environment !== environment ||
    current.baton.chapterClosed ||
    current.baton.status === "LOCKED" ||
    now >= chapterDeadline(current.authority.recording) ||
    current.scene?.version !== args.sceneVersion ||
    current.scene.source !== "reviewed_sample" ||
    current.scene.fallback ||
    !current.scene.illustrationJobId ||
    !(await canProcessSyntheticTurn(ctx, current.authority, now))
  ) {
    return null;
  }

  return readPublishedSceneIllustration(ctx, current.authority, current.baton, current.scene, now);
}

async function readClosedStory(ctx: Context, args: ReadArgs, now: number) {
  const environment = sandboxEnvironment();
  if (!environment || !validParticipantSid(args.participantSid)) return null;
  const recordingView = await readChapterRecording(ctx, args);
  if (recordingView?.phase !== "stopping" && recordingView?.phase !== "stopped") return null;
  const baton = await batonForCall(ctx, args.callId);
  if (baton?.status !== "LOCKED" || !baton.chapterClosed) return null;
  const [call, chapter, setup] = await Promise.all([
    ctx.db.get(args.callId),
    ctx.db.get(baton.chapterId),
    ctx.db.get(baton.setupId),
  ]);
  if (
    !call ||
    call.environment !== environment ||
    call.status !== "ENDING" ||
    call.chapterId !== baton.chapterId ||
    call.authorityRevision !== baton.authorityRevision + 1 ||
    !chapter ||
    chapter.status !== "FINALIZING" ||
    chapter.version !== baton.chapterVersion + 1 ||
    setup?.callId !== call._id ||
    setup.chapterId !== chapter._id ||
    !(await hasCurrentChapterAuthority(ctx, call, now))
  ) {
    return null;
  }
  const recording = await ctx.db.get(setup.recordingId);
  if (!recording || recording.callId !== call._id || recording.chapterId !== chapter._id)
    return null;
  const scene = baton.sceneId ? await ctx.db.get(baton.sceneId) : null;
  if (baton.sceneId && scene?.chapterId !== chapter._id) return null;
  return { call, chapter, recording, role: recordingView.role, baton, scene };
}

async function appendEvent(
  ctx: MutationCtx,
  baton: Baton,
  recording: Recording,
  kind: Event["kind"],
  now: number,
  metadata: Pick<Event, "turnId" | "sceneVersion" | "reason"> & Partial<Pick<Event, "role">> = {},
) {
  const latest = await ctx.db
    .query("chapterSetupEvents")
    .withIndex("by_chapter_sequence", (q) => q.eq("chapterId", baton.chapterId))
    .order("desc")
    .first();
  await ctx.db.insert("chapterSetupEvents", {
    schemaVersion: 1,
    setupId: baton.setupId,
    callId: baton.callId,
    chapterId: baton.chapterId,
    sequence: (latest?.sequence ?? 0) + 1,
    kind,
    role: baton.holderRole,
    callVersion: baton.callVersion,
    chapterVersion: baton.chapterVersion,
    authorityRevision: baton.authorityRevision,
    batonVersion: baton.version,
    occurredAt: now,
    recordingOffsetMs: now - recording.startedAt,
    idempotencyKey: `turn:${baton.version}:${kind}`,
    createdAt: now,
    ...metadata,
  });
}

async function currentMicrophone(
  ctx: Context,
  authority: LiveSetupAuthority,
  role: ChapterSetupRole,
  now: number,
) {
  const segment = await ctx.db
    .query("chapterSegments")
    .withIndex("by_stream", (q) =>
      q.eq("recordingId", authority.recording._id).eq("role", role).eq("source", "microphone"),
    )
    .order("desc")
    .first();
  // The shared live authority check already matches this latest segment to the recording and
  // requires fresh provider confirmation on all four streams.
  return segment?.participantSid === authority.connections[role] &&
    segment.publishedAt <= now &&
    segment.confirmedAt !== undefined &&
    segment.confirmedAt <= now
    ? segment
    : null;
}

function captureStillAuthorized(
  capture: Capture,
  authority: LiveSetupAuthority,
  role: ChapterSetupRole,
) {
  return (
    capture.callVersion === authority.call.version &&
    capture.authorityRevision === authority.call.authorityRevision &&
    capture.chapterVersion === authority.chapter.version &&
    capture.recordingVersion === authority.recording.version &&
    capture.participantSid === authority.connections[role] &&
    capture.peerSid === authority.connections[nextRole(role)]
  );
}

function advancedBaton(baton: Baton, call: Call, now: number): Baton {
  return { ...baton, version: baton.version + 1, callVersion: call.version, updatedAt: now };
}

async function openNext(
  ctx: MutationCtx,
  baton: Baton,
  recording: Recording,
  sequence: number,
  role: ChapterSetupRole,
  now: number,
): Promise<Baton> {
  const expiresAt = storyBoundary(baton, recording);
  const next: Baton = {
    ...baton,
    holderRole: role,
    holderParticipantId:
      role === "remote"
        ? recording.binding.remoteParticipantId
        : recording.binding.childParticipantId,
    openedAt: now,
    expiresAt,
    dueAt: expiresAt,
    resumeOnRecovery: undefined,
    status: "OPEN",
  };
  const currentTurnId = await allocateChapterTurn(ctx, next, recording._id, sequence, now);
  await ctx.db.patch(baton._id, {
    version: next.version,
    status: next.status,
    holderRole: next.holderRole,
    holderParticipantId: next.holderParticipantId,
    openedAt: next.openedAt,
    expiresAt,
    dueAt: expiresAt,
    resumeOnRecovery: undefined,
    currentTurnId,
    sceneId: next.sceneId,
    chapterVersion: next.chapterVersion,
    checkpointAt: next.checkpointAt,
    callVersion: next.callVersion,
    updatedAt: next.updatedAt,
  });
  await appendEvent(ctx, next, recording, "baton_open", now, { turnId: currentTurnId });
  // The current story-boundary timer stays valid as the singleton baton passes between holders.
  return { ...next, currentTurnId };
}

async function cancelTurn(
  ctx: MutationCtx,
  turn: Turn | null,
  now: number,
  jobStatus: "cancelled" | "dead_letter",
) {
  if (!turn || turn.state.kind === "cancelled" || turn.state.kind === "published") return;
  if (turn.state.kind === "submitted") {
    const job = await ctx.db.get(turn.state.jobId);
    if (job && (job.status === "pending" || job.status === "running")) {
      await ctx.db.patch(job._id, {
        status: jobStatus,
        dueAt: undefined,
        leaseUntil: undefined,
        workerId: undefined,
        leaseToken: undefined,
        terminalAt: now,
      });
    }
  }
  await ctx.db.patch(turn._id, { state: { kind: "cancelled", cancelledAt: now } });
}

async function endCurrent(
  ctx: MutationCtx,
  previous: Baton,
  call: Call,
  recording: Recording,
  turn: Turn | null,
  reason: NonNullable<Event["reason"]>,
  now: number,
  mode: "reopen" | "suspend" | "close",
) {
  const baton = advancedBaton(previous, call, now);
  await cancelTurn(ctx, turn, now, reason === "processing_failed" ? "dead_letter" : "cancelled");
  if (turn?.state.kind !== "cancelled") {
    await appendEvent(ctx, baton, recording, "turn_cancelled", now, { turnId: turn?._id, reason });
  }
  const deadline = storyBoundary(baton, recording);
  if (mode === "reopen" && now < deadline) {
    const role = reason === "passed" ? nextRole(baton.holderRole) : baton.holderRole;
    if (reason === "passed") {
      await appendEvent(ctx, baton, recording, "baton_passed", now, { turnId: turn?._id });
    }
    return openNext(ctx, baton, recording, (turn?.sequence ?? 0) + 1, role, now);
  }
  const suspended = mode === "suspend" && now < chapterDeadline(recording);
  await ctx.db.patch(baton._id, {
    version: baton.version,
    status: "LOCKED",
    dueAt: suspended ? deadline : undefined,
    resumeOnRecovery: suspended ? true : undefined,
    callVersion: baton.callVersion,
    updatedAt: now,
  });
  await appendEvent(ctx, baton, recording, "baton_locked", now, { turnId: turn?._id, reason });
  return { ...baton, status: "LOCKED" as const };
}

async function enterCheckpoint(
  ctx: MutationCtx,
  baton: Baton,
  call: Call,
  chapter: Chapter,
  recording: Recording,
  now: number,
): Promise<void> {
  const boundary = storyBoundary(baton, recording);
  if (
    chapter.status !== "STORY_ACTIVE" ||
    chapter.version !== baton.chapterVersion ||
    now < boundary ||
    now >= chapterDeadline(recording)
  ) {
    return;
  }
  const next: Baton = {
    ...advancedBaton(baton, call, now),
    chapterVersion: chapter.version + 1,
    status: "CHECKPOINT",
    expiresAt: boundary,
    checkpointAt: boundary,
    dueAt: chapterDeadline(recording),
    resumeOnRecovery: undefined,
  };
  const turn = baton.currentTurnId ? await ctx.db.get(baton.currentTurnId) : null;
  if (turn && turn.state.kind !== "cancelled" && turn.state.kind !== "published") {
    await cancelTurn(ctx, turn, now, "cancelled");
    await appendEvent(ctx, next, recording, "turn_cancelled", now, {
      turnId: turn._id,
      reason: "expired",
    });
  }
  await writeCheckpoint(ctx, next, chapter, recording, now);
}

async function writeCheckpoint(
  ctx: MutationCtx,
  baton: Baton,
  chapter: Chapter,
  recording: Recording,
  now: number,
) {
  await ctx.db.patch(chapter._id, {
    status: "CHECKPOINT",
    version: baton.chapterVersion,
    updatedAt: now,
  });
  await ctx.db.patch(baton._id, {
    version: baton.version,
    chapterVersion: baton.chapterVersion,
    callVersion: baton.callVersion,
    status: "CHECKPOINT",
    expiresAt: baton.expiresAt,
    checkpointAt: baton.checkpointAt,
    dueAt: baton.dueAt,
    resumeOnRecovery: undefined,
    updatedAt: now,
  });
  await appendEvent(ctx, baton, recording, "checkpoint_shown", now, { role: "remote" });
}

async function closeBaton(
  ctx: MutationCtx,
  baton: Baton,
  call: Call,
  chapter: Chapter,
  recording: Recording,
  kind: "chapter_pausing" | "chapter_ending" | "chapter_hard_end",
  now: number,
) {
  const next: Baton = {
    ...advancedBaton(baton, call, now),
    // If a read could already have observed the overdue checkpoint, its projected
    // version must precede the hard-end lock even when no timer committed it.
    version:
      baton.version +
      1 +
      Number(kind === "chapter_hard_end" && checkpointElapsed(baton, chapter, recording, now)),
    chapterVersion: chapter.version + 1,
    status: "LOCKED",
    chapterClosed: true,
    dueAt: undefined,
    resumeOnRecovery: undefined,
  };
  const turn = baton.currentTurnId ? await ctx.db.get(baton.currentTurnId) : null;
  if (turn && turn.state.kind !== "cancelled" && turn.state.kind !== "published") {
    await cancelTurn(ctx, turn, now, "cancelled");
    await appendEvent(ctx, next, recording, "turn_cancelled", now, {
      turnId: turn._id,
      reason: "closed",
    });
  }
  await ctx.db.patch(baton._id, {
    version: next.version,
    chapterVersion: next.chapterVersion,
    callVersion: call.version,
    status: next.status,
    chapterClosed: true,
    dueAt: undefined,
    resumeOnRecovery: undefined,
    updatedAt: now,
  });
  await appendEvent(ctx, next, recording, kind, now, { role: "remote" });
  await appendEvent(ctx, next, recording, "baton_locked", now, { reason: "closed" });
  return next;
}

export async function lockTurnsAtHardEnd(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  recording: Recording,
  now: number,
) {
  const baton = await batonForCall(ctx, call._id);
  if (baton?.chapterId === chapter._id && !baton.chapterClosed) {
    await closeBaton(ctx, baton, call, chapter, recording, "chapter_hard_end", now);
  }
}

async function resumeFromCheckpoint(
  ctx: MutationCtx,
  current: Story & { authority: LiveSetupAuthority },
  now: number,
) {
  const { baton, turn, authority } = current;
  const { call, chapter, recording } = authority;
  const checkpointAt = Math.min(
    storyBoundary(baton, recording) + chapterExtensionMs,
    chapterDeadline(recording),
  );
  const active: Chapter = {
    ...chapter,
    status: "STORY_ACTIVE",
    version: chapter.version + 1,
    updatedAt: now,
  };
  const next = { ...advancedBaton(baton, call, now), chapterVersion: active.version, checkpointAt };
  await appendEvent(ctx, next, recording, "chapter_continued", now, { role: "remote" });
  if (checkpointAt <= now) {
    const waiting = { ...next, expiresAt: checkpointAt };
    await writeCheckpoint(ctx, waiting, chapter, recording, now);
    return { baton: waiting, chapter: { ...active, status: "CHECKPOINT" as const } };
  }
  await ctx.db.patch(chapter._id, {
    status: active.status,
    version: active.version,
    updatedAt: now,
  });
  const opened = await openNext(
    ctx,
    next,
    recording,
    (turn?.sequence ?? 0) + 1,
    baton.holderRole,
    now,
  );
  await ctx.scheduler.runAt(checkpointAt, expireRef, { batonId: baton._id });
  return { baton: opened, chapter: active };
}

type ClosingChoice = "pause" | "ending" | "end";

async function finishCheckpoint(
  ctx: MutationCtx,
  current: Story & {
    authority: LiveSetupAuthority;
    adult: Doc<"users">;
    device: Doc<"trustedDevices">;
  },
  command: ClosingChoice,
  now: number,
) {
  const { baton, scene: previous, setup, authority, adult, device } = current;
  const { call, chapter, recording } = authority;
  const pause = command === "pause";
  let next = await closeBaton(
    ctx,
    baton,
    call,
    chapter,
    recording,
    pause ? "chapter_pausing" : "chapter_ending",
    now,
  );
  let scene = previous;
  if (command === "ending") {
    const sample = selectSampleScene({
      sequence: 3,
      ageBand: authority.profile.ageBand,
      seed: Object.fromEntries(setup.choices.map(({ category, optionId }) => [category, optionId])),
    });
    if (!sample || sample.fallback) throw new Error("Missing reviewed chapter ending");
    const sceneId = await ctx.db.insert("chapterTurnScenes", {
      schemaVersion: 1,
      chapterId: chapter._id,
      source: "reviewed_ending",
      sampleVersion: 1,
      publishedAt: now,
      version: (previous?.version ?? 0) + 1,
      ...sample,
    });
    scene = await ctx.db.get(sceneId);
    if (!scene) throw new Error("Missing published chapter ending");
    next = { ...next, sceneId };
    await ctx.db.patch(baton._id, { sceneId });
    await appendEvent(ctx, next, recording, "scene_published", now, {
      role: "remote",
      sceneVersion: scene.version,
    });
  }
  const stopped = await closeTimedRecording(
    ctx,
    call,
    chapter,
    recording,
    now,
    pause ? "PAUSING" : "ENDING",
    { adultId: adult._id, deviceId: device._id },
  );
  return { baton: next, authority: { ...stopped, role: "remote" as const }, scene };
}

export async function interruptChapterTurns(
  ctx: MutationCtx,
  call: Call,
  recording: Recording,
  now: number,
  terminal: boolean,
) {
  if (sandboxEnvironment() !== call.environment) return;
  const baton = await batonForCall(ctx, call._id);
  if (!baton || baton.chapterId !== recording.chapterId) return;
  if (baton.status === "LOCKED") {
    if (terminal && baton.resumeOnRecovery) {
      await ctx.db.patch(baton._id, { resumeOnRecovery: undefined, dueAt: undefined });
    }
    return;
  }
  if (!terminal && (baton.status === "OPEN" || baton.status === "CHECKPOINT")) return;
  const turn = baton.currentTurnId ? await ctx.db.get(baton.currentTurnId) : null;
  if (turn && turn.recordingId !== recording._id) return;
  await endCurrent(
    ctx,
    baton,
    call,
    recording,
    turn,
    terminal ? "closed" : "interrupted",
    now,
    terminal ? "close" : "suspend",
  );
}

export async function resumeChapterTurns(ctx: MutationCtx, call: Call, now: number) {
  const environment = sandboxEnvironment();
  if (!environment || call.environment !== environment || call.status !== "ACTIVE") return;
  const baton = await batonForCall(ctx, call._id);
  if (baton && (baton.checkpointAt === undefined || (baton.dueAt ?? Infinity) <= now)) {
    await expireChapterTurn(ctx, baton._id, now);
    if (baton.version !== (await ctx.db.get(baton._id))?.version) return;
  }
  if (!baton?.resumeOnRecovery || baton.status !== "LOCKED") return;
  const authority = await readLiveSetupAuthority(ctx, environment, call._id, now);
  if (!authority) return;
  const story = await getStory(ctx, authority);
  if (story && now >= storyBoundary(baton, authority.recording)) {
    await enterCheckpoint(ctx, story.baton, call, authority.chapter, authority.recording, now);
    return;
  }
  if (story?.turn?.state.kind !== "cancelled") return;
  await openNext(
    ctx,
    advancedBaton(baton, call, now),
    authority.recording,
    story.turn.sequence + 1,
    baton.holderRole,
    now,
  );
}

async function commandReceipt(
  ctx: Context,
  args: CommandArgs,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
  batonVersion: number,
) {
  const receipts = await ctx.db
    .query("chapterTurnReceipts")
    .withIndex("by_call_device_request", (q) =>
      q.eq("callId", args.callId).eq("deviceId", deviceId).eq("requestId", args.requestId),
    )
    .take(2);
  const [receipt] = receipts;
  if (!receipt) return "new";
  return receipts.length === 1 &&
    receipt.adultId === adultId &&
    receipt.participantSid === args.participantSid &&
    receipt.command === args.command &&
    receipt.expectedCallVersion === args.expectedCallVersion &&
    receipt.expectedAuthorityRevision === args.expectedAuthorityRevision &&
    receipt.expectedChapterVersion === args.expectedChapterVersion &&
    receipt.expectedBatonVersion === args.expectedBatonVersion &&
    receipt.resultBatonVersion === batonVersion
    ? "replay"
    : "denied";
}

async function replayClosedCommand(ctx: MutationCtx, args: CommandArgs, now: number) {
  if (args.command !== "pause" && args.command !== "ending" && args.command !== "end") return null;
  const closed = await readClosedStory(ctx, args, now);
  if (closed?.role !== "remote") return null;
  try {
    const { adult, device } = await actingAdultDevice(ctx, closed.call.environment);
    const receipt = await commandReceipt(ctx, args, adult._id, device._id, closed.baton.version);
    return receipt === "replay" ? viewFor(closed, closed.baton, closed.scene) : null;
  } catch (error) {
    if (isDenial(error)) return null;
    throw error;
  }
}

export async function commandChapterTurn(
  ctx: MutationCtx,
  args: CommandArgs,
): Promise<TurnView | null> {
  if (
    !requestIdPattern.test(args.requestId) ||
    !validVersion(args.expectedCallVersion, 1) ||
    !validVersion(args.expectedAuthorityRevision, 1) ||
    !validVersion(args.expectedChapterVersion, 1) ||
    !validVersion(args.expectedBatonVersion, 1)
  )
    return null;

  const now = Date.now();
  const checkpointChoice =
    args.command === "continue" ||
    args.command === "pause" ||
    args.command === "ending" ||
    args.command === "end";
  let current = await forParticipant(ctx, args, now, checkpointChoice);
  if (!current) return replayClosedCommand(ctx, args, now);
  if (now >= chapterDeadline(current.authority.recording)) {
    await stopChapterAtHardEnd(ctx, current.authority.recording, now);
    return null;
  }
  if (
    current.authority.chapter.status === "STORY_ACTIVE" &&
    now >= storyBoundary(current.baton, current.authority.recording)
  ) {
    const { call, chapter, recording } = current.authority;
    await enterCheckpoint(ctx, current.baton, call, chapter, recording, now);
    current = await forParticipant(ctx, args, now, checkpointChoice);
    if (!current) return null;
  }
  const { authority, baton, device, adult, scene } = current;
  const { call, chapter, recording } = authority;
  if (
    args.expectedCallVersion !== call.version ||
    args.expectedAuthorityRevision !== call.authorityRevision ||
    now < recording.startedAt
  )
    return null;

  if (baton.status === "CAPTURING" && now >= baton.expiresAt) {
    await expireChapterTurn(ctx, baton._id, now);
    return null;
  }
  const receipt = await commandReceipt(ctx, args, adult._id, device._id, baton.version);
  if (receipt !== "new") return receipt === "replay" ? viewFor(authority, baton, scene) : null;

  if (
    args.expectedChapterVersion !== chapter.version ||
    args.expectedBatonVersion !== baton.version
  )
    return null;
  if (checkpointChoice) {
    if (authority.role !== "remote" || baton.status !== "CHECKPOINT") return null;
  } else if (authority.role !== baton.holderRole || chapter.status !== "STORY_ACTIVE") {
    return null;
  }

  let turn = current.turn;
  let next = advancedBaton(baton, call, now);
  let replyAuthority: Parameters<typeof viewFor>[0] = authority;
  let replyScene = scene;
  const boundary = storyBoundary(baton, recording);
  switch (args.command) {
    case "start": {
      if (baton.status !== "OPEN") return null;
      const segment = await currentMicrophone(ctx, authority, baton.holderRole, now);
      if (!segment) return null;
      // Additive bridge for a sandbox setup locked before initial turn allocation was introduced.
      if (!turn) {
        const firstTurnId = await allocateChapterTurn(ctx, baton, recording._id, 1, baton.openedAt);
        turn = await ctx.db.get(firstTurnId);
        if (!turn) throw new Error("Missing initialized chapter turn");
        await ctx.scheduler.runAt(boundary, expireRef, { batonId: baton._id });
      }
      const capture: Capture = {
        segmentId: segment._id,
        trackSid: segment.trackSid,
        participantSid: args.participantSid,
        peerSid: authority.connections[nextRole(baton.holderRole)],
        recordingVersion: recording.version,
        callVersion: call.version,
        authorityRevision: call.authorityRevision,
        chapterVersion: chapter.version,
        startedAt: now,
        startOffsetMs: now - recording.startedAt,
      };
      const expiresAt = Math.min(now + captureMs, boundary);
      next = { ...next, status: "CAPTURING", expiresAt, dueAt: expiresAt };
      await ctx.db.patch(turn._id, { state: { kind: "capturing", capture } });
      await ctx.db.patch(baton._id, {
        currentTurnId: turn._id,
        status: next.status,
        version: next.version,
        expiresAt,
        dueAt: expiresAt,
        callVersion: call.version,
        updatedAt: now,
      });
      await appendEvent(ctx, next, recording, "turn_started", now, { turnId: turn._id });
      await ctx.scheduler.runAt(expiresAt, expireRef, { batonId: baton._id });
      break;
    }
    case "submit": {
      if (baton.status !== "CAPTURING" || turn?.state.kind !== "capturing") return null;
      const { capture } = turn.state;
      if (
        now <= capture.startedAt ||
        now - capture.startedAt >= captureMs ||
        !captureStillAuthorized(capture, authority, turn.role)
      )
        return null;
      const segment = await currentMicrophone(ctx, authority, turn.role, now);
      if (segment?._id !== capture.segmentId || segment.trackSid !== capture.trackSid) return null;
      const environment = sandboxEnvironment();
      if (environment !== call.environment || !environment) return null;
      const configuredMode = process.env.CHAPTER_TURN_PROCESSING;
      const synthetic = syntheticChapterTurnEnvironment(process.env) === environment;
      if (
        process.env.NODE_ENV === "production" ||
        (configuredMode !== undefined && configuredMode !== "sample" && !synthetic) ||
        (synthetic && !(await canProcessSyntheticTurn(ctx, authority, now)))
      )
        return null;
      const fallbackAt = Math.min(now + fallbackMs, boundary);
      const jobId = await ctx.db.insert("chapterTurnJobs", {
        schemaVersion: 1,
        environment,
        callId: call._id,
        chapterId: chapter._id,
        batonVersion: next.version,
        turnId: turn._id,
        status: "pending",
        attempt: 0,
        dueAt: now,
        fallbackAt,
        ...(synthetic ? { processingMode: "synthetic" } : {}),
      });
      const interval = { ...capture, endedAt: now, endOffsetMs: now - recording.startedAt };
      await ctx.db.patch(turn._id, { state: { kind: "submitted", interval, jobId } });
      const expiresAt = boundary;
      next = { ...next, status: "PROCESSING", expiresAt, dueAt: expiresAt };
      await ctx.db.patch(baton._id, {
        status: next.status,
        version: next.version,
        expiresAt,
        dueAt: expiresAt,
        callVersion: call.version,
        updatedAt: now,
      });
      await appendEvent(ctx, next, recording, "turn_submitted", now, { turnId: turn._id });
      if (!synthetic) await ctx.scheduler.runAt(now, claimRef, { jobId });
      await ctx.scheduler.runAt(fallbackAt, claimRef, { jobId });
      break;
    }
    case "cancel":
      if (baton.status !== "CAPTURING" || turn?.state.kind !== "capturing") return null;
      next = await endCurrent(ctx, baton, call, recording, turn, "cancelled", now, "reopen");
      break;
    case "pass":
      if (baton.status !== "OPEN") return null;
      // Pre-upgrade version 1 still represents the first unused turn.
      if (!turn) {
        const firstTurnId = await allocateChapterTurn(ctx, baton, recording._id, 1, baton.openedAt);
        turn = await ctx.db.get(firstTurnId);
        if (!turn) throw new Error("Missing first chapter turn");
        await ctx.scheduler.runAt(boundary, expireRef, { batonId: baton._id });
      }
      next = await endCurrent(ctx, baton, call, recording, turn, "passed", now, "reopen");
      break;
    case "continue": {
      const continued = await resumeFromCheckpoint(ctx, current, now);
      next = continued.baton;
      replyAuthority = { ...authority, chapter: continued.chapter };
      break;
    }
    case "pause":
    case "ending":
    case "end": {
      const closed = await finishCheckpoint(ctx, current, args.command, now);
      next = closed.baton;
      replyAuthority = closed.authority;
      replyScene = closed.scene;
      break;
    }
  }

  await ctx.db.insert("chapterTurnReceipts", {
    ...args,
    deviceId: device._id,
    adultId: adult._id,
    resultBatonVersion: next.version,
    createdAt: now,
  });
  return viewFor(replyAuthority, next, replyScene);
}

export async function expireChapterTurn(ctx: MutationCtx, batonId: Baton["_id"], now: number) {
  const environment = sandboxEnvironment();
  if (!environment) return;
  const baton = await ctx.db.get(batonId);
  if (!baton || baton.chapterClosed) return;
  const call = await ctx.db.get(baton.callId);
  const setup = await ctx.db.get(baton.setupId);
  if (!call || call.environment !== environment || !setup || setup.callId !== call._id) return;
  const recording = await ctx.db.get(setup.recordingId);
  if (!recording || recording.callId !== call._id || recording.chapterId !== baton.chapterId)
    return;
  if (now >= chapterDeadline(recording)) {
    await stopChapterAtHardEnd(ctx, recording, now);
    return;
  }
  const chapter = await ctx.db.get(baton.chapterId);
  const canRecover = call.open && (call.status === "ACTIVE" || call.status === "RECONNECTING");
  if (canRecover && chapter && now >= storyBoundary(baton, recording)) {
    if (chapter.status === "STORY_ACTIVE") {
      if (await hasCurrentChapterAuthority(ctx, call, now)) {
        await enterCheckpoint(ctx, baton, call, chapter, recording, now);
      } else if (baton.status === "CAPTURING" || baton.status === "PROCESSING") {
        const turn = baton.currentTurnId ? await ctx.db.get(baton.currentTurnId) : null;
        await endCurrent(ctx, baton, call, recording, turn, "interrupted", now, "suspend");
      }
    }
    return;
  }
  if (baton.status !== "CAPTURING" || now < baton.expiresAt) return;
  const turn = baton.currentTurnId ? await ctx.db.get(baton.currentTurnId) : null;
  const authority = canRecover
    ? await readLiveSetupAuthority(ctx, environment, call._id, now)
    : null;
  const mode = !canRecover
    ? "close"
    : authority?.chapter.status === "STORY_ACTIVE"
      ? "reopen"
      : "suspend";
  await endCurrent(ctx, baton, call, recording, turn, "expired", now, mode);
}

async function canProcessSyntheticTurn(ctx: Context, authority: LiveSetupAuthority, now: number) {
  const { call, chapter } = authority;
  const [deletion, consent] = await Promise.all([
    ctx.db
      .query("chapterDeletionRequests")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
      .first(),
    readProfileConsentAuthority(
      ctx,
      { familyId: call.familyId, profileId: call.profileId },
      ["child_session", "chapter_capture", "submitted_turn_processing"],
      now,
    ),
  ]);
  return (
    !deletion &&
    consent.allowed &&
    consent.grantId === call.consentGrantId &&
    consent.grantVersion === call.consentGrantVersion
  );
}

export async function readSubmittedTurn(ctx: Context, job: Job, now: number) {
  const authority = await readLiveSetupAuthority(ctx, job.environment, job.callId, now);
  const story = authority && (await getStory(ctx, authority));
  const turn = story?.turn;
  const submitted = turn?.state.kind === "submitted" ? turn.state : null;
  if (
    !authority ||
    !story ||
    story.baton.status !== "PROCESSING" ||
    story.baton.version !== job.batonVersion ||
    turn?._id !== job.turnId ||
    !submitted ||
    submitted.jobId !== job._id ||
    turn.chapterId !== job.chapterId ||
    now >= storyBoundary(story.baton, authority.recording) ||
    !captureStillAuthorized(submitted.interval, authority, turn.role)
  )
    return null;
  if (job.processingMode === "synthetic") {
    if (syntheticChapterTurnEnvironment(process.env) !== job.environment) return null;
    const segment = await currentMicrophone(ctx, authority, turn.role, now);
    const interval = submitted.interval;
    if (
      segment?._id !== interval.segmentId ||
      segment.trackSid !== interval.trackSid ||
      !segment.open ||
      segment.stopRequested ||
      segment.chapter.callId !== job.callId ||
      segment.chapter.chapterId !== job.chapterId ||
      segment.chapter.environment !== job.environment ||
      // The room and raw tracks retain the handoff revision. The interval was sealed
      // under the live call revision checked by captureStillAuthorized above.
      interval.authorityRevision !== authority.room.provision.authorityRevision ||
      segment.chapter.authorityRevision !== authority.room.provision.handoffRevision ||
      [authority.recording.binding, authority.room.binding].some(
        (binding) =>
          segment.chapter.environment !== binding.environment ||
          segment.chapter.callId !== binding.callId ||
          segment.chapter.chapterId !== binding.chapterId ||
          segment.chapter.authorityRevision !== binding.authorityRevision ||
          segment.chapter.chapterRoomName !== binding.chapterRoomName ||
          segment.chapter.roomSid !== binding.roomSid ||
          segment.chapter.remoteParticipantId !== binding.remoteParticipantId ||
          segment.chapter.childParticipantId !== binding.childParticipantId ||
          segment.chapter.supervisorParticipantId !== binding.supervisorParticipantId,
      ) ||
      segment.chapter.chapterRoomName !== authority.room.media.chapterRoomName ||
      segment.chapter.roomSid !== authority.room.provision.roomSid ||
      (turn.role === "remote"
        ? segment.chapter.remoteParticipantId
        : segment.chapter.childParticipantId) !== turn.speakerId ||
      !Number.isSafeInteger(interval.startedAt) ||
      !Number.isSafeInteger(interval.endedAt) ||
      interval.startedAt < segment.publishedAt ||
      interval.endedAt > now ||
      interval.endOffsetMs <= interval.startOffsetMs ||
      interval.endedAt - interval.startedAt >= captureMs ||
      interval.startOffsetMs !== interval.startedAt - authority.recording.startedAt ||
      interval.endOffsetMs !== interval.endedAt - authority.recording.startedAt ||
      !(await canProcessSyntheticTurn(ctx, authority, now))
    )
      return null;
  }
  return { authority, story, turn, submitted };
}

export async function invalidateTurnJob(ctx: MutationCtx, job: Job, now: number) {
  const baton = await batonForCall(ctx, job.callId);
  if (
    baton?.version === job.batonVersion &&
    baton.currentTurnId === job.turnId &&
    baton.status === "PROCESSING"
  ) {
    const call = await ctx.db.get(job.callId);
    const setup = await ctx.db.get(baton.setupId);
    const recording = setup && (await ctx.db.get(setup.recordingId));
    if (call && recording && recording.chapterId === job.chapterId) {
      const turn = await ctx.db.get(job.turnId);
      const canRecover = call.open && (call.status === "ACTIVE" || call.status === "RECONNECTING");
      const authority =
        canRecover && job.processingMode !== "synthetic"
          ? await readLiveSetupAuthority(ctx, job.environment, job.callId, now)
          : null;
      const story = authority && (await getStory(ctx, authority));
      const mode = !canRecover ? "close" : story ? "reopen" : "suspend";
      await endCurrent(ctx, baton, call, recording, turn, "interrupted", now, mode);
      return;
    }
  }
  await ctx.db.patch(job._id, {
    status: "cancelled",
    dueAt: undefined,
    leaseUntil: undefined,
    workerId: undefined,
    leaseToken: undefined,
    terminalAt: now,
  });
}

type SubmittedTurn = NonNullable<Awaited<ReturnType<typeof readSubmittedTurn>>>;

async function finishJob(ctx: MutationCtx, job: Job, now: number, forceFallback: boolean) {
  const current = await readSubmittedTurn(ctx, job, now);
  if (!current) return invalidateTurnJob(ctx, job, now);
  const {
    authority,
    story: { baton, setup, scene },
    turn,
  } = current;
  const { call, recording } = authority;
  const seed = Object.fromEntries(
    setup.choices.map(({ category, optionId }) => [category, optionId]),
  );
  const version = (scene?.version ?? 0) + 1;
  const sample = selectSampleScene({
    sequence: version,
    ageBand: authority.profile.ageBand,
    seed,
    forceFallback,
  });
  if (!sample) {
    if (forceFallback) {
      await endCurrent(ctx, baton, call, recording, turn, "processing_failed", now, "reopen");
    } else {
      const dueAt = Math.min(now + 1_000, job.fallbackAt);
      await ctx.db.patch(job._id, { status: "pending", dueAt, leaseUntil: undefined });
      await ctx.scheduler.runAt(dueAt, claimRef, { jobId: job._id });
    }
    return;
  }

  await publishSubmittedTurn(ctx, job, current, sample, now);
}

export async function publishSubmittedTurn(
  ctx: MutationCtx,
  job: Job,
  { authority, story, turn, submitted }: SubmittedTurn,
  sample: ChapterSampleScene,
  now: number,
  illustrationJobId?: Id<"chapterTurnJobs">,
) {
  const { baton, scene } = story;
  const { call, recording } = authority;
  const version = (scene?.version ?? 0) + 1;
  const sceneId = await ctx.db.insert("chapterTurnScenes", {
    schemaVersion: 1,
    chapterId: job.chapterId,
    turnId: turn._id,
    ...(illustrationJobId ? { illustrationJobId } : {}),
    source: "reviewed_sample",
    sampleVersion: 1,
    publishedAt: now,
    version,
    ...sample,
  });
  await ctx.db.patch(turn._id, {
    state: { kind: "published", interval: submitted.interval, sceneId, publishedAt: now },
  });
  await ctx.db.patch(job._id, {
    status: "published",
    dueAt: undefined,
    leaseUntil: undefined,
    workerId: undefined,
    leaseToken: undefined,
    terminalAt: now,
  });
  const next = { ...advancedBaton(baton, call, now), sceneId };
  await appendEvent(
    ctx,
    next,
    recording,
    sample.fallback ? "scene_fallback" : "scene_published",
    now,
    {
      turnId: turn._id,
      sceneVersion: version,
    },
  );
  await appendEvent(ctx, next, recording, "baton_passed", now, { turnId: turn._id });
  await openNext(ctx, next, recording, turn.sequence + 1, nextRole(baton.holderRole), now);
}

export async function blockJobAtBoundary(ctx: MutationCtx, job: Job, now: number) {
  const baton = await batonForCall(ctx, job.callId);
  if (baton?.version !== job.batonVersion || baton.currentTurnId !== job.turnId) return false;
  const turn = await ctx.db.get(job.turnId);
  if (turn?.chapterId !== job.chapterId) return false;
  const recording = await ctx.db.get(turn.recordingId);
  if (!recording || recording.callId !== job.callId || now < storyBoundary(baton, recording))
    return false;
  await expireChapterTurn(ctx, baton._id, now);
  const unsettled = await ctx.db.get(job._id);
  if (unsettled?.status === "pending" || unsettled?.status === "running") {
    await finishJob(ctx, unsettled, now, false);
  }
  return true;
}

export async function claimSampleJob(ctx: MutationCtx, jobId: Job["_id"], now: number) {
  const job = await ctx.db.get(jobId);
  if (
    !job ||
    job.environment !== sandboxEnvironment() ||
    process.env.NODE_ENV === "production" ||
    (job.status !== "pending" && job.status !== "running")
  )
    return;
  if (await blockJobAtBoundary(ctx, job, now)) return;
  if (now >= job.fallbackAt) {
    await finishJob(ctx, job, now, true);
    return;
  }
  if (job.processingMode === "synthetic") return;
  if (job.dueAt === undefined || job.dueAt > now) return;
  if (job.attempt >= maxAttempts) {
    await ctx.db.patch(job._id, { dueAt: job.fallbackAt });
    return;
  }
  const attempt = job.attempt + 1;
  const leaseUntil = Math.min(now + leaseMs, job.fallbackAt);
  await ctx.db.patch(job._id, {
    status: "running",
    attempt,
    dueAt: leaseUntil,
    leaseUntil,
    heartbeatAt: now,
  });
  await ctx.scheduler.runAt(now, completeRef, { jobId, attempt });
  await ctx.scheduler.runAt(leaseUntil, claimRef, { jobId });
}

export async function completeSampleJob(
  ctx: MutationCtx,
  jobId: Job["_id"],
  attempt: number,
  now: number,
) {
  const job = await ctx.db.get(jobId);
  if (
    !job ||
    job.environment !== sandboxEnvironment() ||
    process.env.NODE_ENV === "production" ||
    job.processingMode === "synthetic" ||
    job.status !== "running" ||
    job.attempt !== attempt
  )
    return;
  if (await blockJobAtBoundary(ctx, job, now)) return;
  if (job.leaseUntil === undefined || now >= job.leaseUntil || now >= job.fallbackAt) return;
  await finishJob(ctx, job, now, false);
}

export async function recoverChapterTurns(ctx: MutationCtx, now: number) {
  const environment = sandboxEnvironment();
  if (!environment) return;
  await recoverRecordingHardEnds(ctx, now);
  const batons = await ctx.db
    .query("chapterBatons")
    .withIndex("by_due", (q) => q.gt("dueAt", 0).lte("dueAt", now))
    .take(recoverLimit);
  for (const baton of batons) await expireChapterTurn(ctx, baton._id, now);
  const jobs = await ctx.db
    .query("chapterTurnJobs")
    .withIndex("by_mode_due", (q) =>
      q
        .eq("environment", environment)
        .eq("processingMode", undefined)
        .gt("dueAt", 0)
        .lte("dueAt", now),
    )
    .take(recoverLimit);
  for (const job of jobs) await claimSampleJob(ctx, job._id, now);
  for (const status of ["pending", "running"] as const) {
    const expired = await ctx.db
      .query("chapterTurnJobs")
      .withIndex("by_mode_status_fallback", (q) =>
        q
          .eq("environment", environment)
          .eq("processingMode", "synthetic")
          .eq("status", status)
          .lte("fallbackAt", now),
      )
      .take(recoverLimit);
    for (const job of expired) await claimSampleJob(ctx, job._id, now);
  }
}
