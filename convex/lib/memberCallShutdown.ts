import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { cancelCallPrompts } from "./callNotificationJobs";
import {
  matchesMemberLoss,
  memberWasParticipant,
  scheduleMemberLobbyShutdown,
} from "./callShutdown";
import { profileDeletionPending } from "./calls";
import { hasChapterDeletion, releaseChapterCredit } from "./chapterCredits";
import { fenceChapterRoomPrepare } from "./chapterProvisionAdmission";
import { stopRecordingForBlockedCall } from "./chapterRecording";
import {
  enqueueResolvedChapterShutdown,
  resolveChapterRoomShutdownBinding,
  type ChapterRoomShutdownBinding,
} from "./chapterShutdown";

type Call = Doc<"callSessions">;
type MemberLoss = {
  familyId: Id<"families">;
  profileId: Id<"profiles">;
  memberUserId: Id<"users">;
  assignmentId: Id<"familyProfileAssignments">;
  actorUserId: Id<"users">;
  now: number;
};

const maxOpenCalls = 8;
const maxAcceptances = 16;

function matchesRecording(
  call: Call,
  recording: Doc<"chapterRecordings">,
  room: ChapterRoomShutdownBinding,
) {
  const binding = recording.binding;
  return (
    recording.chapterId === call.chapterId &&
    binding.callId === call._id &&
    binding.chapterId === call.chapterId &&
    binding.environment === call.environment &&
    binding.authorityRevision === room.handoffRevision &&
    binding.chapterRoomName === room.chapterRoomName &&
    binding.roomSid === room.roomSid &&
    binding.remoteParticipantId === room.remoteParticipantId &&
    binding.childParticipantId === room.childParticipantId &&
    binding.supervisorParticipantId === room.supervisorParticipantId
  );
}

/** Part of the owner transaction, after revoking the exact profile assignment. */
export async function endCallsForMemberLoss(ctx: MutationCtx, loss: MemberLoss): Promise<void> {
  const { familyId, profileId, assignmentId, memberUserId, actorUserId, now } = loss;
  const evidence = { assignmentId, memberUserId, actorUserId, revokedAt: now };
  const family = await ctx.db.get(familyId);
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    family?.ownerUserId !== actorUserId ||
    !(await matchesMemberLoss(ctx, loss, evidence))
  )
    throw new Error("member_loss_assignment_binding_invalid");

  const calls = await ctx.db
    .query("callSessions")
    .withIndex("by_family_profile_open", (q) =>
      q.eq("familyId", familyId).eq("profileId", profileId).eq("open", true),
    )
    .take(maxOpenCalls + 1);
  if (calls.length > maxOpenCalls) throw new Error("member_loss_call_limit");

  for (const call of calls) {
    if (!memberWasParticipant(call, evidence)) continue;
    const [chapter, recordings, provisions, acceptances, notifications] = await Promise.all([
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
        .take(maxAcceptances + 1),
      ctx.db
        .query("callNotificationIntents")
        .withIndex("by_call", (q) => q.eq("callId", call._id))
        .take(2),
    ]);
    if (
      chapter?.familyId !== familyId ||
      chapter.profileId !== profileId ||
      recordings.length > 1 ||
      provisions.length > 1 ||
      acceptances.length > maxAcceptances ||
      notifications.length > 1 ||
      call.callerAdultId === call.recipientAdultId ||
      (call.environment !== "development" && call.environment !== "test") ||
      call.environment !== process.env.APP_ENV ||
      !Number.isSafeInteger(call.version + 1) ||
      !Number.isSafeInteger(call.authorityRevision + 1)
    )
      throw new Error("member_loss_call_binding_invalid");

    const [recording] = recordings;
    const [provision] = provisions;
    const [notification] = notifications;
    const active = call.status === "ACTIVE" || call.status === "RECONNECTING";
    const alreadyEnding = call.status === "ENDING";
    if (
      (active && !recording) ||
      (!active &&
        !alreadyEnding &&
        (recording ||
          ![
            "CREATED",
            "NOTIFYING",
            "RINGING",
            "ACCEPTED",
            "JOINING",
            "ADULT_LOBBY",
            "ADULT_VERIFIED",
            "HANDOFF_CONFIRMED",
          ].includes(call.status))) ||
      (alreadyEnding && call.adultLobby) ||
      (provision &&
        (provision.chapterId !== chapter._id || provision.environment !== call.environment)) ||
      (notification && notification.recipientAdultId !== call.recipientAdultId) ||
      acceptances.some(
        (acceptance) =>
          acceptance.chapterId !== chapter._id ||
          acceptance.familyId !== familyId ||
          acceptance.profileId !== profileId ||
          (acceptance.role === "remote"
            ? acceptance.adultId !== call.callerAdultId ||
              acceptance.deviceId !== call.callerDeviceId
            : acceptance.adultId !== call.recipientAdultId ||
              acceptance.deviceId !== call.recipientDeviceId),
      )
    )
      throw new Error("member_loss_effect_binding_invalid");

    const room = await resolveChapterRoomShutdownBinding(ctx, call);
    if (
      (recording && (!room || !matchesRecording(call, recording, room.binding))) ||
      (provision?.status === "COMPLETED" && !room)
    )
      throw new Error("member_loss_room_binding_invalid");

    const deleting =
      (await hasChapterDeletion(ctx, call, actorUserId)) ||
      (await profileDeletionPending(ctx, profileId)) ||
      chapter.status === "DELETING" ||
      chapter.status === "DELETED";
    if (!deleting && !recording && !alreadyEnding && chapter.status !== "DRAFT") {
      throw new Error("member_loss_chapter_state_invalid");
    }
    const status = recording || alreadyEnding ? "ENDING" : "CANCELLED";
    const version = call.version + (alreadyEnding ? 0 : 1);
    const authorityRevision = call.authorityRevision + (alreadyEnding ? 0 : 1);
    if (room) {
      await enqueueResolvedChapterShutdown(
        ctx,
        room,
        "membership",
        { memberLoss: evidence },
        version,
        authorityRevision,
        now,
      );
    }
    if (provision && provision.status !== "COMPLETED") {
      await fenceChapterRoomPrepare(ctx, provision, now);
    }
    await scheduleMemberLobbyShutdown(ctx, call, evidence, Boolean(recording));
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
      await ctx.db.patch(acceptance._id, {
        status: "INVALIDATED",
        version: acceptance.version + 1,
        invalidatedAt: now,
        updatedAt: now,
      });
    }
    if (!alreadyEnding) {
      await ctx.db.patch(call._id, {
        status,
        open: status === "ENDING",
        version,
        authorityRevision,
        adultLobby: undefined,
        reconnect: undefined,
        updatedAt: now,
      });
    }
    if (
      !deleting &&
      (status === "CANCELLED" ||
        (recording && chapter.status !== "FINALIZING" && chapter.status !== "RECOVERING"))
    ) {
      await ctx.db.patch(chapter._id, {
        status: status === "CANCELLED" ? "CANCELLED" : "FINALIZING",
        version: chapter.version + 1,
        updatedAt: now,
      });
    }
    if (recording) {
      await stopRecordingForBlockedCall(ctx, call, recording, now, actorUserId);
    } else if (!deleting && status === "CANCELLED") {
      const reservation = await ctx.db
        .query("chapterCreditLedger")
        .withIndex("by_operation_key", (q) => q.eq("operationKey", `reserve:${chapter._id}`))
        .take(2);
      const closedCall: Call = { ...call, status, open: false, version, authorityRevision };
      if (
        reservation.length > 1 ||
        (reservation.length === 1 && !(await releaseChapterCredit(ctx, closedCall, now)))
      ) {
        throw new Error("member_loss_credit_release_denied");
      }
    }
  }
}
