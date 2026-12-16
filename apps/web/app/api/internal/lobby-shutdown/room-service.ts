import { RoomServiceClient } from "livekit-server-sdk";

/**
 * Server-only adapter around the LiveKit room service.
 *
 * The HTTP route must remain the only module that knows how a lobby is removed.
 * Keeping the SDK import here prevents client bundles and other route handlers
 * from acquiring room-admin authority by accident.
 */

export type LobbyRoomSnapshot = {
  name: string;
  sid: string;
};

export type LobbyRoomAdmin = {
  listRooms(roomName: string): Promise<LobbyRoomSnapshot[]>;
  deleteRoom(roomName: string): Promise<void>;
};

export type LobbyRoomAdminConfig = {
  host: string;
  apiKey: string;
  apiSecret: string;
};

/**
 * Two seconds per provider call. A synthetic timeout is converted into an
 * uncertain result by the route; the Convex shutdown action owns retries.
 * Failover is disabled so one request never performs hidden duplicate deletes
 * against another region.
 */
const requestTimeoutSeconds = 2;

function snapshot(value: unknown): LobbyRoomSnapshot {
  if (typeof value !== "object" || value === null) {
    throw new Error("invalid_room_snapshot");
  }
  const room = value as { name?: unknown; sid?: unknown };
  if (
    typeof room.name !== "string" ||
    room.name.length === 0 ||
    typeof room.sid !== "string" ||
    room.sid.length === 0
  ) {
    throw new Error("invalid_room_snapshot");
  }
  return { name: room.name, sid: room.sid };
}

export function createLobbyRoomAdmin(config: LobbyRoomAdminConfig): LobbyRoomAdmin {
  const client = new RoomServiceClient(config.host, config.apiKey, config.apiSecret, {
    requestTimeout: requestTimeoutSeconds,
    failover: false,
  });

  return {
    async listRooms(roomName) {
      const rooms: unknown = await client.listRooms([roomName]);
      if (!Array.isArray(rooms)) throw new Error("invalid_room_list");
      return rooms.map((room) => snapshot(room));
    },
    async deleteRoom(roomName) {
      await client.deleteRoom(roomName);
    },
  };
}
