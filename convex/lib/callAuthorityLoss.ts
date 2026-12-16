import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { hasCanonicalLobby, scheduleCallShutdown } from "./callShutdown";
import { enqueueChapterShutdownForCall } from "./chapterShutdown";

const refreshRecording = makeFunctionReference<
  "mutation",
  { recordingId: Id<"chapterRecordings"> }
>("chapterRecording:refresh");

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type GrantBinding = {
  familyId: Id<"families">;
  profileId: Id<"profiles">;
  grantId: Id<"consentGrants">;
  version: number;
};

function closingStatus(call: Call, captureMayExist: boolean) {
  switch (call.status) {
    case "CREATED":
    case "NOTIFYING":
    case "RINGING":
    case "ACCEPTED":
      return call.adultLobby || captureMayExist ? "ENDING" : "CANCELLED";
    case "JOINING":
    case "ADULT_LOBBY":
    case "ADULT_VERIFIED":
    case "HANDOFF_CONFIRMED":
    case "ACTIVE":
    case "RECONNECTING":
    case "ENDING":
      return "ENDING";
    case "ENDED":
    case "DECLINED":
    case "MISSED":
    case "CANCELLED":
    case "EXPIRED":
    case "FAILED":
      return null;
  }
}

function chapterShutdownPlan(status: Chapter["status"] | undefined) {
  switch (status) {
    case "DRAFT":
      return { status: "CANCELLED", captureMayExist: false } as const;
    case "RECORDING_STARTING":
    case "SETUP_IN_PROGRESS":
    case "SEED_LOCKED":
    case "STORY_ACTIVE":
    case "CHECKPOINT":
    case "ENDING":
    case "PAUSING":
      return { status: "FINALIZING", captureMayExist: true } as const;
    case "FINALIZING":
    case "RECOVERING":
      return { captureMayExist: true } as const;
    default:
      return { captureMayExist: false } as const;
  }
}

async function profileDeletionPending(ctx: MutationCtx, profileId: Id<"profiles">) {
  const requests = await Promise.all(
    (["requested", "processing"] as const).map((status) =>
      ctx.db
        .query("dataRemovalRequests")
        .withIndex("by_profile_status", (q) => q.eq("profileId", profileId).eq("status", status))
        .first(),
    ),
  );
  return requests.some(Boolean);
}

/** Runs in the grant transition. Only provider confirmation can finish an ENDING call. */
export async function endCallsForConsentLoss(
  ctx: MutationCtx,
  binding: GrantBinding,
  lossId: Id<"consentAuthorityLosses">,
  timestamp: number,
) {
  const { familyId, profileId, grantId, version } = binding;
  const calls = await ctx.db
    .query("callSessions")
    .withIndex("by_profile_consent_open", (q) =>
      q
        .eq("familyId", familyId)
        .eq("profileId", profileId)
        .eq("consentGrantId", grantId)
        .eq("consentGrantVersion", version)
        .eq("open", true),
    )
    .collect();
  if (!calls.length) return;
  const deletionPending = await profileDeletionPending(ctx, profileId);

  for (const call of calls) {
    const chapter = await ctx.db.get(call.chapterId);
    const boundChapter = chapter?.familyId === familyId && chapter.profileId === profileId;
    const shutdown = chapterShutdownPlan(boundChapter ? chapter.status : undefined);
    const stopRecording =
      shutdown.captureMayExist || call.status === "ACTIVE" || call.status === "RECONNECTING";
    const status = closingStatus(call, stopRecording);
    if (!status) continue;

    const authorityRevision = call.authorityRevision + 1;
    // A completed verified chapter room is not repaired by lobby cleanup. The blocking consent
    // transition and its exact room teardown intent commit in this same mutation. Incomplete
    // provisioning is left to its own fenced discard path.
    await enqueueChapterShutdownForCall(
      ctx,
      call,
      "consent",
      { consentAuthorityLossId: lossId },
      call.version + 1,
      authorityRevision,
      timestamp,
    );
    const intents = await ctx.db
      .query("callNotificationIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .collect();
    for (const intent of intents) {
      if (intent.status === "CLOSED" && !intent.deliveredDeviceIds.length) continue;
      await ctx.db.patch(intent._id, {
        status: "CLOSED",
        deliveredDeviceIds: [],
        updatedAt: timestamp,
      });
    }
    const acceptances = await ctx.db
      .query("recordingAcceptances")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .collect();
    for (const acceptance of acceptances) {
      if (acceptance.status !== "ACCEPTED") continue;
      await ctx.db.patch(acceptance._id, {
        status: "INVALIDATED",
        version: acceptance.version + 1,
        invalidatedAt: timestamp,
        updatedAt: timestamp,
      });
    }
    if (boundChapter && !deletionPending && "status" in shutdown) {
      await ctx.db.patch(chapter._id, {
        status: shutdown.status,
        version: chapter.version + 1,
        updatedAt: timestamp,
      });
    }
    if (status === "ENDING") {
      const lobby = call.adultLobby;
      const validLobby = !lobby || hasCanonicalLobby(call, lobby);
      const intentId = await ctx.db.insert("callShutdownIntents", {
        callId: call._id,
        chapterId: call.chapterId,
        consentAuthorityLossId: lossId,
        authorityRevision,
        lobbyRoom: lobby && { roomName: lobby.roomName, roomSid: lobby.roomSid },
        stopRecording,
        status: validLobby ? "PENDING" : "DEAD_LETTER",
        attempt: 0,
        notBefore: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      if (validLobby) await scheduleCallShutdown(ctx, intentId, timestamp);
    }
    await ctx.db.patch(call._id, {
      status,
      open: status === "ENDING",
      version: call.version + 1,
      authorityRevision,
      adultLobby: undefined,
      updatedAt: timestamp,
    });
    // The recording owner performs the segment stop and provider permission revocation in a
    // separate mutation. Scheduling here keeps this transaction focused on blocking call/chapter
    // authority while still guaranteeing that a live recording is driven to STOPPING.
    const recordings = await ctx.db
      .query("chapterRecordings")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2);
    if (recordings.length === 1) {
      await ctx.scheduler.runAt(timestamp, refreshRecording, {
        recordingId: recordings[0]._id,
      });
    }
  }
}
