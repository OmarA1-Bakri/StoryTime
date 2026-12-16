import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { prepareChapterMedia } from "./lib/chapterMedia";

/**
 * Internal-only chapter media preparation.
 *
 * A trusted server caller names the exact committed handoff and the call versions it believes are
 * current. The handler derives participants from the committed handoff and the chapter room
 * from the persisted provisioning generation. It accepts only server-side call and handoff
 * references and returns preparation metadata.
 */
export const prepare = internalMutation({
  args: {
    callId: v.id("callSessions"),
    handoffId: v.id("recordingHandoffs"),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
  },
  handler: prepareChapterMedia,
});
