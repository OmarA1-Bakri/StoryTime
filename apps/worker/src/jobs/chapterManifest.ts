import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  parseVerifiedChapterInput,
  type ChapterRetentionBinding,
  type VerifiedChapterInput,
} from "./chapterRetention";

const STREAMS = [
  ["remote", "microphone"],
  ["remote", "camera"],
  ["child", "microphone"],
  ["child", "camera"],
] as const;

const SETUP_CATEGORIES = ["character", "setting", "problem", "tone", "visualFormat"] as const;

const EVENT_KINDS = [
  "seed_choice",
  "seed_lock",
  "baton_open",
  "turn_started",
  "turn_submitted",
  "turn_cancelled",
  "scene_published",
  "scene_fallback",
  "baton_passed",
  "baton_locked",
  "checkpoint_shown",
  "chapter_continued",
  "chapter_pausing",
  "chapter_ending",
  "chapter_hard_end",
] as const;

const REASONS = [
  "cancelled",
  "passed",
  "expired",
  "interrupted",
  "closed",
  "processing_failed",
] as const;

type Role = ChapterRetentionBinding["role"];
type Scope = Pick<
  ChapterRetentionBinding,
  "environment" | "familyId" | "callId" | "chapterId" | "recordingId"
>;
type Interval = Readonly<{ startMs: number; endMs: number }>;

type LedgerEvent = Readonly<{
  schemaVersion: 1;
  setupId: string;
  callId: string;
  chapterId: string;
  sequence: number;
  kind: (typeof EVENT_KINDS)[number];
  role: Role;
  callVersion: number;
  authorityRevision: number;
  chapterVersion: number;
  batonVersion: number;
  occurredAt: number;
  recordingOffsetMs: number;
  category?: (typeof SETUP_CATEGORIES)[number];
  optionId?: string;
  turnId?: string;
  sceneVersion?: number;
  reason?: (typeof REASONS)[number];
}>;

type PrivateObject = Readonly<{
  objectKey: string;
  objectVersion: string;
  sha256: string;
  sizeBytes: number;
}>;

type ApprovedAsset = Readonly<
  Scope &
    PrivateObject & {
      schemaVersion: 1;
      approval: "verified_private_approved";
      assetId: string;
      sceneVersion: number;
      turnId?: string;
    } & (
      | { kind: "scene"; format: "image/png" | "image/webp" | "image/jpeg" }
      | { kind: "captions"; format: "text/vtt"; speaker: Role | "narrator"; interval: Interval }
    )
>;

type SegmentExpectation = Readonly<{
  binding: ChapterRetentionBinding;
  sha256: string;
  sizeBytes: number;
}>;

/** A current, server-authorized projection of the closed chapter. Never accept from a client. */
export type ClosedChapterManifestSource = Readonly<{
  scope: Scope;
  chapter: {
    status: "STOPPED" | "FINALIZING";
    retention: "retained";
    version: number;
  };
  recording: { phase: "stopped"; version: number; startedAt: number; stoppedAt: number };
  attempt: { id: string; manifestVersion: number };
  ledger: {
    setupId: string;
    authorityRevision: number;
    closedSequence: number;
    events: readonly LedgerEvent[];
  };
  /** Complete inventory, including segments whose immutable object has not been resolved. */
  expectedSegments: readonly (
    SegmentExpectation | Readonly<{ binding: null; segmentId: string }>
  )[];
  verifiedSegments: readonly unknown[];
  assets: readonly ApprovedAsset[];
}>;

const RENDER = Object.freeze({
  templateVersion: 1,
  layout: "story_canvas_with_participants",
  width: 1280,
  height: 720,
  framesPerSecond: 30,
  container: "mp4",
  videoCodec: "h264",
  audioCodec: "aac",
  audioSampleRateHz: 48_000,
  captions: "visible_and_webvtt_sidecar",
} as const);

function sha256(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function canonicalJson(value: object): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

function freeze<T extends object>(value: T): Readonly<T> {
  for (const child of Object.values(value) as unknown[]) {
    if (child !== null && typeof child === "object") freeze(child);
  }
  return Object.freeze(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.~-]{1,256}$/.test(value);
}

function integer(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function isRole(value: unknown): value is Role {
  return value === "remote" || value === "child";
}

function sameScope(value: Scope, scope: Scope) {
  return (
    value.environment === scope.environment &&
    value.familyId === scope.familyId &&
    value.chapterId === scope.chapterId &&
    value.callId === scope.callId &&
    value.recordingId === scope.recordingId
  );
}

function privateObject(value: PrivateObject) {
  return (
    typeof value.objectKey === "string" &&
    /^[A-Za-z0-9_.~/-]{1,1024}$/.test(value.objectKey) &&
    value.objectKey.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
    typeof value.objectVersion === "string" &&
    /^[A-Za-z0-9_.~+/=-]{1,1024}$/.test(value.objectVersion) &&
    value.objectVersion !== "null" &&
    typeof value.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(value.sha256) &&
    integer(value.sizeBytes, 1)
  );
}

function collectSegments(source: ClosedChapterManifestSource, durationMs: number) {
  if (source.expectedSegments.length !== source.verifiedSegments.length) return null;
  const expected = new Map<string, SegmentExpectation>();
  for (const segment of source.expectedSegments) {
    if (!segment.binding || expected.has(segment.binding.segmentId)) return null;
    expected.set(segment.binding.segmentId, segment);
  }

  const segments: VerifiedChapterInput[] = [];
  const objectKeys = new Set<string>();
  const egressIds = new Set<string>();
  const trackStreams = new Map<string, string>();
  for (const receipt of source.verifiedSegments) {
    const segment = parseVerifiedChapterInput(receipt);
    if (!segment) return null;
    const { binding, evidence } = segment;
    const server = expected.get(binding.segmentId);
    const stream = binding.role + "/" + binding.source;
    const trackStream = trackStreams.get(binding.trackSid);
    if (
      !server ||
      !sameScope(binding, source.scope) ||
      !isDeepStrictEqual(binding, server.binding) ||
      evidence.sha256 !== server.sha256 ||
      evidence.sizeBytes !== server.sizeBytes ||
      binding.offsetMs + evidence.durationMs > durationMs ||
      objectKeys.has(binding.objectKey) ||
      egressIds.has(binding.egressId) ||
      (trackStream !== undefined && trackStream !== stream)
    ) {
      return null;
    }
    expected.delete(binding.segmentId);
    objectKeys.add(binding.objectKey);
    egressIds.add(binding.egressId);
    trackStreams.set(binding.trackSid, stream);
    segments.push(segment);
  }
  return { segments, objectKeys };
}

function buildStreams(segments: readonly VerifiedChapterInput[], durationMs: number) {
  const streams = [];
  for (const [role, source] of STREAMS) {
    const ordered = segments
      .filter(({ binding }) => binding.role === role && binding.source === source)
      .sort((a, b) => a.binding.offsetMs - b.binding.offsetMs);
    if (ordered.length === 0) return null;

    const gaps: Interval[] = [];
    let cursor = 0;
    for (const { binding, evidence } of ordered) {
      const startMs = binding.offsetMs;
      if (startMs < cursor) return null;
      if (startMs > cursor) gaps.push({ startMs: cursor, endMs: startMs });
      cursor = startMs + evidence.durationMs;
    }
    if (cursor < durationMs) gaps.push({ startMs: cursor, endMs: durationMs });
    streams.push({ role, source, segments: ordered, gaps });
  }
  return streams;
}

function projectEvent(event: LedgerEvent) {
  const {
    sequence,
    kind,
    role,
    callVersion,
    chapterVersion,
    batonVersion,
    recordingOffsetMs,
    category,
    optionId,
    turnId,
    sceneVersion,
    reason,
  } = event;
  return {
    sequence,
    kind,
    role,
    callVersion,
    chapterVersion,
    batonVersion,
    recordingOffsetMs,
    ...(category !== undefined && { category }),
    ...(optionId !== undefined && { optionId }),
    ...(turnId !== undefined && { turnId }),
    ...(sceneVersion !== undefined && { sceneVersion }),
    ...(reason !== undefined && { reason }),
  };
}

type BatonState = { role: Role } & (
  | { phase: "open" | "checkpoint" | "suspended"; turnId?: string }
  | { phase: "capturing" | "processing"; turnId: string; started: LedgerEvent }
  | { phase: "closed" }
);

function otherRole(role: Role): Role {
  return role === "remote" ? "child" : "remote";
}

function isTimedClose(kind: LedgerEvent["kind"]) {
  return kind === "chapter_pausing" || kind === "chapter_ending" || kind === "chapter_hard_end";
}

function applyBatonEvents(
  state: Exclude<BatonState, { phase: "closed" }>,
  group: readonly LedgerEvent[],
  seenTurns: Set<string>,
): BatonState | null {
  const { role, phase, turnId } = state;
  const [first] = group;
  const cancelled = first.kind === "turn_cancelled" ? first : undefined;
  const [event, next, last, extra] = cancelled ? group.slice(1) : group;
  if (!event || extra) return null;

  // Only the setup writer omits the initially allocated turn ID. Bind it on its first use.
  if (cancelled) {
    if (phase === "checkpoint" || phase === "suspended" || cancelled.role !== role) return null;
    if (
      turnId !== undefined ? cancelled.turnId !== turnId : seenTurns.has(cancelled.turnId ?? "")
    ) {
      return null;
    }
    if (cancelled.turnId === undefined && cancelled.reason !== "closed") return null;
    if (cancelled.turnId) seenTurns.add(cancelled.turnId);
  }

  function open(candidate: LedgerEvent | undefined, holder: Role): BatonState | null {
    if (
      candidate?.kind !== "baton_open" ||
      candidate.role !== holder ||
      !candidate.turnId ||
      seenTurns.has(candidate.turnId)
    )
      return null;
    seenTurns.add(candidate.turnId);
    return { phase: "open", role: holder, turnId: candidate.turnId };
  }

  // Publication and cancellation can both lead to a pass, with the same holder and turn.
  function passes(candidate: LedgerEvent | undefined, turn: string | undefined) {
    return (
      candidate?.kind === "baton_passed" && candidate.role === role && candidate.turnId === turn
    );
  }

  switch (event.kind) {
    case "turn_started":
      if (
        cancelled ||
        next ||
        phase !== "open" ||
        event.role !== role ||
        !event.turnId ||
        (turnId === undefined ? seenTurns.has(event.turnId) : event.turnId !== turnId)
      )
        return null;
      seenTurns.add(event.turnId);
      return { phase: "capturing", role, turnId: event.turnId, started: event };

    case "turn_submitted":
      return !cancelled &&
        !next &&
        phase === "capturing" &&
        event.role === role &&
        event.turnId === turnId &&
        event.recordingOffsetMs > state.started.recordingOffsetMs &&
        event.callVersion === state.started.callVersion
        ? { ...state, phase: "processing" }
        : null;

    case "scene_published":
    case "scene_fallback":
      return !cancelled &&
        phase === "processing" &&
        event.role === role &&
        event.turnId === turnId &&
        event.callVersion === state.started.callVersion &&
        passes(next, turnId)
        ? open(last, otherRole(role))
        : null;

    case "baton_passed":
      return cancelled?.reason === "passed" &&
        phase === "open" &&
        !last &&
        passes(event, cancelled.turnId)
        ? open(next, otherRole(role))
        : null;

    case "baton_open": {
      const reason = cancelled?.reason;
      const canReopen =
        (!cancelled && phase === "suspended") ||
        ((reason === "cancelled" || reason === "expired") && phase === "capturing") ||
        ((reason === "processing_failed" || reason === "interrupted") && phase === "processing");
      return !next && canReopen ? open(event, role) : null;
    }

    case "baton_locked":
      if (next || event.role !== role || event.turnId !== (cancelled ? cancelled.turnId : turnId)) {
        return null;
      }
      if (
        event.reason === "closed" &&
        (cancelled ? cancelled.reason === "closed" : phase === "checkpoint")
      ) {
        return { phase: "closed", role };
      }
      return cancelled &&
        cancelled.reason === event.reason &&
        ((event.reason === "interrupted" && (phase === "capturing" || phase === "processing")) ||
          (event.reason === "expired" && phase === "capturing"))
        ? { phase: "suspended", role, turnId: cancelled.turnId }
        : null;

    case "checkpoint_shown":
      return !next &&
        event.role === "remote" &&
        (cancelled
          ? cancelled.reason === "expired"
          : phase === "suspended" || (phase === "open" && !turnId))
        ? { phase: "checkpoint", role, turnId: cancelled ? cancelled.turnId : turnId }
        : null;

    case "chapter_continued":
      if (cancelled || phase !== "checkpoint" || event.role !== "remote" || last) return null;
      // An absolute extension may already have elapsed before the adult continues.
      return next?.kind === "checkpoint_shown" && next.role === "remote" ? state : open(next, role);

    case "chapter_pausing":
    case "chapter_ending":
    case "chapter_hard_end":
      if (
        event.role !== "remote" ||
        next?.kind !== "baton_locked" ||
        next.reason !== "closed" ||
        next.role !== role ||
        next.turnId !== undefined ||
        (cancelled
          ? event.kind !== "chapter_hard_end" || cancelled.reason !== "closed"
          : phase !== "checkpoint" &&
            !(
              event.kind === "chapter_hard_end" &&
              (phase === "suspended" || (phase === "open" && !turnId))
            )) ||
        (last &&
          (event.kind !== "chapter_ending" ||
            last.kind !== "scene_published" ||
            last.role !== "remote" ||
            last.turnId !== undefined))
      )
        return null;
      return { phase: "closed", role };

    case "seed_choice":
    case "seed_lock":
    case "turn_cancelled":
      return null;
  }
}

function validateBatonHistory(events: readonly LedgerEvent[]) {
  let state: BatonState = { phase: "open", role: "remote" };
  const seenTurns = new Set<string>();
  // One server mutation shares call/chapter/baton versions and time across all of its events.
  for (let start = 7; start < events.length;) {
    if (state.phase === "closed") return false;
    const first = events[start];
    const previous = events[start - 1];
    let end = start + 1;
    while (events[end]?.batonVersion === first.batonVersion) {
      const sibling = events[end];
      if (
        sibling.callVersion !== first.callVersion ||
        sibling.chapterVersion !== first.chapterVersion ||
        sibling.occurredAt !== first.occurredAt
      )
        return false;
      end++;
    }
    const group = events.slice(start, end);
    const step = (first.kind === "turn_cancelled" ? group[1] : first)?.kind;
    if (!step) return false;
    const chapterChange =
      step === "checkpoint_shown" || step === "chapter_continued" || isTimedClose(step);
    const batonAdvance = first.batonVersion - previous.batonVersion;
    // Hard end can skip a checkpoint version that was projected to a client but never committed.
    if (
      first.chapterVersion !== previous.chapterVersion + Number(chapterChange) ||
      (batonAdvance !== 1 &&
        !(step === "chapter_hard_end" && state.phase !== "checkpoint" && batonAdvance === 2))
    )
      return false;
    const next = applyBatonEvents(state, group, seenTurns);
    if (!next) return false;
    state = next;
    start = end;
  }
  // Stopping an already locked baton clears recovery without appending another ledger event.
  return state.phase === "closed" || state.phase === "suspended";
}

function buildLedger(source: ClosedChapterManifestSource, durationMs: number) {
  const { scope, ledger, recording, chapter } = source;
  if (
    !isId(ledger.setupId) ||
    !integer(ledger.authorityRevision, 1) ||
    !integer(ledger.closedSequence, 8) ||
    ledger.events.length !== ledger.closedSequence
  )
    return null;

  const events = [...ledger.events].sort((a, b) => a.sequence - b.sequence);
  const scenes = [];
  const seedOptions = new Set<string>();

  for (const [index, event] of events.entries()) {
    const previous = events[index - 1];
    const offsetMs = event.recordingOffsetMs;
    const category = SETUP_CATEGORIES[index];
    const isScene = event.kind === "scene_published" || event.kind === "scene_fallback";
    const hasReason = event.kind === "turn_cancelled" || event.kind === "baton_locked";
    if (
      event.sequence !== index + 1 ||
      event.schemaVersion !== 1 ||
      event.callId !== scope.callId ||
      event.chapterId !== scope.chapterId ||
      event.setupId !== ledger.setupId ||
      event.authorityRevision !== ledger.authorityRevision ||
      !isRole(event.role) ||
      !EVENT_KINDS.includes(event.kind) ||
      !integer(event.callVersion, 1) ||
      !integer(event.chapterVersion, 1) ||
      event.chapterVersion > chapter.version ||
      !integer(event.batonVersion) ||
      !integer(event.occurredAt) ||
      !integer(offsetMs) ||
      offsetMs > durationMs ||
      offsetMs !== event.occurredAt - recording.startedAt ||
      (previous &&
        (offsetMs < previous.recordingOffsetMs ||
          event.callVersion < previous.callVersion ||
          event.chapterVersion < previous.chapterVersion ||
          event.batonVersion < previous.batonVersion)) ||
      (hasReason
        ? event.reason === undefined || !REASONS.includes(event.reason)
        : event.reason !== undefined) ||
      (event.turnId !== undefined && !isId(event.turnId)) ||
      (event.turnId !== undefined &&
        (index <= 6 || event.kind.startsWith("chapter_") || event.kind === "checkpoint_shown")) ||
      (category !== undefined &&
        (event.kind !== "seed_choice" ||
          event.category !== category ||
          !isId(event.optionId) ||
          seedOptions.has(event.optionId) ||
          event.role !== (index % 2 === 0 ? "child" : "remote") ||
          event.batonVersion !== 0 ||
          (previous && event.chapterVersion !== previous.chapterVersion))) ||
      (category === undefined &&
        (event.category !== undefined ||
          event.optionId !== undefined ||
          event.kind === "seed_choice")) ||
      (index === 5
        ? event.kind !== "seed_lock" ||
          event.role !== "remote" ||
          event.batonVersion !== 0 ||
          event.chapterVersion !== previous.chapterVersion + 1
        : event.kind === "seed_lock") ||
      (index === 6 &&
        (event.kind !== "baton_open" ||
          event.role !== "remote" ||
          event.batonVersion !== 1 ||
          event.occurredAt !== previous.occurredAt ||
          event.callVersion !== previous.callVersion ||
          event.chapterVersion !== previous.chapterVersion + 1)) ||
      (isScene ? event.sceneVersion !== scenes.length + 1 : event.sceneVersion !== undefined)
    )
      return null;

    if (event.optionId !== undefined) seedOptions.add(event.optionId);
    if (isScene) scenes.push(event);
  }
  if (!validateBatonHistory(events)) return null;
  return { events: events.map(projectEvent), scenes };
}

function objectRef<Format extends ApprovedAsset["format"]>(
  asset: PrivateObject & { assetId: string; format: Format },
) {
  return {
    assetId: asset.assetId,
    format: asset.format,
    objectKey: asset.objectKey,
    objectVersion: asset.objectVersion,
    sha256: asset.sha256,
    sizeBytes: asset.sizeBytes,
  };
}

function buildAssets(
  source: ClosedChapterManifestSource,
  scenes: readonly LedgerEvent[],
  durationMs: number,
  objectKeys: Set<string>,
) {
  if (source.assets.length !== 2 * scenes.length) return null;
  const images = new Map<number, Extract<ApprovedAsset, { kind: "scene" }>>();
  const captions = new Map<number, Extract<ApprovedAsset, { kind: "captions" }>>();
  const ids = new Set<string>();
  for (const asset of source.assets) {
    const scene = integer(asset.sceneVersion, 1) && scenes[asset.sceneVersion - 1];
    if (
      !scene ||
      !sameScope(asset, source.scope) ||
      asset.schemaVersion !== 1 ||
      asset.approval !== "verified_private_approved" ||
      !privateObject(asset) ||
      asset.turnId !== scene.turnId ||
      !isId(asset.assetId) ||
      ids.has(asset.assetId) ||
      objectKeys.has(asset.objectKey)
    )
      return null;
    switch (asset.kind) {
      case "scene":
        if (
          images.has(asset.sceneVersion) ||
          !["image/png", "image/webp", "image/jpeg"].includes(asset.format)
        )
          return null;
        images.set(asset.sceneVersion, asset);
        break;
      case "captions":
        if (
          captions.has(asset.sceneVersion) ||
          asset.format !== "text/vtt" ||
          (!isRole(asset.speaker) && asset.speaker !== "narrator")
        )
          return null;
        if (asset.speaker !== "narrator" && asset.speaker !== scene.role) return null;
        captions.set(asset.sceneVersion, asset);
        break;
      default:
        return null;
    }
    ids.add(asset.assetId);
    objectKeys.add(asset.objectKey);
  }

  const placements = [];
  for (const [index, scene] of scenes.entries()) {
    const sceneVersion = index + 1;
    const image = images.get(sceneVersion);
    const caption = captions.get(sceneVersion);
    const startMs = scene.recordingOffsetMs;
    const endMs = scenes[index + 1]?.recordingOffsetMs ?? durationMs;
    if (!image || !caption || startMs >= endMs) return null;
    const interval = caption.interval;
    if (
      !interval ||
      !integer(interval.startMs, startMs) ||
      !integer(interval.endMs, interval.startMs + 1) ||
      interval.endMs > endMs
    )
      return null;
    placements.push({
      sceneVersion,
      interval: { startMs, endMs },
      image: objectRef(image),
      captions: {
        ...objectRef(caption),
        speaker: caption.speaker,
        interval: { startMs: interval.startMs, endMs: interval.endMs },
      },
    });
  }
  return placements;
}

function manifestPayload(source: ClosedChapterManifestSource) {
  const { scope, chapter, recording, attempt } = source;
  const { environment, familyId, callId, chapterId, recordingId } = scope;
  if (
    (environment !== "dev" && environment !== "test") ||
    ![familyId, callId, chapterId, recordingId, attempt.id].every(isId) ||
    (chapter.status !== "STOPPED" && chapter.status !== "FINALIZING") ||
    chapter.retention !== "retained" ||
    recording.phase !== "stopped" ||
    !integer(chapter.version, 1) ||
    !integer(recording.version, 1) ||
    !integer(attempt.manifestVersion, 1) ||
    !integer(recording.startedAt) ||
    !integer(recording.stoppedAt, recording.startedAt + 1)
  )
    return { status: "rejected", code: "chapter_unavailable" } as const;

  const durationMs = recording.stoppedAt - recording.startedAt;
  const retained = collectSegments(source, durationMs);
  const streams = retained && buildStreams(retained.segments, durationMs);
  if (!retained || !streams) return { status: "rejected", code: "segment_conflict" } as const;

  const ledger = buildLedger(source, durationMs);
  if (!ledger) return { status: "rejected", code: "ledger_conflict" } as const;
  const scenes = buildAssets(source, ledger.scenes, durationMs, retained.objectKeys);
  if (!scenes) return { status: "rejected", code: "asset_conflict" } as const;

  const binding = { environment, familyId, callId, chapterId, recordingId };
  const outputNamespace = sha256(
    canonicalJson({ ...binding, attemptId: attempt.id, manifestVersion: attempt.manifestVersion }),
  );
  const outputPrefix = "replays/" + environment + "/" + outputNamespace;
  const output = {
    videoKey: outputPrefix + "/replay.mp4",
    captionsKey: outputPrefix + "/captions.vtt",
    thumbnailKey: outputPrefix + "/thumbnail.jpg",
  };
  if (Object.values(output).some((key) => retained.objectKeys.has(key))) {
    return { status: "rejected", code: "asset_conflict" } as const;
  }

  return {
    status: "built",
    payload: {
      schemaVersion: 1,
      binding,
      chapterVersion: chapter.version,
      attemptId: attempt.id,
      manifestVersion: attempt.manifestVersion,
      recording: {
        version: recording.version,
        startedAt: recording.startedAt,
        stoppedAt: recording.stoppedAt,
        durationMs,
      },
      ledger: {
        setupId: source.ledger.setupId,
        authorityRevision: source.ledger.authorityRevision,
        closedSequence: source.ledger.closedSequence,
        events: ledger.events,
      },
      streams,
      scenes,
      render: RENDER,
      output,
    },
  } as const;
}

export function buildChapterManifest(source: ClosedChapterManifestSource) {
  const result = manifestPayload(source);
  if (result.status === "rejected") return result;
  return {
    status: "built",
    manifest: freeze({ ...result.payload, sha256: sha256(canonicalJson(result.payload)) }),
  } as const;
}

/** Rebuild against current authority. A matching digest alone proves neither approval nor retention. */
export function validateChapterManifest(
  candidate: unknown,
  source: ClosedChapterManifestSource,
): boolean {
  const result = buildChapterManifest(source);
  return result.status === "built" && isDeepStrictEqual(candidate, result.manifest);
}
