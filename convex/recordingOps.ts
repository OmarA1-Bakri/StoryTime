import { v } from "convex/values";
import { mutation } from "./_generated/server";
import {
  acceptRecordingNotice,
  confirmRecordingHandoff,
  refuseRecordingNotice,
} from "./lib/recordingDecisions";

const commandArgs = {
  callId: v.id("callSessions"),
  expectedCallVersion: v.number(),
  expectedAuthorityRevision: v.number(),
  requestId: v.string(),
};
/** Optional ADR-031 proof; absent preserves the trusted-claim path, supplied always verifies. */
const recentAuthProof = { recentAuthProof: v.optional(v.string()) };

// Both adults attest to the same per-chapter recording notice. The handler derives the adult and
// device from trusted auth context and rebinds the request to the canonical call and chapter.
export const accept = mutation({
  args: { ...commandArgs, noticeVersion: v.string() },
  handler: acceptRecordingNotice,
});

// A refusal is terminal for the chapter attempt: it closes the call and draft chapter without
// issuing recording authority or a child participant.
export const refuse = mutation({
  args: { ...commandArgs, noticeVersion: v.string() },
  handler: refuseRecordingNotice,
});

// The nearby supervisor confirms handoff after the separate persisted adult-lobby verification.
// This mutation commits handoff authority only. A supplied ADR-031 proof is consumed atomically
// with the handoff; an absent proof preserves the trusted-claim path.
export const confirmHandoff = mutation({
  args: { ...commandArgs, callerConfirmed: v.literal(true), ...recentAuthProof },
  handler: confirmRecordingHandoff,
});
