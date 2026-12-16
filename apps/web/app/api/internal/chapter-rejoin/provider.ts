import {
  EgressClient,
  EgressStatus,
  RoomServiceClient,
  TrackSource,
  TrackType,
} from "livekit-server-sdk";
import {
  ChapterRoomProviderError,
  chapterRoomMaxParticipants,
  chapterRoomProviderDeadlineMs,
  isCanonicalChapterRoomName,
  type ChapterRoomEnvironment,
  type ChapterRoomSnapshot,
  type LiveKitChapterRoomConfig,
  type VerifiedChapterRoomBinding,
} from "../../livekit/chapter/provider";

/**
 * Bounded, server-only, read-only LiveKit adapter that confirms the exact live chapter room a
 * disconnected bound device is allowed to rejoin.
 *
 * `chapter-room:verify` intentionally refuses an actively recording room and any active egress: it
 * is the pre-join preparation check. Recovery needs the opposite evidence. A bound device that lost
 * its signed session is absent from an occupied, recording room whose remaining peer and single
 * track egresses are already persisted. This adapter owns only that read path. It lists the exact
 * canonical room, its participants and the active egresses, then proves the exact room/occupancy and
 * that every active egress is owned by the persisted projection.
 *
 * It never creates, deletes or mutates a room; never signs a token, grants or revokes a role,
 * publishes media, starts or stops egress, or changes consent, recording or handoff authority. The
 * room may be recording: a recording is expected and accepted here only when every active egress is
 * one of the persisted single-track egress IDs. A composite/room/participant/web egress, an active
 * egress outside the persisted set, an unknown or duplicate participant/track, or a mismatch in the
 * exact room occupancy fails closed. Success means the current provider state supports the persisted
 * rejoin evidence; it does not grant rejoin authority by itself.
 */

export const chapterRejoinMaxKnownEgressIds = 4;
export const chapterRejoinMaxTracksPerParticipant = 2;

const opaqueIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;
const remoteParticipantPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,120}$/;
const trackSidPattern = /^TR_[A-Za-z0-9_-]{1,120}$/;
const egressIdPattern = /^EG_[A-Za-z0-9_-]{1,120}$/;
const maxCredentialLength = 512;

export type ChapterRejoinRole = "remote" | "child";

/**
 * Persisted projection of the expected rejoin. `egressIds` is the deduplicated set of single-track
 * egress IDs persisted for the current recording segments. It may include an egress whose track has
 * already ended (the disconnected returning device's), but every active egress must be in this set.
 */
export type ChapterRejoinEvidence = {
  role: ChapterRejoinRole;
  /** Provider participant SID persisted for the expected peer, or null when no peer is expected. */
  peerSid: string | null;
  egressIds: readonly string[];
};

/** Structural subset of `ParticipantInfo` and `TrackInfo` used by the read-only verification. */
export type ChapterRejoinTrackSnapshot = {
  sid?: string;
  type?: number;
  source?: number;
};

export type ChapterRejoinParticipantSnapshot = {
  identity?: string;
  sid?: string;
  tracks?: readonly ChapterRejoinTrackSnapshot[];
};

/** Structural subset of the two read-only LiveKit services used by this adapter. */
export type ChapterRejoinRooms = {
  listRooms(names: string[]): Promise<ChapterRoomSnapshot[]>;
  listParticipants(roomName: string): Promise<ChapterRejoinParticipantSnapshot[]>;
};

export type ChapterRejoinEgress = {
  listActive(roomName: string): Promise<readonly unknown[]>;
};

export type ChapterRejoinResult = {
  chapterRoomName: string;
  roomSid: string;
  peerPresent: boolean;
  /** Sorted active egress IDs; present only after every ID was proven persisted and single-track. */
  activeEgressIds: string[];
};

export type ChapterRejoinMedia = {
  verifyRejoinRoom(
    binding: VerifiedChapterRoomBinding,
    evidence: ChapterRejoinEvidence,
  ): Promise<ChapterRejoinResult>;
};

function invalid(): never {
  throw new ChapterRoomProviderError("invalid");
}

function conflict(): never {
  throw new ChapterRoomProviderError("conflict");
}

function unavailable(): never {
  throw new ChapterRoomProviderError("unavailable");
}

function isEnvironment(value: unknown): value is ChapterRoomEnvironment {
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
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (!local) return null;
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

function assertConfig(config: LiveKitChapterRoomConfig) {
  if (!config || typeof config !== "object" || !isEnvironment(config.environment)) invalid();
  if (
    !readUrl(config.serverUrl) ||
    !readCredential(config.apiKey) ||
    !readCredential(config.apiSecret)
  ) {
    invalid();
  }
}

function serviceHost(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return url.origin;
}

/** Re-validates the exact persisted projection before any provider client is used. */
function assertVerifiedBinding(
  binding: VerifiedChapterRoomBinding,
  environment: ChapterRoomEnvironment,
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
  if (!isCanonicalChapterRoomName(binding.chapterRoomName)) invalid();
  if (!binding.chapterRoomName.startsWith(`st-chapter-${environment}-`)) invalid();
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

/** Re-validates the persisted role, peer SID and active-egress projection before any provider read. */
function assertEvidence(evidence: ChapterRejoinEvidence) {
  if (!evidence || typeof evidence !== "object") invalid();
  if (evidence.role !== "remote" && evidence.role !== "child") invalid();
  if (
    evidence.peerSid !== null &&
    (typeof evidence.peerSid !== "string" || !participantSidPattern.test(evidence.peerSid))
  ) {
    invalid();
  }
  if (
    !Array.isArray(evidence.egressIds) ||
    evidence.egressIds.length > chapterRejoinMaxKnownEgressIds
  ) {
    invalid();
  }
  const seen = new Set<string>();
  for (const egressId of evidence.egressIds) {
    if (typeof egressId !== "string" || !egressIdPattern.test(egressId) || seen.has(egressId)) {
      invalid();
    }
    seen.add(egressId);
  }
}

function withDeadline<T>(work: () => Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ChapterRoomProviderError("unavailable")), deadlineMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  const attempt = Promise.resolve()
    .then(work)
    .catch((error: unknown) => {
      // Normalize every provider/SDK rejection at this boundary. Raw provider text never escapes.
      if (error instanceof ChapterRoomProviderError) throw error;
      throw new ChapterRoomProviderError("unavailable");
    });
  return Promise.race([attempt, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

type ParsedTrack = { sid: string };
type ParsedParticipant = { sid: string; identity: string; tracks: ParsedTrack[] };
type ParsedEgress = { egressId: string; trackSid: string };

/**
 * Only a currently published camera-video or microphone-audio track is expected. Screen share,
 * screen-share audio, data and unknown sources/types are foreign publications in a two-person
 * chapter room and fail closed rather than being treated as an unverified peer.
 */
function parseParticipant(value: unknown): ParsedParticipant {
  if (!isRecord(value)) unavailable();
  const sid = value.sid;
  const identity = value.identity;
  if (typeof sid !== "string" || !participantSidPattern.test(sid)) unavailable();
  if (typeof identity !== "string" || !opaqueIdPattern.test(identity)) unavailable();
  const tracks = value.tracks;
  if (!Array.isArray(tracks)) unavailable();
  if (tracks.length > chapterRejoinMaxTracksPerParticipant) conflict();
  const parsed: ParsedTrack[] = [];
  for (const track of tracks) {
    if (!isRecord(track)) unavailable();
    const trackSid = track.sid;
    if (typeof trackSid !== "string" || !trackSidPattern.test(trackSid)) unavailable();
    const allowed =
      (track.type === TrackType.AUDIO && track.source === TrackSource.MICROPHONE) ||
      (track.type === TrackType.VIDEO && track.source === TrackSource.CAMERA);
    if (!allowed) conflict();
    parsed.push({ sid: trackSid });
  }
  return { sid, identity, tracks: parsed };
}

function parseEgress(value: unknown, expectedRoomName: string): ParsedEgress {
  if (!isRecord(value)) unavailable();
  const egressId = value.egressId;
  if (typeof egressId !== "string" || !egressIdPattern.test(egressId)) unavailable();
  // The read is room-scoped; evidence for another room is not ours to interpret.
  if (value.roomName !== expectedRoomName) unavailable();
  const status = value.status;
  if (typeof status !== "number" || !Number.isSafeInteger(status)) unavailable();
  if (
    status !== EgressStatus.EGRESS_STARTING &&
    status !== EgressStatus.EGRESS_ACTIVE &&
    status !== EgressStatus.EGRESS_ENDING
  ) {
    // An active listing that reports terminal state is not usable ownership evidence.
    unavailable();
  }
  const request = value.request;
  if (!isRecord(request)) unavailable();
  // RoomComposite, Participant, TrackComposite, Web and any future non-track request are not the
  // persisted single-track chapter egress and must never be accepted as recording evidence.
  if (request.case !== "track" || !isRecord(request.value)) conflict();
  if (request.value.roomName !== expectedRoomName) unavailable();
  const trackSid = request.value.trackId;
  if (typeof trackSid !== "string" || !trackSidPattern.test(trackSid)) unavailable();
  return { egressId, trackSid };
}

/**
 * Verifies the expected peer only. The returning identity must already be absent, the departed
 * supervisor must not reappear, and no third/unknown/duplicate participant is tolerated. A peer is
 * accepted only when its provider participant SID matches the persisted `peerSid`; a present peer
 * with no persisted SID is uncertain and fails closed.
 */
function verifyParticipants(
  binding: VerifiedChapterRoomBinding,
  evidence: ChapterRejoinEvidence,
  participants: ParsedParticipant[],
): boolean {
  const returningIdentity =
    evidence.role === "remote" ? binding.remoteParticipantId : binding.childParticipantId;
  const peerIdentity =
    evidence.role === "remote" ? binding.childParticipantId : binding.remoteParticipantId;
  let peerPresent = false;
  for (const participant of participants) {
    if (participant.identity === returningIdentity) conflict();
    if (participant.identity === binding.supervisorParticipantId) conflict();
    if (participant.identity !== peerIdentity) conflict();
    if (evidence.peerSid === null || participant.sid !== evidence.peerSid) conflict();
    peerPresent = true;
  }
  return peerPresent;
}

/**
 * Recording is expected on this path and its active evidence must be owned. Every active egress must
 * be exactly one of the persisted single-track IDs; any extra active egress is foreign/duplicate
 * evidence (conflict). A persisted ID that is no longer active is allowed: the disconnected device's
 * track egress normally ends before this recovery read. An `activeRecording` flag with no active
 * egress at all is contradictory ownership evidence (conflict).
 */
function verifyEgress(
  room: ChapterRoomSnapshot,
  evidence: ChapterRejoinEvidence,
  active: ParsedEgress[],
): string[] {
  const known = new Set(evidence.egressIds);
  const activeIds = new Set<string>();
  for (const egress of active) {
    if (!known.has(egress.egressId)) conflict();
    activeIds.add(egress.egressId);
  }
  if (room.activeRecording === true && active.length === 0) conflict();
  return [...activeIds].sort();
}

export function createLiveKitChapterRejoinProvider(
  config: LiveKitChapterRoomConfig,
  dependencies: {
    rooms?: ChapterRejoinRooms;
    egress?: ChapterRejoinEgress;
    /** Test-only bound; never above the production deadline. */
    deadlineMs?: number;
  } = {},
): ChapterRejoinMedia {
  assertConfig(config);
  const deadlineMs = dependencies.deadlineMs ?? chapterRoomProviderDeadlineMs;
  if (
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > chapterRoomProviderDeadlineMs
  ) {
    invalid();
  }

  const rooms: ChapterRejoinRooms =
    dependencies.rooms ??
    new RoomServiceClient(serviceHost(config.serverUrl), config.apiKey, config.apiSecret, {
      requestTimeout: chapterRoomProviderDeadlineMs / 1000,
      failover: false,
    });
  const egress: ChapterRejoinEgress =
    dependencies.egress ??
    (() => {
      const client = new EgressClient(
        serviceHost(config.serverUrl),
        config.apiKey,
        config.apiSecret,
        { requestTimeout: chapterRoomProviderDeadlineMs / 1000, failover: false },
      );
      return {
        listActive: (roomName: string) => client.listEgress({ roomName, active: true }),
      };
    })();
  const environment = config.environment;

  async function readExactRoom(binding: VerifiedChapterRoomBinding): Promise<ChapterRoomSnapshot> {
    const listed = await withDeadline(() => rooms.listRooms([binding.chapterRoomName]), deadlineMs);
    if (!Array.isArray(listed)) unavailable();
    const matches = listed.filter(
      (room) => isRecord(room) && room.name === binding.chapterRoomName,
    );
    if (matches.length === 0) conflict();
    if (matches.length > 1) conflict();
    const room = matches[0];
    if (typeof room.sid !== "string" || !roomSidPattern.test(room.sid)) unavailable();
    // A different SID is not the persisted room, even when the canonical name was reused.
    if (room.sid !== binding.roomSid) conflict();
    if (room.maxParticipants !== undefined) {
      if (!Number.isSafeInteger(room.maxParticipants) || room.maxParticipants < 0) unavailable();
      if (room.maxParticipants !== chapterRoomMaxParticipants) conflict();
    }
    if (room.numParticipants !== undefined) {
      if (!Number.isSafeInteger(room.numParticipants) || room.numParticipants < 0) unavailable();
      if (room.numParticipants > chapterRoomMaxParticipants) conflict();
    }
    // true is the expected evidence during an active recording chapter; malformed is uncertain.
    if (room.activeRecording !== undefined && typeof room.activeRecording !== "boolean") {
      unavailable();
    }
    return room;
  }

  async function readParticipants(
    binding: VerifiedChapterRoomBinding,
    room: ChapterRoomSnapshot,
  ): Promise<ParsedParticipant[]> {
    const listed = await withDeadline(
      () => rooms.listParticipants(binding.chapterRoomName),
      deadlineMs,
    );
    if (!Array.isArray(listed)) unavailable();
    if (listed.length > chapterRoomMaxParticipants) conflict();
    const participants = listed.map(parseParticipant);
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
    // The room snapshot and the participant listing must describe the same occupancy.
    if (typeof room.numParticipants === "number" && room.numParticipants !== participants.length) {
      conflict();
    }
    return participants;
  }

  async function readActiveEgress(binding: VerifiedChapterRoomBinding): Promise<ParsedEgress[]> {
    const listed = await withDeadline(() => egress.listActive(binding.chapterRoomName), deadlineMs);
    if (!Array.isArray(listed)) unavailable();
    // More active egresses than a two-person chapter can persist is already foreign evidence.
    if (listed.length > chapterRejoinMaxKnownEgressIds) conflict();
    const parsed = listed.map((value) => parseEgress(value, binding.chapterRoomName));
    if (new Set(parsed.map((item) => item.egressId)).size !== parsed.length) conflict();
    if (new Set(parsed.map((item) => item.trackSid)).size !== parsed.length) conflict();
    return parsed;
  }

  return {
    async verifyRejoinRoom(binding, evidence) {
      assertVerifiedBinding(binding, environment);
      assertEvidence(evidence);
      const room = await readExactRoom(binding);
      const participants = await readParticipants(binding, room);
      const peerPresent = verifyParticipants(binding, evidence, participants);
      const active = await readActiveEgress(binding);
      const activeEgressIds = verifyEgress(room, evidence, active);
      return {
        chapterRoomName: binding.chapterRoomName,
        roomSid: binding.roomSid,
        peerPresent,
        activeEgressIds,
      };
    },
  };
}
