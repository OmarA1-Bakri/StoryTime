import { v } from "convex/values";
import { makeFunctionReference } from "convex/server";
import { internalAction, internalMutation, mutation, query } from "./_generated/server";
import {
  checkRecordingAuthority,
  claimActivation,
  claimRevocation,
  commandChapterRecording,
  expireRecording,
  readChapterRecording,
  recoverRecordingPermissions,
  refreshRecording,
  requestRecordingActivation,
  requestRecordingRevocation,
  settleActivation,
  settleRevocation,
  type ActivationLease,
  type ChapterRecordingCommandArgs,
  type RecordingProviderOutcome,
} from "./lib/chapterRecording";

/**
 * Authorized chapter recording start/stop (development/test only).
 *
 * The caller supplies only the call ID it already knows, the opaque LiveKit participant SID of its
 * own current connection and compare-and-set versions. Role, adult, device, room, both participant
 * identities and every piece of authority are derived from the verified session and persisted
 * evidence. `read` returns `null` for anything unavailable; `command` performs one exact
 * compare-and-set command and returns the same view or `null`.
 *
 * Neither function grants media, starts egress, signs a token, provisions a room or advances a
 * chapter on its own. A successful start moves the call to ACTIVE and the chapter to
 * RECORDING_STARTING; provider activation and the four stream confirmations remain separate,
 * leased, idempotent operations. `refresh` is the internal reconciliation mutation used by
 * presence and segment changes.
 */
const view = v.object({
  callId: v.id("callSessions"),
  version: v.number(),
  authorityRevision: v.number(),
  boundaryVersion: v.number(),
  role: v.union(v.literal("remote"), v.literal("child")),
  phase: v.union(
    v.literal("off"),
    v.literal("starting"),
    v.literal("recording"),
    v.literal("degraded"),
    v.literal("recovering"),
    v.literal("stopping"),
    v.literal("stopped"),
  ),
  canPublish: v.boolean(),
  canStart: v.boolean(),
  canStop: v.boolean(),
  activeStreams: v.number(),
});

const binding = v.object({
  environment: v.union(v.literal("development"), v.literal("test")),
  callId: v.string(),
  chapterId: v.string(),
  authorityRevision: v.number(),
  chapterRoomName: v.string(),
  roomSid: v.string(),
  remoteParticipantId: v.string(),
  childParticipantId: v.string(),
  supervisorParticipantId: v.string(),
});

const lease = v.object({
  recordingId: v.id("chapterRecordings"),
  attempt: v.number(),
  requestId: v.string(),
  binding,
  remoteParticipantSid: v.string(),
  childParticipantSid: v.string(),
});

const outcome = v.union(
  v.object({ kind: v.literal("confirmed") }),
  v.object({
    kind: v.literal("failed"),
    reason: v.union(v.literal("invalid"), v.literal("conflict"), v.literal("unavailable")),
  }),
);

const settle = {
  recordingId: v.id("chapterRecordings"),
  attempt: v.number(),
  requestId: v.string(),
  outcome,
};

export const read = query({
  args: {
    callId: v.id("callSessions"),
    participantSid: v.string(),
  },
  returns: v.union(view, v.null()),
  handler: readChapterRecording,
});

export const command = mutation({
  args: {
    callId: v.id("callSessions"),
    participantSid: v.string(),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    expectedBoundaryVersion: v.number(),
    requestId: v.string(),
    command: v.union(v.literal("start"), v.literal("stop"), v.literal("help")),
  },
  returns: v.union(view, v.null()),
  handler: (ctx, args) => commandChapterRecording(ctx, args as ChapterRecordingCommandArgs),
});

export const refresh = internalMutation({
  args: { recordingId: v.id("chapterRecordings") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await refreshRecording(ctx, args.recordingId, Date.now());
    return null;
  },
});

export const expire = internalMutation({
  args: { recordingId: v.id("chapterRecordings") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await expireRecording(ctx, args.recordingId, Date.now());
    return null;
  },
});

export const recoverDue = internalMutation({
  args: {},
  returns: v.number(),
  handler: (ctx) => recoverRecordingPermissions(ctx),
});

export const claimActivationLease = internalMutation({
  args: { recordingId: v.id("chapterRecordings") },
  returns: v.union(lease, v.null()),
  handler: (ctx, args) => claimActivation(ctx, args.recordingId),
});

export const settleActivationResult = internalMutation({
  args: settle,
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await settleActivation(ctx, args);
    return null;
  },
});

export const claimRevocationLease = internalMutation({
  args: { recordingId: v.id("chapterRecordings") },
  returns: v.union(lease, v.null()),
  handler: (ctx, args) => claimRevocation(ctx, args.recordingId),
});

export const settleRevocationResult = internalMutation({
  args: settle,
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await settleRevocation(ctx, args);
    return null;
  },
});

const claimActivationRef = makeFunctionReference<
  "mutation",
  { recordingId: string },
  ActivationLease | null
>("chapterRecording:claimActivationLease");
const settleActivationRef = makeFunctionReference<
  "mutation",
  { recordingId: string; attempt: number; requestId: string; outcome: RecordingProviderOutcome },
  null
>("chapterRecording:settleActivationResult");
const claimRevocationRef = makeFunctionReference<
  "mutation",
  { recordingId: string },
  ActivationLease | null
>("chapterRecording:claimRevocationLease");
const settleRevocationRef = makeFunctionReference<
  "mutation",
  { recordingId: string; attempt: number; requestId: string; outcome: RecordingProviderOutcome },
  null
>("chapterRecording:settleRevocationResult");

/** Leased action: claim the exact persisted activation intent, call the isolated route once and
 * settle only the matching attempt. A lost response is retried idempotently, never assumed. */
export const activate = internalAction({
  args: { recordingId: v.id("chapterRecordings") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const lease = await ctx.runMutation(claimActivationRef, { recordingId: args.recordingId });
    if (!lease) return null;
    const result = await requestRecordingActivation(lease);
    await ctx.runMutation(settleActivationRef, {
      recordingId: args.recordingId,
      attempt: lease.attempt,
      requestId: lease.requestId,
      outcome: result,
    });
    return null;
  },
});

/** Leased compensation: revoke the exact current participant permissions once and settle only the
 * matching attempt. Device/room teardown remains independent evidence. */
export const revoke = internalAction({
  args: { recordingId: v.id("chapterRecordings") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const lease = await ctx.runMutation(claimRevocationRef, { recordingId: args.recordingId });
    if (!lease) return null;
    const result = await requestRecordingRevocation(lease);
    await ctx.runMutation(settleRevocationRef, {
      recordingId: args.recordingId,
      attempt: lease.attempt,
      requestId: lease.requestId,
      outcome: result,
    });
    return null;
  },
});

/** Exported for the segment authority gate's contract tests. */
export { checkRecordingAuthority };
