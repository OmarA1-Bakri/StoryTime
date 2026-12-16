import { chapterDeletionCommandSchema } from "../../packages/validators/src/chapterDeletion";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { adultLobbyRoomName } from "./adultLobby";
import { profileChapterRequestPrefix, writeChapterQuarantine } from "./chapterDeletion";
import { hasNeverAdmittedChapterRoomPrepare } from "./chapterProvisionAdmission";
import { readCompletedChapterShutdown, readStoppedChapterTeardown } from "./chapterShutdown";

type Job = Doc<"profileDeletionJobs">;
type Chapter = Doc<"chapters">;
type Call = Doc<"callSessions">;
type Admission = "pending" | "completed" | "blocked" | "conflict";
type Shutdown = "closed" | "blocked" | "conflict";

function isTime(value: number | undefined, after: number, through: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= after && value <= through;
}

function exactLease(stored: Job, input: Job, now: number) {
  return (
    stored.schemaVersion === 1 &&
    input.schemaVersion === stored.schemaVersion &&
    (stored.environment === "development" || stored.environment === "test") &&
    stored.environment === process.env.APP_ENV &&
    stored.environment === input.environment &&
    stored.familyId === input.familyId &&
    stored.profileId === input.profileId &&
    stored.requestedByUserId === input.requestedByUserId &&
    stored.deviceId === input.deviceId &&
    stored.requestId === input.requestId &&
    stored.removalRequestId === input.removalRequestId &&
    stored.createdAt === input.createdAt &&
    stored.updatedAt === input.updatedAt &&
    stored.status === "running" &&
    stored.status === input.status &&
    stored.version === input.version &&
    Number.isSafeInteger(stored.version) &&
    stored.version >= 2 &&
    stored.attempt === input.attempt &&
    Number.isSafeInteger(stored.attempt) &&
    stored.attempt >= 1 &&
    stored.notBefore === input.notBefore &&
    stored.notBefore === stored.leaseExpiresAt &&
    stored.cursor === input.cursor &&
    stored.heartbeatAt === input.heartbeatAt &&
    stored.leaseExpiresAt === input.leaseExpiresAt &&
    isTime(stored.createdAt, 0, now) &&
    isTime(stored.updatedAt, stored.createdAt, now) &&
    isTime(stored.heartbeatAt, stored.createdAt, now) &&
    isTime(stored.leaseExpiresAt, now + 1, Number.MAX_SAFE_INTEGER)
  );
}

function matchedCall(call: Call, chapter: Chapter, job: Job, now: number) {
  return (
    call.schemaVersion === 1 &&
    call.chapterId === chapter._id &&
    call.familyId === job.familyId &&
    call.profileId === job.profileId &&
    call.environment === job.environment &&
    isTime(call.createdAt, 0, job.createdAt) &&
    isTime(call.updatedAt, call.createdAt, now) &&
    Number.isSafeInteger(call.version) &&
    call.version >= 1 &&
    Number.isSafeInteger(call.authorityRevision) &&
    call.authorityRevision >= 1
  );
}

function validReceipt(receipt: { attempt: number; leaseExpiresAt?: number; heartbeatAt?: number }) {
  return (
    Number.isSafeInteger(receipt.attempt) &&
    receipt.attempt > 0 &&
    receipt.leaseExpiresAt === undefined &&
    receipt.heartbeatAt === undefined
  );
}

const recordedStatuses: ReadonlySet<Chapter["status"]> = new Set([
  "FINALIZING",
  "STOPPED",
  "COMPOSING",
  "READY",
  "RECOVERING",
  "COMPOSITION_FAILED",
  "FAILED_TERMINAL",
  "CANCELLED",
]);

async function shutdownState(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  job: Job,
  now: number,
): Promise<Shutdown> {
  if (call.open === true) return "blocked";
  if (call.open !== false || !["CANCELLED", "FAILED", "ENDED"].includes(call.status))
    return "conflict";
  if (call.adultLobby !== undefined || call.reconnect !== undefined) return "conflict";

  const [recordings, roomIntents, lobbyIntents, closures, provisions, media] = await Promise.all([
    ctx.db
      .query("chapterRecordings")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterShutdownIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("callShutdownIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("handoffClosureIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterMedia")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
  ]);
  const [recording] = recordings;
  const [room] = roomIntents;
  const [lobby] = lobbyIntents;
  const [closure] = closures;
  const [provision] = provisions;
  const [prepared] = media;
  if (
    [recordings, roomIntents, lobbyIntents, closures, provisions, media].some(
      (rows) => rows.length > 1,
    ) ||
    (recording &&
      (recording.schemaVersion !== 1 ||
        recording.chapterId !== chapter._id ||
        recording.binding.callId !== call._id ||
        recording.binding.environment !== job.environment)) ||
    (room &&
      (room.chapterId !== chapter._id ||
        room.environment !== job.environment ||
        (room.authorityLoss.reason === "profile_deletion" &&
          room.authorityLoss.profileDeletionJobId !== job._id))) ||
    (lobby &&
      (lobby.chapterId !== chapter._id ||
        (lobby.profileDeletionJobId !== undefined &&
          (lobby.profileDeletionJobId !== job._id ||
            lobby.createdAt !== job.createdAt ||
            !lobby.lobbyRoom ||
            lobby.stopRecording ||
            lobby.authorityRevision !== call.authorityRevision ||
            lobby.terminalExit !== undefined ||
            lobby.memberLoss !== undefined ||
            lobby.consentAuthorityLossId !== undefined ||
            lobby.lobbyRoom.roomName !==
              adultLobbyRoomName({
                ...call,
                authorityRevision: call.authorityRevision - (closure ? 2 : 1),
              }) ||
            !/^[A-Za-z0-9_-]{1,256}$/.test(lobby.lobbyRoom.roomSid))))) ||
    (closure && closure.chapterId !== chapter._id) ||
    (provision &&
      (provision.chapterId !== chapter._id || provision.environment !== job.environment)) ||
    (prepared &&
      (prepared.chapterId !== chapter._id ||
        prepared.environment !== job.environment ||
        prepared.familyId !== job.familyId ||
        prepared.profileId !== job.profileId))
  ) {
    return "conflict";
  }
  if (lobby) {
    if (lobby.status === "PENDING" || lobby.status === "RUNNING") return "blocked";
    if (
      lobby.status !== "COMPLETED" ||
      !validReceipt(lobby) ||
      !isTime(lobby.updatedAt, lobby.createdAt, now)
    )
      return "conflict";
  }
  if (closure) {
    if (closure.status === "PENDING" || closure.status === "RUNNING") return "blocked";
    if (
      closure.status !== "COMPLETED" ||
      !validReceipt(closure) ||
      !isTime(closure.roomAbsentConfirmedAt, closure.createdAt, now)
    )
      return "conflict";
  }
  if (room) {
    if (room.status === "PENDING" || room.status === "RUNNING") return "blocked";
    const completed = await readCompletedChapterShutdown(ctx, call._id);
    if (
      !completed ||
      !validReceipt(completed) ||
      !isTime(completed.roomAbsentConfirmedAt, completed.createdAt, now)
    )
      return "conflict";
  }
  if (recording) {
    if (call.status !== "ENDED" || !recordedStatuses.has(chapter.status)) return "conflict";
    if (recording.phase !== "stopped" || recording.revocation?.status !== "confirmed")
      return "blocked";
    return (await readStoppedChapterTeardown(ctx, call, recording, now)) ? "closed" : "conflict";
  }

  // An unfinished draft can be admitted only with the timestamp of the atomic profile fence.
  if (
    (call.status !== "CANCELLED" && call.status !== "FAILED") ||
    (chapter.status !== "CANCELLED" &&
      !(
        chapter.status === "DRAFT" &&
        call.status === "CANCELLED" &&
        call.updatedAt === job.createdAt &&
        (lobby?.profileDeletionJobId === job._id ||
          room?.authorityLoss.profileDeletionJobId === job._id)
      ))
  )
    return "conflict";

  const [segment, capture, handoffs, lock] = await Promise.all([
    ctx.db
      .query("chapterSegments")
      .withIndex("by_chapter", (q) => q.eq("chapter.chapterId", chapter._id))
      .first(),
    ctx.db
      .query("chapterCaptureIntents")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
      .first(),
    ctx.db
      .query("recordingHandoffs")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("childModeLocks")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .first(),
  ]);
  if (segment || capture || room?.recordingMayExist) return "conflict";
  if (!closure)
    return provision || prepared || room || handoffs.length || lock ? "conflict" : "closed";
  const [handoff] = handoffs;
  if (
    handoffs.length !== 1 ||
    handoff.schemaVersion !== 1 ||
    handoff.status !== "COMMITTED" ||
    !handoff.callerConfirmed ||
    handoff.chapterId !== chapter._id ||
    handoff.familyId !== chapter.familyId ||
    handoff.profileId !== chapter.profileId ||
    handoff.remoteAdultId !== call.callerAdultId ||
    handoff.nearbyAdultId !== call.recipientAdultId ||
    handoff.supervisorDeviceId !== call.recipientDeviceId ||
    handoff.consentGrantId !== call.consentGrantId ||
    handoff.consentGrantVersion !== call.consentGrantVersion ||
    closure.handoffId !== handoff._id ||
    closure.createdAt !== handoff.committedAt ||
    closure.originatingRevision !== handoff.authorityRevision ||
    closure.authorityRevision !== closure.originatingRevision + 1 ||
    closure.authorityRevision >= call.authorityRevision ||
    closure.callVersion >= call.version ||
    closure.roomName !==
      adultLobbyRoomName({ ...call, authorityRevision: handoff.authorityRevision }) ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(closure.roomSid) ||
    !provision ||
    provision.closureIntentId !== closure._id ||
    provision.handoffId !== handoff._id ||
    provision.callVersion !== closure.callVersion ||
    provision.authorityRevision !== closure.authorityRevision ||
    provision.handoffRevision !== handoff.authorityRevision ||
    provision.consentGrantVersion !== handoff.consentGrantVersion ||
    provision.supervisorIdentity !== closure.supervisorIdentity
  )
    return "conflict";
  if (room) return "closed";
  if (provision.status === "PENDING" || provision.status === "RUNNING") return "blocked";
  return provision.status === "DEAD_LETTER" &&
    !prepared &&
    hasNeverAdmittedChapterRoomPrepare(provision)
    ? "closed"
    : "conflict";
}

/** Admit only the saved chapter under the current sandbox profile deletion lease. */
export async function admitProfileChapter(
  ctx: MutationCtx,
  job: Job,
  chapter: Chapter,
  now: number,
): Promise<Admission> {
  if (!Number.isSafeInteger(now) || now < 0) return "conflict";
  const [jobs, saved, profile, family, removals] = await Promise.all([
    ctx.db
      .query("profileDeletionJobs")
      .withIndex("by_profile", (q) => q.eq("profileId", job.profileId))
      .take(2),
    ctx.db.get(chapter._id),
    ctx.db.get(job.profileId),
    ctx.db.get(job.familyId),
    ctx.db
      .query("dataRemovalRequests")
      .withIndex("by_profile_scope_status", (q) =>
        q.eq("profileId", job.profileId).eq("scope", "profile"),
      )
      .take(2),
  ]);
  const [stored] = jobs;
  const [removal] = removals;
  if (
    jobs.length !== 1 ||
    stored._id !== job._id ||
    !exactLease(stored, job, now) ||
    profile?.familyId !== job.familyId ||
    profile.status !== "archived" ||
    profile.updatedAt !== job.createdAt ||
    !family ||
    profile.ownerUserId !== family.ownerUserId ||
    removals.length !== 1 ||
    removal._id !== job.removalRequestId ||
    removal.profileId !== job.profileId ||
    removal.scope !== "profile" ||
    removal.requestedByUserId !== job.requestedByUserId ||
    removal.requestedAt !== job.createdAt ||
    removal.sessionId !== undefined ||
    removal.recordingId !== undefined ||
    (removal.status !== "requested" && removal.status !== "processing") ||
    removal.completedAt !== undefined ||
    saved?.schemaVersion !== 1 ||
    chapter.schemaVersion !== saved.schemaVersion ||
    saved.familyId !== job.familyId ||
    chapter.familyId !== saved.familyId ||
    saved.profileId !== job.profileId ||
    chapter.profileId !== saved.profileId ||
    chapter.status !== saved.status ||
    chapter.version !== saved.version ||
    chapter.createdAt !== saved.createdAt ||
    chapter.updatedAt !== saved.updatedAt ||
    !isTime(saved.createdAt, 0, job.createdAt) ||
    !isTime(saved.updatedAt, saved.createdAt, now) ||
    !Number.isSafeInteger(saved.version) ||
    saved.version < 1
  ) {
    return "conflict";
  }

  const [requests, calls] = await Promise.all([
    ctx.db
      .query("chapterDeletionRequests")
      .withIndex("by_chapter", (q) => q.eq("chapterId", saved._id))
      .take(2),
    ctx.db
      .query("callSessions")
      .withIndex("by_chapter", (q) => q.eq("chapterId", saved._id))
      .take(2),
  ]);
  if (requests.length > 1 || calls.length > 1) return "conflict";
  const [request] = requests;
  const [call] = calls;
  // Keep the ID compatible with chapter restore ledgers while reserving it from public commands.
  const internalKey = `${profileChapterRequestPrefix}${saved._id}`;
  const key = request?.requestId ?? internalKey;
  const owner = request?.requestedByUserId ?? job.requestedByUserId;
  const keyMatches = await ctx.db
    .query("chapterDeletionRequests")
    .withIndex("by_requester_request", (q) => q.eq("requestedByUserId", owner).eq("requestId", key))
    .take(2);
  if (request) {
    if (
      keyMatches.length !== 1 ||
      keyMatches[0]._id !== request._id ||
      request.schemaVersion !== 1 ||
      request.chapterId !== saved._id ||
      request.familyId !== job.familyId ||
      request.profileId !== job.profileId ||
      request.environment !== job.environment ||
      !Number.isSafeInteger(request.version) ||
      request.version < 1 ||
      !isTime(request.createdAt, saved.createdAt, now) ||
      !isTime(request.updatedAt, request.createdAt, now) ||
      (key.startsWith(profileChapterRequestPrefix)
        ? key !== internalKey ||
          owner !== job.requestedByUserId ||
          request.createdAt < job.createdAt
        : !chapterDeletionCommandSchema.safeParse({ chapterId: saved._id, requestId: key }).success)
    )
      return "conflict";
    if (request.status === "completed") {
      if (
        saved.status !== "DELETED" ||
        saved.updatedAt !== request.updatedAt ||
        saved.firstReplayReportedAt !== undefined ||
        saved.deliveryUsage !== undefined ||
        request.version < 2 ||
        call
      )
        return "conflict";
      const [originalCall, progress] = await Promise.all([
        ctx.db.get(request.callId),
        ctx.db
          .query("chapterPurgeProgress")
          .withIndex("by_deletion", (q) => q.eq("deletionId", request._id))
          .first(),
      ]);
      return originalCall || progress ? "conflict" : "completed";
    }
    return (request.status === "quarantined" ||
      request.status === "purging" ||
      request.status === "partial") &&
      saved.status === "DELETING" &&
      call?._id === request.callId &&
      matchedCall(call, saved, job, now)
      ? "pending"
      : "conflict";
  }
  if (
    keyMatches.length ||
    !call ||
    !matchedCall(call, saved, job, now) ||
    saved.status === "DELETING" ||
    saved.status === "DELETED" ||
    saved.version > Number.MAX_SAFE_INTEGER - 3
  )
    return "conflict";
  const shutdown = await shutdownState(ctx, call, saved, job, now);
  if (shutdown !== "closed") return shutdown;

  await writeChapterQuarantine(ctx, saved, call, job.requestedByUserId, internalKey, now);
  return "pending";
}
