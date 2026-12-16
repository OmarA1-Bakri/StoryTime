import { v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import {
  commandChapterBoundary,
  expireChapterBoundary,
  readChapterBoundary,
} from "./lib/chapterBoundary";

/**
 * Authenticated chapter recording-notice announcement boundary (development/test only).
 *
 * The caller supplies only the call ID it already knows and the opaque LiveKit participant SID
 * reported by its local participant. The role, adult, trusted device, chapter room, both
 * connections and every piece of recording authority are derived from the verified session and
 * persisted server evidence. `read` returns `null` for anything unavailable; `command` performs one
 * exact compare-and-set announcement command and returns the same view or `null`.
 *
 * Neither function grants media, starts recording or egress, provisions a room, activates a
 * chapter or changes the call version/authority revision. `expire` is the internal scheduled
 * mutation that terminally removes stale acknowledgement evidence.
 */
const chapterBoundaryView = v.object({
  callId: v.id("callSessions"),
  version: v.number(),
  authorityRevision: v.number(),
  role: v.union(v.literal("remote"), v.literal("child")),
  phase: v.union(
    v.literal("waiting"),
    v.literal("available"),
    v.literal("announcing"),
    v.literal("acknowledged"),
    v.literal("recovering"),
  ),
  boundaryVersion: v.number(),
  acknowledgedByMe: v.boolean(),
  acknowledgedByPeer: v.boolean(),
  expiresAt: v.union(v.number(), v.null()),
});

export const read = query({
  args: {
    callId: v.id("callSessions"),
    participantSid: v.string(),
  },
  returns: v.union(chapterBoundaryView, v.null()),
  handler: readChapterBoundary,
});

export const command = mutation({
  args: {
    callId: v.id("callSessions"),
    participantSid: v.string(),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    expectedBoundaryVersion: v.number(),
    requestId: v.string(),
    command: v.union(v.literal("begin"), v.literal("acknowledge"), v.literal("cancel")),
  },
  returns: v.union(chapterBoundaryView, v.null()),
  handler: commandChapterBoundary,
});

/**
 * Scheduled by `command` at the round deadline. It changes only the round phase and terminal
 * reason; an old schedule firing after a newer round began is a no-op.
 */
export const expire = internalMutation({
  args: { callId: v.id("callSessions") },
  returns: v.boolean(),
  handler: expireChapterBoundary,
});
