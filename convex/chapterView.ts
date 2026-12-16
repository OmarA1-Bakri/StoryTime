import { v } from "convex/values";
import { query } from "./_generated/server";
import { readChapterView } from "./lib/chapterView";

/**
 * The exact chapter pre-entry projection contract.
 *
 * It contains no room name, room SID, participant identity, profile, family, adult or device. The
 * caller supplies only the call ID it already knows; role, stage and presence are derived from the
 * verified session and persisted provider evidence. Version and authorityRevision are the current
 * call values, never a locally derived or cached copy.
 */
const chapterView = v.object({
  callId: v.id("callSessions"),
  version: v.number(),
  authorityRevision: v.number(),
  role: v.union(v.literal("remote"), v.literal("child")),
  stage: v.union(v.literal("preparing"), v.literal("ready"), v.literal("failed")),
  remotePresent: v.boolean(),
  childPresent: v.boolean(),
});

export const read = query({
  args: { callId: v.id("callSessions") },
  returns: v.union(chapterView, v.null()),
  handler: (ctx, args) => readChapterView(ctx, args.callId),
});
