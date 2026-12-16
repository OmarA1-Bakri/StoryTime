import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { adultLobbyRoomName, recordAdultPresence } from "./lib/adultLobby";
import { isJoiningLobby } from "./lib/callState";
import { callEnvironment } from "./lib/calls";

export const ingest = internalMutation({
  args: {
    roomName: v.string(),
    roomSid: v.string(),
    identity: v.string(),
    connectionId: v.string(),
    eventId: v.string(),
    kind: v.union(v.literal("joined"), v.literal("left")),
    occurredAt: v.number(),
  },
  handler: async (ctx, event) => {
    const environment = callEnvironment();
    const room = /^(st-lobby-(development|test))-([A-Za-z0-9_-]+)-(\d+)$/.exec(event.roomName);
    if (!room || room[2] !== environment) return false;
    const callId = ctx.db.normalizeId("callSessions", room[3]);
    if (!callId) return false;
    const call = await ctx.db.get(callId);
    const lobby = call?.adultLobby;
    if (
      !call?.open ||
      call.environment !== environment ||
      !isJoiningLobby(call.status) ||
      !lobby ||
      lobby.roomName !== event.roomName ||
      lobby.roomSid !== event.roomSid ||
      lobby.authorityRevision !== call.authorityRevision ||
      adultLobbyRoomName(call) !== event.roomName ||
      (lobby.remote.identity !== event.identity && lobby.nearby.identity !== event.identity)
    ) {
      return false;
    }

    // LiveKit timestamps have second precision. The persisted room SID binds the event to
    // this room incarnation, so a timestamp in the opening second is valid.
    if (event.occurredAt < Math.floor(lobby.openedAt / 1000) * 1000) return false;
    await recordAdultPresence(ctx, {
      ...event,
      callId,
      expectedAuthorityRevision: call.authorityRevision,
      occurredAt: Math.max(event.occurredAt, lobby.openedAt),
    });
    return true;
  },
});
