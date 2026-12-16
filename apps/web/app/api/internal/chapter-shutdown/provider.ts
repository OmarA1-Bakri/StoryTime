import { EgressClient, RoomServiceClient } from "livekit-server-sdk";
import {
  ChapterRoomProviderError,
  chapterRoomMaxParticipants,
  chapterRoomProviderDeadlineMs,
  isCanonicalChapterRoomName,
  type ChapterParticipantSnapshot,
  type ChapterRoomEnvironment,
  type ChapterRoomSnapshot,
  type LiveKitChapterRoomConfig,
  type VerifiedChapterRoomBinding,
} from "../../livekit/chapter/provider";

/**
 * Bounded, server-only LiveKit adapter that closes one exact unrecorded chapter waiting room.
 *
 * `chapter-room:discard` intentionally refuses occupied rooms; it retires abandoned preparation.
 * A committed handoff can leave the same provisioned room occupied by one or both of the two known
 * chapter participants when setup fails before capture starts. This adapter owns that distinct
 * shutdown mechanic. It never signs a token, grants or revokes a participant role, starts, stops or
 * mutates egress, publishes media, or changes publication/recording authority.
 *
 * Deletion is allowed only while every provider signal still proves the room is unrecorded: the
 * exact persisted SID, at most the two known chapter participants (the remote adult and the child),
 * no supervisor or unknown occupant, no automatic recording, and no active egress. Absence of a
 * room is proof of absence only. It is never evidence that a recording stopped, that egress ended,
 * or that a replay is ready, and this adapter never converts one into the other.
 *
 * SDK race limitation: the LiveKit room service has no conditional delete. `deleteRoom` addresses a
 * room by name, so the final re-read immediately before deletion bounds, but cannot eliminate, the
 * window in which a participant joins, a recording/egress starts, or the name is reused after that
 * read. A delete response is likewise not trusted on its own: success is returned only after a
 * fresh read proves the exact name is absent. Any remaining room makes the result uncertain
 * (503) unless a different SID proves the name was reused (409); that replacement is never deleted.
 */

const opaqueIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;
const remoteParticipantPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
const maxCredentialLength = 512;

export type ChapterShutdownResult = {
  chapterRoomName: string;
  roomSid: string;
  roomAbsent: true;
};

/** Structural subset of the room service used by the shutdown path. */
export type ChapterShutdownRooms = {
  listRooms(names: string[]): Promise<ChapterRoomSnapshot[]>;
  listParticipants(roomName: string): Promise<ChapterParticipantSnapshot[]>;
  deleteRoom(name: string): Promise<void>;
};

export type ChapterShutdownEgress = {
  listActive(roomName: string): Promise<readonly unknown[]>;
};

export type ChapterShutdownMedia = {
  shutdownRoom(binding: VerifiedChapterRoomBinding): Promise<ChapterShutdownResult>;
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

/**
 * Re-validates the exact persisted projection before any provider client is constructed. The room
 * SID and the committed handoff revision are mandatory: shutdown never acts on a provisional or
 * caller-derived binding.
 */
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

function exactRoomSid(room: ChapterRoomSnapshot, chapterRoomName: string): string {
  if (
    !room ||
    typeof room !== "object" ||
    room.name !== chapterRoomName ||
    typeof room.sid !== "string" ||
    !roomSidPattern.test(room.sid)
  ) {
    unavailable();
  }
  return room.sid;
}

/**
 * `maxParticipants`, `numParticipants` and `activeRecording` are cross-checked whenever the provider
 * reports them. A malformed value is uncertain (503), while a valid value that contradicts the
 * unrecorded two-person waiting room is a definite conflict (409).
 */
function assertShutdownRoomPolicy(room: ChapterRoomSnapshot) {
  if (!room || typeof room !== "object") unavailable();
  if (room.maxParticipants !== undefined) {
    if (!Number.isSafeInteger(room.maxParticipants) || room.maxParticipants < 0) unavailable();
    if (room.maxParticipants !== chapterRoomMaxParticipants) conflict();
  }
  if (room.numParticipants !== undefined) {
    if (!Number.isSafeInteger(room.numParticipants) || room.numParticipants < 0) unavailable();
    if (room.numParticipants > chapterRoomMaxParticipants) conflict();
  }
  if (room.activeRecording !== undefined && typeof room.activeRecording !== "boolean")
    unavailable();
  if (room.activeRecording === true) conflict();
}

export function createLiveKitChapterShutdownProvider(
  config: LiveKitChapterRoomConfig,
  dependencies: {
    rooms?: ChapterShutdownRooms;
    egress?: ChapterShutdownEgress;
    /** Test-only bound; never above the shared chapter-room production deadline. */
    deadlineMs?: number;
  } = {},
): ChapterShutdownMedia {
  assertConfig(config);
  const deadlineMs = dependencies.deadlineMs ?? chapterRoomProviderDeadlineMs;
  if (
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > chapterRoomProviderDeadlineMs
  ) {
    invalid();
  }

  const rooms: ChapterShutdownRooms =
    dependencies.rooms ??
    new RoomServiceClient(serviceHost(config.serverUrl), config.apiKey, config.apiSecret, {
      requestTimeout: chapterRoomProviderDeadlineMs / 1000,
      failover: false,
    });
  const egress: ChapterShutdownEgress =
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

  /**
   * An authoritative exact-name read. A malformed list or entry is uncertain, never implicit
   * absence. Duplicate exact-name entries are settled by the caller as a conflict before any
   * effect.
   */
  async function listExactRooms(chapterRoomName: string): Promise<ChapterRoomSnapshot[]> {
    const listed = await withDeadline(() => rooms.listRooms([chapterRoomName]), deadlineMs);
    if (!Array.isArray(listed)) unavailable();
    const exact: ChapterRoomSnapshot[] = [];
    for (const room of listed) {
      if (!room || typeof room !== "object" || typeof room.name !== "string") unavailable();
      if (room.name === chapterRoomName) exact.push(room);
    }
    return exact;
  }

  /**
   * Reads the occupant set and refuses anything that is not a subset of the two known chapter
   * participants. The departed supervisor identity is explicitly not allowed back in.
   */
  async function readParticipants(
    binding: VerifiedChapterRoomBinding,
    room: ChapterRoomSnapshot,
  ): Promise<string[]> {
    const listed = await withDeadline(
      () => rooms.listParticipants(binding.chapterRoomName),
      deadlineMs,
    );
    if (!Array.isArray(listed)) unavailable();
    if (listed.length > chapterRoomMaxParticipants) conflict();
    const identities: string[] = [];
    for (const participant of listed) {
      if (
        !participant ||
        typeof participant !== "object" ||
        typeof participant.identity !== "string" ||
        !opaqueIdPattern.test(participant.identity)
      ) {
        unavailable();
      }
      identities.push(participant.identity);
    }
    if (new Set(identities).size !== identities.length) conflict();
    if (typeof room.numParticipants === "number" && room.numParticipants !== identities.length) {
      conflict();
    }
    const allowed = new Set([binding.remoteParticipantId, binding.childParticipantId]);
    for (const identity of identities) {
      if (!allowed.has(identity)) conflict();
    }
    return identities;
  }

  /** Active egress is a conflict; absence of egress is never reported as a recording outcome. */
  async function assertNoActiveEgress(binding: VerifiedChapterRoomBinding): Promise<void> {
    const active = await withDeadline(() => egress.listActive(binding.chapterRoomName), deadlineMs);
    if (!Array.isArray(active)) unavailable();
    if (active.length !== 0) conflict();
  }

  async function inspect(binding: VerifiedChapterRoomBinding, room: ChapterRoomSnapshot) {
    const roomSid = exactRoomSid(room, binding.chapterRoomName);
    if (binding.roomSid !== roomSid) conflict();
    assertShutdownRoomPolicy(room);
    await readParticipants(binding, room);
    await assertNoActiveEgress(binding);
  }

  function absence(binding: VerifiedChapterRoomBinding): ChapterShutdownResult {
    return {
      chapterRoomName: binding.chapterRoomName,
      roomSid: binding.roomSid,
      roomAbsent: true,
    };
  }

  /**
   * Classifies a fresh list read after a delete attempt. Only an empty read is confirmed absence.
   * The old SID still present is an unconfirmed delete (503); any other room under the name is
   * reuse, not absence, and must never be deleted as if it were the original incarnation.
   */
  function settleAfterDelete(listed: ChapterRoomSnapshot[], roomSid: string) {
    if (listed.length === 0) return "absent" as const;
    if (listed.some((room) => room.sid === roomSid)) return "unconfirmed" as const;
    return "reused" as const;
  }

  return {
    async shutdownRoom(binding) {
      assertVerifiedBinding(binding, environment);

      const initial = await listExactRooms(binding.chapterRoomName);
      // Provider-confirmed absence is the only idempotent terminal success; no delete is needed.
      if (initial.length === 0) return absence(binding);
      if (initial.length !== 1) conflict();
      await inspect(binding, initial[0]);

      // Re-read the exact room and every gate immediately before the irreversible effect. This
      // bounds the SDK check/delete race documented above; it cannot make the delete conditional.
      const confirmed = await listExactRooms(binding.chapterRoomName);
      if (confirmed.length === 0) return absence(binding);
      if (confirmed.length !== 1) conflict();
      await inspect(binding, confirmed[0]);

      try {
        await withDeadline(() => rooms.deleteRoom(binding.chapterRoomName), deadlineMs);
      } catch {
        // The provider may have applied the deletion before its response was lost. Only a fresh
        // authoritative read can turn that uncertainty into success; never assume it.
        const afterFailure = await listExactRooms(binding.chapterRoomName).catch(unavailable);
        const outcome = settleAfterDelete(afterFailure, binding.roomSid);
        if (outcome === "absent") return absence(binding);
        if (outcome === "unconfirmed") unavailable();
        conflict();
      }

      const after = await listExactRooms(binding.chapterRoomName).catch(unavailable);
      const outcome = settleAfterDelete(after, binding.roomSid);
      if (outcome === "absent") return absence(binding);
      if (outcome === "unconfirmed") unavailable();
      conflict();
    },
  };
}
