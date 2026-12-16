import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";

/**
 * Bounded, server-only LiveKit adapter for the unrecorded adult lobby.
 *
 * It exposes exactly three operations: confirm/reuse one canonical room, remove a room this
 * request just created after a definitive binding rejection, and sign a short-lived token with
 * lobby-only grants. No recording, egress, ingress, agent, admin, room-create/list grants or
 * caller-chosen identity cross this boundary.
 */

export const adultLobbyTokenTtlSeconds = 300;
export const adultLobbyEmptyTimeoutSeconds = 120;
export const adultLobbyDepartureTimeoutSeconds = 20;
export const adultLobbyMaxParticipants = 2;

const roomNamePattern = /^st-lobby-(?:development|test)-[A-Za-z0-9_-]{1,300}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;
const identityPattern = /^(?:remote|nearby)-[A-Za-z0-9_-]{1,300}$/;
const maxCredentialLength = 512;
const providerDeadlineMs = 5_000;

export type LiveKitLobbyConfig = {
  serverUrl: string;
  apiKey: string;
  apiSecret: string;
};

export type LobbyRoomSummary = { name?: string; sid?: string };

/** Structural subset of RoomServiceClient so synthetic doubles exercise the real adapter. */
export type LobbyRooms = {
  createRoom(options: {
    name: string;
    emptyTimeout: number;
    departureTimeout: number;
    maxParticipants: number;
  }): Promise<LobbyRoomSummary | undefined>;
  listRooms(names: string[]): Promise<LobbyRoomSummary[]>;
  deleteRoom(name: string): Promise<void>;
};

export type AdultLobbyMedia = {
  serverUrl: string;
  ensureRoom(input: {
    roomName: string;
    expectedRoomSid?: string;
  }): Promise<{ roomSid: string; created: boolean }>;
  discardRoom(roomName: string): Promise<void>;
  signAccessToken(input: {
    roomName: string;
    identity: string;
    nowMs: number;
  }): Promise<{ token: string; expiresAt: number }>;
};

export type LobbyProviderFailureCode = "unavailable" | "conflict";

export class LobbyProviderError extends Error {
  constructor(public readonly code: LobbyProviderFailureCode) {
    super("adult_lobby_provider_failure");
  }
}

function unavailable(): never {
  throw new LobbyProviderError("unavailable");
}

function conflict(): never {
  throw new LobbyProviderError("conflict");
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

/** Reads provider configuration without logging or retaining values elsewhere. */
export function readLiveKitLobbyConfig(
  env: Record<string, string | undefined> = process.env,
): LiveKitLobbyConfig | null {
  const serverUrl = readUrl(env.LIVEKIT_URL);
  const apiKey = readCredential(env.LIVEKIT_API_KEY);
  const apiSecret = readCredential(env.LIVEKIT_API_SECRET);
  if (!serverUrl || !apiKey || !apiSecret) return null;
  return { serverUrl, apiKey, apiSecret };
}

function serviceHost(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return url.origin;
}

function withDeadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LobbyProviderError("unavailable")), providerDeadlineMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function assertRoomName(roomName: string) {
  if (!roomNamePattern.test(roomName)) unavailable();
}

function canonicalRoom(room: LobbyRoomSummary | undefined, roomName: string): string {
  if (
    !room ||
    room.name !== roomName ||
    typeof room.sid !== "string" ||
    !roomSidPattern.test(room.sid)
  ) {
    unavailable();
  }
  return room.sid;
}

async function listCanonical(rooms: LobbyRooms, roomName: string) {
  const matches = (await withDeadline(rooms.listRooms([roomName]))).filter(
    (room) => room?.name === roomName,
  );
  if (matches.length > 1) conflict();
  return matches[0];
}

export function createLiveKitLobbyProvider(
  config: LiveKitLobbyConfig,
  dependencies: { rooms?: LobbyRooms } = {},
): AdultLobbyMedia {
  const rooms =
    dependencies.rooms ??
    new RoomServiceClient(serviceHost(config.serverUrl), config.apiKey, config.apiSecret);

  return {
    serverUrl: config.serverUrl,

    async ensureRoom({ roomName, expectedRoomSid }) {
      assertRoomName(roomName);
      if (expectedRoomSid !== undefined && !roomSidPattern.test(expectedRoomSid)) unavailable();

      const existing = await listCanonical(rooms, roomName);
      if (existing) {
        const roomSid = canonicalRoom(existing, roomName);
        if (expectedRoomSid !== undefined && roomSid !== expectedRoomSid) conflict();
        return { roomSid, created: false };
      }
      // A bound room that disappeared must never be replaced under the same call binding.
      if (expectedRoomSid !== undefined) conflict();

      let room: LobbyRoomSummary | undefined;
      try {
        room = await withDeadline(
          rooms.createRoom({
            name: roomName,
            emptyTimeout: adultLobbyEmptyTimeoutSeconds,
            departureTimeout: adultLobbyDepartureTimeoutSeconds,
            maxParticipants: adultLobbyMaxParticipants,
          }),
        );
      } catch (error) {
        // The provider may have created the room despite a transient error. Confirm once; if it
        // appears, reuse it as a concurrent request's room rather than claiming ownership.
        const afterFailure = await listCanonical(rooms, roomName).catch(() => undefined);
        if (!afterFailure) throw error;
        return { roomSid: canonicalRoom(afterFailure, roomName), created: false };
      }

      const createdSid = canonicalRoom(room, roomName);
      // Provider confirmation: reconcile the created room with the provider's canonical listing.
      const confirmed = await listCanonical(rooms, roomName);
      if (!confirmed) unavailable();
      const confirmedSid = canonicalRoom(confirmed, roomName);
      if (confirmedSid !== createdSid) conflict();
      return { roomSid: confirmedSid, created: true };
    },

    async discardRoom(roomName) {
      assertRoomName(roomName);
      try {
        await withDeadline(rooms.deleteRoom(roomName));
      } catch {
        // Best effort only. Unclaimed rooms also expire via emptyTimeout.
      }
    },

    async signAccessToken({ roomName, identity, nowMs }) {
      assertRoomName(roomName);
      if (!identityPattern.test(identity)) unavailable();
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) unavailable();
      const token = new AccessToken(config.apiKey, config.apiSecret, {
        identity,
        ttl: adultLobbyTokenTtlSeconds,
      });
      token.addGrant({
        room: roomName,
        roomJoin: true,
        canPublish: true,
        canPublishSources: [TrackSource.CAMERA, TrackSource.MICROPHONE],
        canSubscribe: true,
        canPublishData: false,
        canUpdateOwnMetadata: false,
      });
      return {
        token: await token.toJwt(),
        expiresAt: nowMs + adultLobbyTokenTtlSeconds * 1000,
      };
    },
  };
}
