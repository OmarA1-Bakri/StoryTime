import { EgressClient, RoomServiceClient } from "livekit-server-sdk";

/**
 * Bounded, server-only LiveKit adapter for one server-prepared chapter room.
 *
 * The Convex control plane derives the opaque room name and the two sequential chapter participant
 * identities, then passes them here. This adapter owns only provider mechanics: a single create,
 * exact SID/name confirmation, participant/egress verification and a strictly guarded discard.
 * It never signs a token, grants a role, starts egress or captures media, and it only constructs a
 * live SDK client when the caller does not inject one. Production must not use it.
 */

export const chapterRoomEmptyTimeoutSeconds = 120;
export const chapterRoomDepartureTimeoutSeconds = 20;
export const chapterRoomMaxParticipants = 2;
export const chapterRoomProviderDeadlineMs = 5_000;

const environmentValues = ["development", "test"] as const;
export type ChapterRoomEnvironment = (typeof environmentValues)[number];

const opaqueIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;
const chapterRoomNamePattern = /^st-chapter-(?:development|test)-[0-9a-f]{40}$/;
const remoteParticipantPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
const maxCredentialLength = 512;
const maxRoomNameLength = 300;

export type LiveKitChapterRoomConfig = {
  serverUrl: string;
  apiKey: string;
  apiSecret: string;
  environment: ChapterRoomEnvironment;
};

/**
 * Projection of the server-prepared chapter binding. The Convex side owns derivation and
 * persistence; this adapter only consumes the exact values it was given.
 */
export type ChapterRoomBinding = {
  environment: ChapterRoomEnvironment;
  callId: string;
  chapterId: string;
  /**
   * The committed handoff authority revision from `ChapterMediaView`. The call's current
   * authority is one higher; never recompute this from the call.
   */
  authorityRevision: number;
  chapterRoomName: string;
  remoteParticipantId: string;
  childParticipantId: string;
  supervisorParticipantId: string;
  /** Persisted provider SID, required for verify and discard. */
  roomSid?: string;
};

export type VerifiedChapterRoomBinding = ChapterRoomBinding & { roomSid: string };

/** Structural subset of a LiveKit room so synthetic doubles exercise the real adapter. */
export type ChapterRoomSnapshot = {
  name?: string;
  sid?: string;
  maxParticipants?: number;
  activeRecording?: boolean;
  numParticipants?: number;
};

export type ChapterParticipantSnapshot = { identity?: string };

export type ChapterRooms = {
  createRoom(options: {
    name: string;
    emptyTimeout: number;
    departureTimeout: number;
    maxParticipants: number;
  }): Promise<ChapterRoomSnapshot | undefined>;
  listRooms(names: string[]): Promise<ChapterRoomSnapshot[]>;
  deleteRoom(name: string): Promise<void>;
  listParticipants(roomName: string): Promise<ChapterParticipantSnapshot[]>;
};

export type ChapterEgress = {
  listActive(roomName: string): Promise<readonly unknown[]>;
};

export type PreparedChapterRoom = {
  chapterRoomName: string;
  roomSid: string;
  created: boolean;
  participantIdentities: string[];
};

export type VerifiedChapterRoom = {
  chapterRoomName: string;
  roomSid: string;
  participantIdentities: string[];
};

export type ChapterRoomMedia = {
  prepareRoom(binding: ChapterRoomBinding): Promise<PreparedChapterRoom>;
  verifyRoom(binding: VerifiedChapterRoomBinding): Promise<VerifiedChapterRoom>;
  discardRoom(binding: VerifiedChapterRoomBinding): Promise<{ removed: boolean }>;
};

export type ChapterRoomFailureCode = "invalid" | "conflict" | "unavailable";

export class ChapterRoomProviderError extends Error {
  constructor(public readonly code: ChapterRoomFailureCode) {
    super("chapter_room_provider_failure");
    this.name = "ChapterRoomProviderError";
  }
}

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

export function isCanonicalChapterRoomName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxRoomNameLength &&
    chapterRoomNamePattern.test(value)
  );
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

/** Reads provider configuration only for development/test; never logs or retains values. */
export function readLiveKitChapterRoomConfig(
  env: Record<string, string | undefined> = process.env,
): LiveKitChapterRoomConfig | null {
  const environment = env.APP_ENV;
  if (!isEnvironment(environment)) return null;
  const serverUrl = readUrl(env.LIVEKIT_URL);
  const apiKey = readCredential(env.LIVEKIT_API_KEY);
  const apiSecret = readCredential(env.LIVEKIT_API_SECRET);
  if (!serverUrl || !apiKey || !apiSecret) return null;
  return { serverUrl, apiKey, apiSecret, environment };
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

function assertBinding(binding: ChapterRoomBinding, environment: ChapterRoomEnvironment) {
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
  if (
    binding.roomSid !== undefined &&
    (typeof binding.roomSid !== "string" || !roomSidPattern.test(binding.roomSid))
  ) {
    invalid();
  }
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

function assertVerifiedBinding(
  binding: VerifiedChapterRoomBinding,
  environment: ChapterRoomEnvironment,
) {
  assertBinding(binding, environment);
  if (typeof binding.roomSid !== "string" || !roomSidPattern.test(binding.roomSid)) invalid();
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
      // Normalize every provider/SDK rejection at this boundary: no raw stack or provider text
      // may escape to a caller, log or client.
      if (error instanceof ChapterRoomProviderError) throw error;
      throw new ChapterRoomProviderError("unavailable");
    });
  return Promise.race([attempt, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function assertRoomPolicy(room: ChapterRoomSnapshot) {
  if (!room || typeof room !== "object") unavailable();
  if (
    room.maxParticipants !== undefined &&
    (!Number.isSafeInteger(room.maxParticipants) || room.maxParticipants < 0)
  ) {
    unavailable();
  }
  if (
    typeof room.maxParticipants === "number" &&
    room.maxParticipants !== chapterRoomMaxParticipants
  ) {
    conflict();
  }
  if (
    room.numParticipants !== undefined &&
    (!Number.isSafeInteger(room.numParticipants) || room.numParticipants < 0)
  ) {
    unavailable();
  }
  if (
    typeof room.numParticipants === "number" &&
    room.numParticipants > chapterRoomMaxParticipants
  ) {
    conflict();
  }
  if (room.activeRecording !== undefined && typeof room.activeRecording !== "boolean")
    unavailable();
  if (room.activeRecording === true) conflict();
}

function exactRoomSid(room: ChapterRoomSnapshot | undefined, chapterRoomName: string): string {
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

export function createLiveKitChapterRoomProvider(
  config: LiveKitChapterRoomConfig,
  dependencies: {
    rooms?: ChapterRooms;
    egress?: ChapterEgress;
    /** Test-only bound; never above the production deadline. */
    deadlineMs?: number;
  } = {},
): ChapterRoomMedia {
  assertConfig(config);
  const deadlineMs = dependencies.deadlineMs ?? chapterRoomProviderDeadlineMs;
  if (
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > chapterRoomProviderDeadlineMs
  ) {
    invalid();
  }

  const rooms: ChapterRooms =
    dependencies.rooms ??
    new RoomServiceClient(serviceHost(config.serverUrl), config.apiKey, config.apiSecret, {
      requestTimeout: chapterRoomProviderDeadlineMs / 1000,
      failover: false,
    });
  const egress: ChapterEgress =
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

  async function listExact(chapterRoomName: string): Promise<ChapterRoomSnapshot | undefined> {
    const listed = await withDeadline(() => rooms.listRooms([chapterRoomName]), deadlineMs);
    if (!Array.isArray(listed)) unavailable();
    const matches = listed.filter(
      (room) => typeof room === "object" && room !== null && room.name === chapterRoomName,
    );
    if (matches.length > 1) conflict();
    return matches[0];
  }

  async function readParticipants(
    binding: ChapterRoomBinding,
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
    if (identities.includes(binding.supervisorParticipantId)) conflict();
    const allowed = new Set([binding.remoteParticipantId, binding.childParticipantId]);
    for (const identity of identities) {
      if (!allowed.has(identity)) conflict();
    }
    return identities;
  }

  async function assertNoAutomaticEgress(
    binding: ChapterRoomBinding,
    room: ChapterRoomSnapshot,
  ): Promise<void> {
    if (room.activeRecording === true) conflict();
    const active = await withDeadline(() => egress.listActive(binding.chapterRoomName), deadlineMs);
    if (!Array.isArray(active)) unavailable();
    if (active.length !== 0) conflict();
  }

  async function inspectRoom(
    binding: VerifiedChapterRoomBinding,
    room: ChapterRoomSnapshot,
  ): Promise<VerifiedChapterRoom> {
    const roomSid = exactRoomSid(room, binding.chapterRoomName);
    if (binding.roomSid !== roomSid) conflict();
    assertRoomPolicy(room);
    const participantIdentities = await readParticipants(binding, room);
    await assertNoAutomaticEgress(binding, room);
    return {
      chapterRoomName: binding.chapterRoomName,
      roomSid,
      participantIdentities,
    };
  }

  return {
    async prepareRoom(binding) {
      assertBinding(binding, environment);
      if (binding.roomSid !== undefined) invalid();
      const existing = await listExact(binding.chapterRoomName);
      if (existing) conflict();

      // A late create can outlive the request. Only the exact create response can establish a SID
      // for this dispatch. A name lookup after a failure gives no outcome evidence.
      const createdRoom = await withDeadline(
        () =>
          rooms.createRoom({
            name: binding.chapterRoomName,
            emptyTimeout: chapterRoomEmptyTimeoutSeconds,
            departureTimeout: chapterRoomDepartureTimeoutSeconds,
            maxParticipants: chapterRoomMaxParticipants,
          }),
        deadlineMs,
      );

      if (!createdRoom) unavailable();
      const createdSid = exactRoomSid(createdRoom, binding.chapterRoomName);
      assertRoomPolicy(createdRoom);
      const confirmed = await listExact(binding.chapterRoomName);
      if (!confirmed) unavailable();
      const verified = await inspectRoom({ ...binding, roomSid: createdSid }, confirmed);
      return { ...verified, created: true };
    },

    async verifyRoom(binding) {
      assertVerifiedBinding(binding, environment);
      const room = await listExact(binding.chapterRoomName);
      if (!room) conflict();
      return inspectRoom(binding, room);
    },

    async discardRoom(binding) {
      assertVerifiedBinding(binding, environment);
      const room = await listExact(binding.chapterRoomName);
      if (!room) return { removed: false };
      const roomSid = exactRoomSid(room, binding.chapterRoomName);
      if (binding.roomSid !== roomSid) conflict();
      assertRoomPolicy(room);
      // Never delete an occupied or recording room, even when the name and SID match.
      const participantIdentities = await readParticipants(binding, room);
      if (participantIdentities.length !== 0) conflict();
      await assertNoAutomaticEgress(binding, room);
      await withDeadline(() => rooms.deleteRoom(binding.chapterRoomName), deadlineMs);
      const remaining = await listExact(binding.chapterRoomName);
      if (remaining) unavailable();
      return { removed: true };
    },
  };
}
