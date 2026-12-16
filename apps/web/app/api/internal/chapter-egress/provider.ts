import { createHash, randomBytes } from "node:crypto";
import {
  DirectFileOutput,
  EgressClient,
  EgressStatus,
  RoomServiceClient,
  S3Upload,
  TrackSource,
  TrackType,
} from "livekit-server-sdk";
import type { VerifiedChapterRoomBinding } from "../../livekit/chapter/provider";

/**
 * Isolated, server-only Track Egress adapter for one authorized chapter segment.
 *
 * Convex owns recording authority, the persisted segment manifest and the provider egress ID; this
 * adapter owns only provider mechanics: verify the exact room/participant/published track, derive a
 * private opaque object key, start exactly one per-track egress, observe its provider state, stop it
 * once and reconcile an ambiguous start. It never signs a token, changes a participant grant,
 * starts RoomComposite/Participant/TrackComposite/Web egress, opens a public URL, captures the
 * lobby or claims that media is verified. Only the composition worker may verify downloaded media.
 *
 * The internal chapter-media route uses the sandbox lifecycle methods. Production cannot activate
 * the adapter. Stopped output lookup only supplies provider identity and file metadata.
 */

export const chapterEgressProviderDeadlineMs = 5_000;
export const chapterEgressMaxSegmentIndex = 999;
export const chapterEgressMaxListedEgress = 64;
export const chapterEgressMaxFileResults = 1;

const keyRoot = "chapter-egress/v1";
const environmentValues = ["development", "test"] as const;
const opaqueIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;
const chapterRoomNamePattern = /^st-chapter-(?:development|test)-[0-9a-f]{40}$/;
const remoteParticipantPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,120}$/;
const trackSidPattern = /^TR_[A-Za-z0-9_-]{1,120}$/;
const egressIdPattern = /^EG_[A-Za-z0-9_-]{1,120}$/;
const maxCredentialLength = 512;
const maxBucketLength = 63;
const maxPathLength = 1024;

export type ChapterEgressEnvironment = (typeof environmentValues)[number];

export type LiveKitChapterEgressStorageConfig = {
  endpoint: string;
  accessKey: string;
  secret: string;
  bucket: string;
};

export type LiveKitChapterEgressConfig = {
  serverUrl: string;
  apiKey: string;
  apiSecret: string;
  environment: ChapterEgressEnvironment;
  storage: LiveKitChapterEgressStorageConfig;
};

export type ChapterEgressRole = "remote" | "child";
export type ChapterEgressSource = "microphone" | "camera";

/**
 * Explicit, authorized projection of one published track segment.
 *
 * Every value is derived or committed elsewhere: the verified chapter room binding (including the
 * persisted provider room SID and committed handoff authority revision), the provider participant
 * SID, the server-assigned role/source, the exact published track SID and the append-only segment
 * index. A caller can never substitute a room, identity, token or output destination.
 */
export type ChapterEgressSegmentBinding = {
  chapter: VerifiedChapterRoomBinding;
  participantSid: string;
  role: ChapterEgressRole;
  source: ChapterEgressSource;
  trackSid: string;
  segmentIndex: number;
};

/** Provider lifecycle, never conflated with media verification. */
export type ChapterEgressPhase = "requested" | "active" | "stopping" | "stopped" | "failed";

/**
 * A provider observation. `media` is always `unverified`: this adapter never downloads, probes or
 * checksums the object. Only the media worker may transition a segment to verified media.
 */
export type ChapterEgressObservation = {
  chapterRoomName: string;
  roomSid: string;
  egressId: string;
  role: ChapterEgressRole;
  source: ChapterEgressSource;
  participantSid: string;
  trackSid: string;
  segmentIndex: number;
  objectKeyPrefix: string;
  /** Requested output path; it may still contain the provider's `{time}` template token. */
  outputPath: string;
  /** Final private object key, only when the provider has reported a file result. */
  objectKey: string | null;
  phase: ChapterEgressPhase;
  media: "unverified";
  file: { sizeBytes: number | null; durationMs: number | null } | null;
};

/**
 * Absence is provider-listing evidence only. It is never evidence that recording stopped, that an
 * object exists, or that media was verified.
 */
export type ChapterEgressReconciliation =
  | {
      state: "absent";
      evidence: "provider-listing";
      chapterRoomName: string;
      role: ChapterEgressRole;
      source: ChapterEgressSource;
      trackSid: string;
      segmentIndex: number;
    }
  | { state: "present"; observation: ChapterEgressObservation };

export type ChapterTrackEgress = {
  startSegment(binding: ChapterEgressSegmentBinding): Promise<ChapterEgressObservation>;
  observeSegment(
    binding: ChapterEgressSegmentBinding,
    egressId: string,
  ): Promise<ChapterEgressObservation>;
  stopSegment(
    binding: ChapterEgressSegmentBinding,
    egressId: string,
  ): Promise<ChapterEgressObservation>;
  reconcileSegment(binding: ChapterEgressSegmentBinding): Promise<ChapterEgressReconciliation>;
  observeExactStoppedOutput(
    binding: ChapterEgressSegmentBinding,
    expected: { egressId: string; outputPath: string; objectKey: string },
  ): Promise<ChapterStoppedTrackOutput>;
};

export type ChapterStoppedTrackOutput = {
  roomSid: string;
  egressId: string;
  participantSid: string;
  trackSid: string;
  outputPath: string;
  objectKey: string;
  sizeBytes: number;
  durationMs: number;
};

export type ChapterEgressFailureCode = "invalid" | "conflict" | "unavailable";

export class ChapterEgressProviderError extends Error {
  constructor(public readonly code: ChapterEgressFailureCode) {
    super("chapter_egress_provider_failure");
    this.name = "ChapterEgressProviderError";
  }
}

function invalid(): never {
  throw new ChapterEgressProviderError("invalid");
}

function conflict(): never {
  throw new ChapterEgressProviderError("conflict");
}

function unavailable(): never {
  throw new ChapterEgressProviderError("unavailable");
}

function isEnvironment(value: unknown): value is ChapterEgressEnvironment {
  return value === "development" || value === "test";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readUrl(value: string | undefined): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "wss:" && url.protocol !== "ws:") return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/" && url.pathname !== "") return null;
    if (!url.hostname) return null;
    if (url.protocol === "ws:") {
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") return null;
    }
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

function readCredential(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxCredentialLength) return null;
  for (const character of trimmed) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

function readStorageEndpoint(value: string | undefined): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/" && url.pathname !== "") return null;
    if (!url.hostname) return null;
    if (url.protocol === "http:") {
      // Plaintext credentials are only acceptable against a loopback MinIO endpoint.
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") return null;
    }
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

function readBucket(value: string | undefined): string | null {
  if (typeof value !== "string" || value.length < 3 || value.length > maxBucketLength) return null;
  if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(value)) return null;
  if (value.includes("..") || value.includes(".-") || value.includes("-.")) return null;
  return value;
}

/** Reads only development/test LiveKit and private local MinIO configuration. Never logs values. */
export function readLiveKitChapterEgressConfig(
  env: Record<string, string | undefined> = process.env,
): LiveKitChapterEgressConfig | null {
  const environment = env.APP_ENV;
  if (!isEnvironment(environment)) return null;
  const serverUrl = readUrl(env.LIVEKIT_URL);
  const apiKey = readCredential(env.LIVEKIT_API_KEY);
  const apiSecret = readCredential(env.LIVEKIT_API_SECRET);
  const endpoint = readStorageEndpoint(env.LOCAL_S3_ENDPOINT);
  const accessKey = readCredential(env.LOCAL_S3_ACCESS_KEY);
  const secret = readCredential(env.LOCAL_S3_SECRET_KEY);
  const bucket = readBucket(env.LOCAL_S3_BUCKET);
  if (!serverUrl || !apiKey || !apiSecret || !endpoint || !accessKey || !secret || !bucket) {
    return null;
  }
  return {
    serverUrl,
    apiKey,
    apiSecret,
    environment,
    storage: { endpoint, accessKey, secret, bucket },
  };
}

function assertConfig(config: LiveKitChapterEgressConfig): LiveKitChapterEgressConfig {
  if (!config || typeof config !== "object" || !isEnvironment(config.environment)) invalid();
  const serverUrl = readUrl(config.serverUrl);
  const apiKey = readCredential(config.apiKey);
  const apiSecret = readCredential(config.apiSecret);
  if (!serverUrl || !apiKey || !apiSecret) invalid();
  if (!config.storage || typeof config.storage !== "object") invalid();
  const endpoint = readStorageEndpoint(config.storage.endpoint);
  const accessKey = readCredential(config.storage.accessKey);
  const secret = readCredential(config.storage.secret);
  const bucket = readBucket(config.storage.bucket);
  if (!endpoint || !accessKey || !secret || !bucket) invalid();
  return {
    serverUrl,
    apiKey,
    apiSecret,
    environment: config.environment,
    storage: { endpoint, accessKey, secret, bucket },
  };
}

function serviceHost(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return url.origin;
}

function assertChapterBinding(
  binding: VerifiedChapterRoomBinding,
  environment: ChapterEgressEnvironment,
) {
  if (!binding || typeof binding !== "object") invalid();
  if (!isEnvironment(binding.environment) || binding.environment !== environment) invalid();
  if (
    typeof binding.callId !== "string" ||
    !opaqueIdPattern.test(binding.callId) ||
    typeof binding.chapterId !== "string" ||
    !opaqueIdPattern.test(binding.chapterId)
  ) {
    invalid();
  }
  if (!Number.isSafeInteger(binding.authorityRevision) || binding.authorityRevision < 1) {
    invalid();
  }
  if (
    typeof binding.chapterRoomName !== "string" ||
    !chapterRoomNamePattern.test(binding.chapterRoomName)
  ) {
    invalid();
  }
  if (typeof binding.roomSid !== "string" || !roomSidPattern.test(binding.roomSid)) invalid();
  if (
    typeof binding.remoteParticipantId !== "string" ||
    !remoteParticipantPattern.test(binding.remoteParticipantId) ||
    typeof binding.childParticipantId !== "string" ||
    !childParticipantPattern.test(binding.childParticipantId) ||
    typeof binding.supervisorParticipantId !== "string" ||
    !supervisorParticipantPattern.test(binding.supervisorParticipantId)
  ) {
    invalid();
  }
  if (
    binding.remoteParticipantId === binding.childParticipantId ||
    binding.remoteParticipantId === binding.supervisorParticipantId ||
    binding.childParticipantId === binding.supervisorParticipantId
  ) {
    invalid();
  }
}

function assertSegmentBinding(
  binding: ChapterEgressSegmentBinding,
  environment: ChapterEgressEnvironment,
) {
  if (!binding || typeof binding !== "object") invalid();
  assertChapterBinding(binding.chapter, environment);
  if (binding.role !== "remote" && binding.role !== "child") invalid();
  if (binding.source !== "microphone" && binding.source !== "camera") invalid();
  if (
    typeof binding.participantSid !== "string" ||
    !participantSidPattern.test(binding.participantSid)
  ) {
    invalid();
  }
  if (typeof binding.trackSid !== "string" || !trackSidPattern.test(binding.trackSid)) invalid();
  if (
    !Number.isSafeInteger(binding.segmentIndex) ||
    binding.segmentIndex < 0 ||
    binding.segmentIndex > chapterEgressMaxSegmentIndex
  ) {
    invalid();
  }
}

function assertEgressId(egressId: unknown): string {
  if (typeof egressId !== "string" || !egressIdPattern.test(egressId)) invalid();
  return egressId;
}

function participantIdentity(binding: ChapterEgressSegmentBinding): string {
  return binding.role === "remote"
    ? binding.chapter.remoteParticipantId
    : binding.chapter.childParticipantId;
}

function expectedTrackType(source: ChapterEgressSource): number {
  return source === "camera" ? TrackType.VIDEO : TrackType.AUDIO;
}

function expectedTrackSource(source: ChapterEgressSource): number {
  return source === "camera" ? TrackSource.CAMERA : TrackSource.MICROPHONE;
}

function withDeadline<T>(work: () => Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ChapterEgressProviderError("unavailable")), deadlineMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  const attempt = Promise.resolve()
    .then(work)
    .catch((error: unknown) => {
      // Normalize every provider/SDK rejection at this boundary: no raw stack, provider text,
      // object key, credential or endpoint may escape to a caller, log or client.
      if (error instanceof ChapterEgressProviderError) throw error;
      throw new ChapterEgressProviderError("unavailable");
    });
  return Promise.race([attempt, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Structural provider surface so synthetic doubles exercise the real adapter. */
export type ChapterEgressRooms = {
  listRooms(names: string[]): Promise<unknown>;
  listParticipants(roomName: string): Promise<unknown>;
};

export type ChapterEgressFileOutput = {
  filepath: string;
  disableManifest: boolean;
  output: unknown;
};

export type ChapterEgressApi = {
  list(roomName: string): Promise<unknown>;
  start(roomName: string, output: ChapterEgressFileOutput, trackSid: string): Promise<unknown>;
  stop(egressId: string): Promise<unknown>;
};

type ParsedTrack = { sid: string; type: number; source: number };
type ParsedParticipant = { sid: string; identity: string; tracks: ParsedTrack[] };

type ParsedEgress = {
  egressId: string;
  roomId: unknown;
  backupStorageUsed: unknown;
  roomName: string;
  status: number;
  trackSid: string;
  filepath: string;
  filenames: string[];
  sizeBytes: number | null;
  durationMs: number | null;
};

function parseParticipant(value: unknown): ParsedParticipant {
  if (!isRecord(value)) unavailable();
  const sid = value.sid;
  const identity = value.identity;
  if (typeof sid !== "string" || !participantSidPattern.test(sid)) unavailable();
  if (typeof identity !== "string" || !opaqueIdPattern.test(identity)) unavailable();
  if (!Array.isArray(value.tracks) || value.tracks.length > 8) unavailable();
  const tracks: ParsedTrack[] = [];
  for (const rawTrack of value.tracks) {
    if (!isRecord(rawTrack)) unavailable();
    const trackSid = rawTrack.sid;
    const type = rawTrack.type;
    const source = rawTrack.source;
    if (typeof trackSid !== "string" || !trackSidPattern.test(trackSid)) unavailable();
    if (type !== TrackType.AUDIO && type !== TrackType.VIDEO) unavailable();
    if (
      source !== TrackSource.CAMERA &&
      source !== TrackSource.MICROPHONE &&
      source !== TrackSource.SCREEN_SHARE &&
      source !== TrackSource.SCREEN_SHARE_AUDIO &&
      source !== TrackSource.UNKNOWN
    ) {
      unavailable();
    }
    tracks.push({ sid: trackSid, type, source });
  }
  return { sid, identity, tracks };
}

function parseParticipants(value: unknown): ParsedParticipant[] {
  if (!Array.isArray(value) || value.length > 2) unavailable();
  const participants = value.map(parseParticipant);
  const sids = new Set(participants.map((participant) => participant.sid));
  const identities = new Set(participants.map((participant) => participant.identity));
  if (sids.size !== participants.length || identities.size !== participants.length) conflict();
  const trackSids = new Set<string>();
  for (const participant of participants) {
    for (const track of participant.tracks) {
      if (trackSids.has(track.sid)) conflict();
      trackSids.add(track.sid);
    }
  }
  return participants;
}

function parseRoom(value: unknown, chapterRoomName: string, roomSid: string): boolean {
  if (!Array.isArray(value) || value.length > 8) unavailable();
  const rooms = value.filter((room) => isRecord(room) && room.name === chapterRoomName);
  if (rooms.length === 0) conflict();
  if (rooms.length > 1) conflict();
  const room = rooms[0];
  if (!isRecord(room)) unavailable();
  if (typeof room.sid !== "string" || !roomSidPattern.test(room.sid)) unavailable();
  if (room.sid !== roomSid) conflict();
  if (room.activeRecording !== undefined && typeof room.activeRecording !== "boolean") {
    unavailable();
  }
  // `activeRecording` can be true for an egress this adapter started. It is only evidence of a
  // foreign/auto recording when no canonical chapter track egress is listed at all.
  return room.activeRecording === true;
}

function readNonNegativeInt64(value: unknown): number | null {
  if (value === undefined) return null;
  if (typeof value !== "bigint" || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    unavailable();
  }
  return Number(value);
}

function readPrivateObjectKey(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxPathLength)
    unavailable();
  if (value.includes("\u0000") || value.includes("\n") || value.includes("\r")) unavailable();
  // Never accept or surface a provider/object URL; only a bucket-relative private key is valid.
  // A URL in provider evidence is untrustworthy input, not a deliverable object key.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) unavailable();
  return value;
}

/**
 * Only this adapter's exact environment/role/source/digest namespace is accepted. A track egress
 * anywhere else in the room is foreign or composite evidence and must not be treated as ours.
 */
function readChapterEgressKey(value: unknown, environment: ChapterEgressEnvironment): string {
  const key = readPrivateObjectKey(value);
  const namespace = `${keyRoot}/${environment}/`;
  if (!key.startsWith(namespace)) conflict();
  const suffix = key.slice(namespace.length);
  if (!/^(?:remote|child)-(?:microphone|camera)\/[0-9a-f]{64}-[^/]+$/.test(suffix)) conflict();
  return key;
}

function parseEgressInfo(
  value: unknown,
  expectedRoomName: string,
  environment: ChapterEgressEnvironment,
): ParsedEgress {
  if (!isRecord(value)) unavailable();
  const egressId = value.egressId;
  const roomName = value.roomName;
  const status = value.status;
  if (typeof egressId !== "string" || !egressIdPattern.test(egressId)) unavailable();
  if (typeof roomName !== "string" || roomName !== expectedRoomName) unavailable();
  if (typeof status !== "number" || !Number.isSafeInteger(status)) unavailable();
  if (!isRecord(value.request)) unavailable();
  if (value.request.case !== "track" || !isRecord(value.request.value)) conflict();
  if (value.request.value.roomName !== expectedRoomName) unavailable();
  const trackId = value.request.value.trackId;
  if (typeof trackId !== "string" || !trackSidPattern.test(trackId)) unavailable();
  if (!isRecord(value.request.value.output)) conflict();
  if (value.request.value.output.case !== "file" || !isRecord(value.request.value.output.value)) {
    conflict();
  }
  const filepath = readChapterEgressKey(value.request.value.output.value.filepath, environment);

  const rawResults = value.fileResults;
  if (rawResults !== undefined && !Array.isArray(rawResults)) unavailable();
  const results = rawResults === undefined ? [] : rawResults;
  if (results.length > chapterEgressMaxFileResults) conflict();
  const filenames: string[] = [];
  let sizeBytes: number | null = null;
  let durationMs: number | null = null;
  for (const result of results) {
    if (!isRecord(result)) unavailable();
    if (result.filename !== undefined) {
      const filename = readChapterEgressKey(result.filename, environment);
      filenames.push(filename);
    }
    sizeBytes = readNonNegativeInt64(result.size);
    const durationNanoseconds = readNonNegativeInt64(result.duration);
    durationMs = durationNanoseconds === null ? null : Math.floor(durationNanoseconds / 1_000_000);
  }
  return {
    egressId,
    roomId: value.roomId,
    backupStorageUsed: value.backupStorageUsed,
    roomName,
    status,
    trackSid: trackId,
    filepath,
    filenames,
    sizeBytes,
    durationMs,
  };
}

function parseEgressList(
  value: unknown,
  roomName: string,
  environment: ChapterEgressEnvironment,
): ParsedEgress[] {
  if (!Array.isArray(value) || value.length > chapterEgressMaxListedEgress) unavailable();
  const parsed = value.map((item) => parseEgressInfo(item, roomName, environment));
  const ids = new Set(parsed.map((item) => item.egressId));
  if (ids.size !== parsed.length) conflict();
  return parsed;
}

function phaseFor(status: number): ChapterEgressPhase {
  switch (status) {
    case EgressStatus.EGRESS_STARTING:
      return "requested";
    case EgressStatus.EGRESS_ACTIVE:
      return "active";
    case EgressStatus.EGRESS_ENDING:
      return "stopping";
    case EgressStatus.EGRESS_COMPLETE:
      return "stopped";
    case EgressStatus.EGRESS_FAILED:
    case EgressStatus.EGRESS_ABORTED:
    case EgressStatus.EGRESS_LIMIT_REACHED:
      return "failed";
    default:
      unavailable();
  }
}

function objectKeyPrefixFor(
  binding: ChapterEgressSegmentBinding,
  environment: ChapterEgressEnvironment,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "storytime-chapter-track-egress-v1",
        environment,
        binding.chapter.callId,
        binding.chapter.chapterId,
        binding.chapter.authorityRevision,
        binding.chapter.chapterRoomName,
        binding.chapter.roomSid,
        binding.role,
        binding.source,
        binding.participantSid,
        binding.trackSid,
        binding.segmentIndex,
      ]),
    )
    .digest("hex");
  return `${keyRoot}/${environment}/${binding.role}-${binding.source}/${digest}`;
}

function buildOutput(config: LiveKitChapterEgressConfig, outputPath: string): DirectFileOutput {
  return new DirectFileOutput({
    filepath: outputPath,
    disableManifest: false,
    output: {
      case: "s3",
      value: new S3Upload({
        accessKey: config.storage.accessKey,
        secret: config.storage.secret,
        bucket: config.storage.bucket,
        endpoint: config.storage.endpoint,
        forcePathStyle: true,
      }),
    },
  });
}

function observationFor(
  egress: ParsedEgress,
  binding: ChapterEgressSegmentBinding,
  objectKeyPrefix: string,
): ChapterEgressObservation {
  if (egress.trackSid !== binding.trackSid) conflict();
  if (!egress.filepath.startsWith(`${objectKeyPrefix}-`)) conflict();
  for (const filename of egress.filenames) {
    if (!filename.startsWith(`${objectKeyPrefix}-`)) conflict();
  }
  return {
    chapterRoomName: binding.chapter.chapterRoomName,
    roomSid: binding.chapter.roomSid,
    egressId: egress.egressId,
    role: binding.role,
    source: binding.source,
    participantSid: binding.participantSid,
    trackSid: binding.trackSid,
    segmentIndex: binding.segmentIndex,
    objectKeyPrefix,
    outputPath: egress.filepath,
    objectKey: egress.filenames[0] ?? null,
    phase: phaseFor(egress.status),
    media: "unverified",
    file:
      egress.filenames.length === 0
        ? null
        : { sizeBytes: egress.sizeBytes, durationMs: egress.durationMs },
  };
}

export function createLiveKitChapterEgressProvider(
  config: LiveKitChapterEgressConfig,
  dependencies: {
    rooms?: ChapterEgressRooms;
    egress?: ChapterEgressApi;
    /** Test-only bound; never above the production deadline. */
    deadlineMs?: number;
  } = {},
): ChapterTrackEgress {
  const settings = assertConfig(config);
  const deadlineMs = dependencies.deadlineMs ?? chapterEgressProviderDeadlineMs;
  if (
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > chapterEgressProviderDeadlineMs
  ) {
    invalid();
  }

  const environment = settings.environment;
  const rooms: ChapterEgressRooms =
    dependencies.rooms ??
    new RoomServiceClient(serviceHost(settings.serverUrl), settings.apiKey, settings.apiSecret, {
      requestTimeout: chapterEgressProviderDeadlineMs / 1000,
      failover: false,
    });
  const egress: ChapterEgressApi =
    dependencies.egress ??
    (() => {
      const client = new EgressClient(
        serviceHost(settings.serverUrl),
        settings.apiKey,
        settings.apiSecret,
        { requestTimeout: chapterEgressProviderDeadlineMs / 1000, failover: false },
      );
      return {
        list: (roomName: string) => client.listEgress({ roomName }),
        start: (roomName: string, output: ChapterEgressFileOutput, trackSid: string) =>
          client.startTrackEgress(roomName, output as unknown as DirectFileOutput, trackSid),
        stop: (egressId: string) => client.stopEgress(egressId),
      };
    })();

  async function assertPublishedTrack(binding: ChapterEgressSegmentBinding): Promise<boolean> {
    const listedRooms = await withDeadline(
      () => rooms.listRooms([binding.chapter.chapterRoomName]),
      deadlineMs,
    );
    const activeRecording = parseRoom(
      listedRooms,
      binding.chapter.chapterRoomName,
      binding.chapter.roomSid,
    );

    const listedParticipants = await withDeadline(
      () => rooms.listParticipants(binding.chapter.chapterRoomName),
      deadlineMs,
    );
    const participants = parseParticipants(listedParticipants);
    const allowedIdentities = new Set([
      binding.chapter.remoteParticipantId,
      binding.chapter.childParticipantId,
    ]);
    for (const participant of participants) {
      if (!allowedIdentities.has(participant.identity)) conflict();
    }
    const expectedIdentity = participantIdentity(binding);
    const owner = participants.filter((participant) => participant.identity === expectedIdentity);
    if (owner.length !== 1) conflict();
    if (owner[0].sid !== binding.participantSid) conflict();
    const tracks = owner[0].tracks.filter((track) => track.sid === binding.trackSid);
    if (tracks.length !== 1) conflict();
    if (
      tracks[0].type !== expectedTrackType(binding.source) ||
      tracks[0].source !== expectedTrackSource(binding.source)
    ) {
      conflict();
    }
    return activeRecording;
  }

  async function readSegmentEgress(
    binding: ChapterEgressSegmentBinding,
    objectKeyPrefix: string,
  ): Promise<{ egresses: ParsedEgress[]; matches: ParsedEgress[] }> {
    const listed = await withDeadline(
      () => egress.list(binding.chapter.chapterRoomName),
      deadlineMs,
    );
    const egresses = parseEgressList(listed, binding.chapter.chapterRoomName, environment);
    const segmentPrefix = `${objectKeyPrefix}-`;
    const matches: ParsedEgress[] = [];
    for (const item of egresses) {
      const pathMatchesPrefix = item.filepath.startsWith(segmentPrefix);
      for (const filename of item.filenames) {
        if (!filename.startsWith(segmentPrefix) && item.trackSid === binding.trackSid) conflict();
      }
      if (pathMatchesPrefix && item.trackSid !== binding.trackSid) conflict();
      if (pathMatchesPrefix && item.trackSid === binding.trackSid) matches.push(item);
    }
    if (matches.length > 1) conflict();
    return { egresses, matches };
  }

  async function reconcileAfterAmbiguousStart(
    binding: ChapterEgressSegmentBinding,
    objectKeyPrefix: string,
  ): Promise<ChapterEgressObservation> {
    const { matches } = await readSegmentEgress(binding, objectKeyPrefix);
    if (matches.length === 0) unavailable();
    return observationFor(matches[0], binding, objectKeyPrefix);
  }

  async function reconcileAfterAmbiguousStop(
    binding: ChapterEgressSegmentBinding,
    objectKeyPrefix: string,
    egressId: string,
  ): Promise<ChapterEgressObservation> {
    const { matches } = await readSegmentEgress(binding, objectKeyPrefix);
    const target = matches.find((candidate) => candidate.egressId === egressId);
    if (!target) unavailable();
    return observationFor(target, binding, objectKeyPrefix);
  }

  return {
    async startSegment(binding) {
      assertSegmentBinding(binding, environment);
      const activeRecording = await assertPublishedTrack(binding);

      const objectKeyPrefix = objectKeyPrefixFor(binding, environment);
      const { egresses, matches } = await readSegmentEgress(binding, objectKeyPrefix);
      if (matches.length > 0) return observationFor(matches[0], binding, objectKeyPrefix);
      // With no canonical chapter track egress to explain it, an active room recording is foreign,
      // composite or auto egress. Never record alongside it.
      if (activeRecording && egresses.length === 0) conflict();

      // Unique per attempt, opaque, and never overwritten. `{time}` is expanded by LiveKit; the
      // random token also prevents collisions when two starts happen within the same second.
      const outputPath = `${objectKeyPrefix}-${randomBytes(8).toString("hex")}-{time}`;
      const output = buildOutput(settings, outputPath);

      let response: unknown;
      try {
        response = await withDeadline(
          () => egress.start(binding.chapter.chapterRoomName, output, binding.trackSid),
          deadlineMs,
        );
      } catch (error) {
        if (error instanceof ChapterEgressProviderError && error.code === "invalid") throw error;
        // The start may have committed before the transport failed. Confirm the exact segment once;
        // never resend the start request.
        return reconcileAfterAmbiguousStart(binding, objectKeyPrefix);
      }

      try {
        const parsed = parseEgressInfo(response, binding.chapter.chapterRoomName, environment);
        if (
          parsed.trackSid !== binding.trackSid ||
          !parsed.filepath.startsWith(`${objectKeyPrefix}-`)
        ) {
          return await reconcileAfterAmbiguousStart(binding, objectKeyPrefix);
        }
        return observationFor(parsed, binding, objectKeyPrefix);
      } catch (error) {
        if (error instanceof ChapterEgressProviderError && error.code === "invalid") throw error;
        return reconcileAfterAmbiguousStart(binding, objectKeyPrefix);
      }
    },

    async observeSegment(binding, egressId) {
      assertSegmentBinding(binding, environment);
      const id = assertEgressId(egressId);
      const objectKeyPrefix = objectKeyPrefixFor(binding, environment);
      const { egresses, matches } = await readSegmentEgress(binding, objectKeyPrefix);
      const target = matches.find((candidate) => candidate.egressId === id);
      if (!target) {
        // If the ID exists in the room but does not match this binding, that is a conflict, not
        // absence. Absence itself is never reported as stopped.
        if (egresses.some((candidate) => candidate.egressId === id)) conflict();
        unavailable();
      }
      return observationFor(target, binding, objectKeyPrefix);
    },

    async observeExactStoppedOutput(binding, expected) {
      assertSegmentBinding(binding, environment);
      if (
        environment !== "test" ||
        !binding.chapter.chapterRoomName.startsWith("st-chapter-test-")
      ) {
        invalid();
      }
      const id = assertEgressId(expected.egressId);
      const objectKeyPrefix = objectKeyPrefixFor(binding, environment);
      const outputPath = readChapterEgressKey(expected.outputPath, environment);
      const objectKey = readChapterEgressKey(expected.objectKey, environment);
      const { egresses, matches } = await readSegmentEgress(binding, objectKeyPrefix);
      const target = matches.find((candidate) => candidate.egressId === id);
      if (!target) {
        if (egresses.some((candidate) => candidate.egressId === id)) conflict();
        unavailable();
      }
      if (target.roomId !== binding.chapter.roomSid || target.filepath !== outputPath) conflict();
      if (
        phaseFor(target.status) !== "stopped" ||
        (target.backupStorageUsed !== undefined && target.backupStorageUsed !== false) ||
        target.filenames.length !== 1 ||
        target.sizeBytes === null ||
        target.sizeBytes < 1 ||
        target.durationMs === null ||
        target.durationMs < 1
      ) {
        unavailable();
      }
      if (target.filenames[0] !== objectKey) conflict();
      return {
        roomSid: binding.chapter.roomSid,
        egressId: id,
        participantSid: binding.participantSid,
        trackSid: binding.trackSid,
        outputPath,
        objectKey,
        sizeBytes: target.sizeBytes,
        durationMs: target.durationMs,
      };
    },

    async stopSegment(binding, egressId) {
      assertSegmentBinding(binding, environment);
      const id = assertEgressId(egressId);
      const objectKeyPrefix = objectKeyPrefixFor(binding, environment);
      const { egresses, matches } = await readSegmentEgress(binding, objectKeyPrefix);
      const target = matches.find((candidate) => candidate.egressId === id);
      if (!target) {
        if (egresses.some((candidate) => candidate.egressId === id)) conflict();
        // Never infer stopped from absence.
        unavailable();
      }

      const phase = phaseFor(target.status);
      if (phase === "stopped" || phase === "failed" || phase === "stopping") {
        return observationFor(target, binding, objectKeyPrefix);
      }

      let response: unknown;
      try {
        response = await withDeadline(() => egress.stop(id), deadlineMs);
      } catch (error) {
        if (error instanceof ChapterEgressProviderError && error.code === "invalid") throw error;
        return reconcileAfterAmbiguousStop(binding, objectKeyPrefix, id);
      }

      try {
        const parsed = parseEgressInfo(response, binding.chapter.chapterRoomName, environment);
        if (
          parsed.egressId !== id ||
          parsed.trackSid !== binding.trackSid ||
          !parsed.filepath.startsWith(`${objectKeyPrefix}-`)
        ) {
          return await reconcileAfterAmbiguousStop(binding, objectKeyPrefix, id);
        }
        return observationFor(parsed, binding, objectKeyPrefix);
      } catch (error) {
        if (error instanceof ChapterEgressProviderError && error.code === "invalid") throw error;
        return reconcileAfterAmbiguousStop(binding, objectKeyPrefix, id);
      }
    },

    async reconcileSegment(binding) {
      assertSegmentBinding(binding, environment);
      const objectKeyPrefix = objectKeyPrefixFor(binding, environment);
      const { matches } = await readSegmentEgress(binding, objectKeyPrefix);
      if (matches.length === 0) {
        return {
          state: "absent",
          evidence: "provider-listing",
          chapterRoomName: binding.chapter.chapterRoomName,
          role: binding.role,
          source: binding.source,
          trackSid: binding.trackSid,
          segmentIndex: binding.segmentIndex,
        };
      }
      return {
        state: "present",
        observation: observationFor(matches[0], binding, objectKeyPrefix),
      };
    },
  };
}
