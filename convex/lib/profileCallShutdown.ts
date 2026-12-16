import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { cancelCallPrompts } from "./callNotificationJobs";
import { scheduleProfileLobbyShutdown } from "./callShutdown";
import { releaseProfileCancellationCredit } from "./chapterCredits";
import { fenceChapterRoomPrepare } from "./chapterProvisionAdmission";
import { stopRecordingForBlockedCall } from "./chapterRecording";
import {
  enqueueResolvedChapterShutdown,
  resolveChapterRoomShutdownBinding,
  type ChapterRoomShutdownBinding,
} from "./chapterShutdown";
import { matchesProfileDeletion } from "./profileDeletionBinding";

type Call = Doc<"callSessions">;
type ProfileJob = Doc<"profileDeletionJobs">;

const preactive: ReadonlySet<Call["status"]> = new Set([
  "CREATED",
  "NOTIFYING",
  "RINGING",
  "ACCEPTED",
  "JOINING",
  "ADULT_LOBBY",
  "ADULT_VERIFIED",
  "HANDOFF_CONFIRMED",
]);
const liveChapter: ReadonlySet<Doc<"chapters">["status"]> = new Set([
  "RECORDING_STARTING",
  "SETUP_IN_PROGRESS",
  "SEED_LOCKED",
  "STORY_ACTIVE",
  "CHECKPOINT",
  "ENDING",
  "PAUSING",
]);

function matchesRecording(recording: Doc<"chapterRecordings">, room: ChapterRoomShutdownBinding) {
  const binding = recording.binding;
  return (
    recording.callId === room.callId &&
    recording.chapterId === room.chapterId &&
    binding.callId === room.callId &&
    binding.chapterId === room.chapterId &&
    binding.environment === room.environment &&
    binding.authorityRevision === room.handoffRevision &&
    binding.chapterRoomName === room.chapterRoomName &&
    binding.roomSid === room.roomSid &&
    binding.remoteParticipantId === room.remoteParticipantId &&
    binding.childParticipantId === room.childParticipantId &&
    binding.supervisorParticipantId === room.supervisorParticipantId
  );
}

/** Fence the affected call within the mutation that archives the profile and creates the job. */
export async function shutdownProfileCalls(
  ctx: MutationCtx,
  job: ProfileJob,
  now: number,
): Promise<void> {
  const [stored, profile, family, removal, calls] = await Promise.all([
    ctx.db.get(job._id),
    ctx.db.get(job.profileId),
    ctx.db.get(job.familyId),
    ctx.db.get(job.removalRequestId),
    ctx.db
      .query("callSessions")
      .withIndex("by_family_profile_open", (q) =>
        q.eq("familyId", job.familyId).eq("profileId", job.profileId).eq("open", true),
      )
      .take(2),
  ]);
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    stored?.schemaVersion !== 1 ||
    stored.environment !== job.environment ||
    (job.environment !== "test" && job.environment !== "development") ||
    job.environment !== process.env.APP_ENV ||
    stored.familyId !== job.familyId ||
    stored.profileId !== job.profileId ||
    stored.removalRequestId !== job.removalRequestId ||
    stored.requestedByUserId !== job.requestedByUserId ||
    stored.requestId !== job.requestId ||
    stored.deviceId !== job.deviceId ||
    stored.createdAt !== now ||
    stored.updatedAt !== now ||
    stored.status !== "queued" ||
    stored.version !== 1 ||
    stored.attempt !== 0 ||
    profile?.familyId !== job.familyId ||
    profile.ownerUserId !== family?.ownerUserId ||
    profile.status !== "archived" ||
    profile.updatedAt !== now ||
    removal?.scope !== "profile" ||
    removal.profileId !== job.profileId ||
    removal.requestedByUserId !== job.requestedByUserId ||
    removal.requestedAt !== now ||
    removal.sessionId !== undefined ||
    removal.recordingId !== undefined ||
    removal.status !== "requested" ||
    calls.length > 1
  ) {
    throw new Error("profile_deletion_call_binding_invalid");
  }

  const [call] = calls;
  if (!call) return;
  if (!(await matchesProfileDeletion(ctx, call, job._id, now))) {
    throw new Error("profile_deletion_call_binding_invalid");
  }

  const [chapter, recordings, provisions, acceptances, notifications, room] = await Promise.all([
    ctx.db.get(call.chapterId),
    ctx.db
      .query("chapterRecordings")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("recordingAcceptances")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(17),
    ctx.db
      .query("callNotificationIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    resolveChapterRoomShutdownBinding(ctx, call),
  ]);

  const [recording] = recordings;
  const [provision] = provisions;
  const [notification] = notifications;
  const active = call.status === "ACTIVE" || call.status === "RECONNECTING";
  const alreadyEnding = call.status === "ENDING";
  const version = call.version + 1;
  const authorityRevision = call.authorityRevision + 1;
  if (
    chapter?.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    call.callerAdultId === call.recipientAdultId ||
    !Number.isSafeInteger(version) ||
    !Number.isSafeInteger(authorityRevision) ||
    recordings.length > 1 ||
    provisions.length > 1 ||
    notifications.length > 1 ||
    acceptances.length > 16 ||
    (active && !recording) ||
    (active &&
      !liveChapter.has(chapter.status) &&
      !["FINALIZING", "RECOVERING", "DELETING", "DELETED"].includes(chapter.status)) ||
    (alreadyEnding && call.adultLobby !== undefined) ||
    (!active && !alreadyEnding && (recording || !preactive.has(call.status))) ||
    (!recording && !alreadyEnding && chapter.status !== "DRAFT") ||
    (recording && (!room || !matchesRecording(recording, room.binding))) ||
    (provision &&
      (provision.chapterId !== chapter._id ||
        provision.environment !== call.environment ||
        (provision.status === "COMPLETED" && !room))) ||
    (notification && notification.recipientAdultId !== call.recipientAdultId) ||
    acceptances.some(
      (acceptance) =>
        acceptance.chapterId !== chapter._id ||
        acceptance.familyId !== call.familyId ||
        acceptance.profileId !== call.profileId ||
        (acceptance.role === "remote"
          ? acceptance.adultId !== call.callerAdultId || acceptance.deviceId !== call.callerDeviceId
          : acceptance.adultId !== call.recipientAdultId ||
            acceptance.deviceId !== call.recipientDeviceId),
    )
  ) {
    throw new Error("profile_deletion_call_effect_binding_invalid");
  }

  if (!alreadyEnding) {
    await scheduleProfileLobbyShutdown(ctx, call, job._id, now);
    await ctx.db.patch(call._id, {
      status: recording ? "ENDING" : "CANCELLED",
      open: Boolean(recording),
      version,
      authorityRevision,
      adultLobby: undefined,
      reconnect: undefined,
      updatedAt: now,
    });
    if (room) {
      await enqueueResolvedChapterShutdown(
        ctx,
        room,
        "profile_deletion",
        { profileDeletionJobId: job._id },
        version,
        authorityRevision,
        now,
      );
    }
  }

  if (provision && provision.status !== "COMPLETED") {
    await fenceChapterRoomPrepare(ctx, provision, now);
  }
  if (
    notification &&
    (notification.status !== "CLOSED" || notification.deliveredDeviceIds.length)
  ) {
    await ctx.db.patch(notification._id, {
      status: "CLOSED",
      deliveredDeviceIds: [],
      updatedAt: now,
    });
  }
  await cancelCallPrompts(ctx, call._id, now);
  for (const acceptance of acceptances) {
    if (acceptance.status !== "ACCEPTED") continue;
    if (!Number.isSafeInteger(acceptance.version + 1)) {
      throw new Error("profile_deletion_call_effect_binding_invalid");
    }
    await ctx.db.patch(acceptance._id, {
      status: "INVALIDATED",
      version: acceptance.version + 1,
      invalidatedAt: now,
      updatedAt: now,
    });
  }

  if (recording) {
    if (liveChapter.has(chapter.status)) {
      await ctx.db.patch(chapter._id, {
        status: "FINALIZING",
        version: chapter.version + 1,
        updatedAt: now,
      });
    }
    await stopRecordingForBlockedCall(ctx, call, recording, now);
  } else if (!alreadyEnding) {
    await ctx.db.patch(chapter._id, {
      status: "CANCELLED",
      version: chapter.version + 1,
      updatedAt: now,
    });
    const [ledgerEntry, keyedReservations] = await Promise.all([
      ctx.db
        .query("chapterCreditLedger")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
        .first(),
      ctx.db
        .query("chapterCreditLedger")
        .withIndex("by_operation_key", (q) => q.eq("operationKey", `reserve:${chapter._id}`))
        .take(2),
    ]);
    if (ledgerEntry || keyedReservations.length) {
      const closed = await ctx.db.get(call._id);
      if (
        keyedReservations.length !== 1 ||
        keyedReservations[0].chapterId !== chapter._id ||
        !closed ||
        !(await releaseProfileCancellationCredit(ctx, closed, stored, now))
      ) {
        throw new Error("profile_deletion_call_credit_release_denied");
      }
    }
  }
}
