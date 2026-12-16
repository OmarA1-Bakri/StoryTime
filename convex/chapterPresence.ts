import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { ingestChapterPresence } from "./lib/chapterPresence";

/**
 * Verified chapter-room participant evidence ingested by the web ingress.
 *
 * The seven normalized LiveKit webhook fields are the complete input surface. The event is matched
 * against the exact completed chapter room, current call authority and current call version; the
 * handler returns `false` (ignored, 204) for anything that is not exact current evidence. It never
 * accepts an identity, role, call or chapter from the caller and never changes the call version.
 */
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
  returns: v.boolean(),
  handler: ingestChapterPresence,
});
