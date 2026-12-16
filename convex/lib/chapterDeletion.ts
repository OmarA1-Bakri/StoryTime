import { ConvexError } from "convex/values";
import {
  chapterDeletionCommandSchema,
  type ChapterDeletionStatus,
} from "../../packages/validators/src/chapterDeletion";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { closeTimedRecording } from "./chapterRecording";
import { optionalAdultSession, scopeAuthority } from "./chapterVault";
import { DomainError } from "./errors";
import { requireRecentAuthentication } from "./recentAuth";

type Context = MutationCtx | QueryCtx;
type Chapter = Doc<"chapters">;
type Call = Doc<"callSessions">;
type Request = Doc<"chapterDeletionRequests">;
type DeletionCommand = { chapterId: Id<"chapters">; requestId: string; recentAuthProof: string };
export const profileChapterRequestPrefix = "profile_chapter_";
type ErrorCode =
  | "chapter_deletion_denied"
  | "chapter_deletion_request_invalid"
  | "chapter_deletion_request_conflict"
  | "chapter_deletion_call_unavailable"
  | "recent_authentication_required";

function fail(code: ErrorCode): never {
  throw new ConvexError({ code });
}

function requestsForChapter(ctx: Context, chapterId: Id<"chapters">) {
  return ctx.db
    .query("chapterDeletionRequests")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
    .take(2);
}

function statusOf(request: Pick<Request, "status" | "updatedAt">): ChapterDeletionStatus {
  return { status: request.status, updatedAt: request.updatedAt };
}

export async function readChapterDeletionStatus(ctx: QueryCtx, chapterId: Id<"chapters">) {
  const session = await optionalAdultSession(ctx);
  if (!session) return null;
  const requests = await requestsForChapter(ctx, chapterId);
  const request = requests[0];
  if (requests.length !== 1 || request.environment !== session.environment) return null;
  const authority = await scopeAuthority(ctx, session, request, "vault:view");
  return authority ? statusOf(request) : null;
}

async function chapterCall(ctx: MutationCtx, chapter: Chapter, environment: Call["environment"]) {
  const calls = await ctx.db
    .query("callSessions")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  const call = calls[0];
  if (
    calls.length !== 1 ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId
  ) {
    fail("chapter_deletion_denied");
  }
  return call;
}

async function stopCapture(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  now: number,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
) {
  if (!call.open) {
    if (call.status !== "ENDED" && call.status !== "CANCELLED" && call.status !== "FAILED") {
      fail("chapter_deletion_call_unavailable");
    }
    return chapter;
  }
  if (call.status === "ENDING") return chapter;
  if (call.status !== "ACTIVE" && call.status !== "RECONNECTING") {
    fail("chapter_deletion_call_unavailable");
  }
  const recordings = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  const recording = recordings[0];
  if (
    recordings.length !== 1 ||
    recording.chapterId !== chapter._id ||
    recording.binding.callId !== call._id ||
    recording.binding.chapterId !== chapter._id ||
    recording.binding.environment !== call.environment ||
    recording.phase === "stopping" ||
    recording.phase === "stopped"
  ) {
    fail("chapter_deletion_call_unavailable");
  }
  const closed = await closeTimedRecording(ctx, call, chapter, recording, now, "ENDING", {
    adultId,
    deviceId,
  });
  return closed.chapter;
}

export async function quarantineChapter(
  ctx: MutationCtx,
  { chapterId, requestId, recentAuthProof }: DeletionCommand,
  now: number,
): Promise<ChapterDeletionStatus> {
  const payload = { chapterId, requestId };
  if (
    !chapterDeletionCommandSchema.safeParse(payload).success ||
    requestId.startsWith(profileChapterRequestPrefix)
  ) {
    fail("chapter_deletion_request_invalid");
  }
  const session = await optionalAdultSession(ctx);
  if (!session) fail("chapter_deletion_denied");
  const [chapter, requests] = await Promise.all([
    ctx.db.get(chapterId),
    requestsForChapter(ctx, chapterId),
  ]);
  const request = requests[0];
  const target = request ?? chapter;
  if (
    !target ||
    requests.length > 1 ||
    (request && request.environment !== session.environment) ||
    (request &&
      chapter &&
      (request.familyId !== chapter.familyId || request.profileId !== chapter.profileId)) ||
    !(await scopeAuthority(ctx, session, target, "vault:view"))
  ) {
    fail("chapter_deletion_denied");
  }

  const previous = await ctx.db
    .query("chapterDeletionRequests")
    .withIndex("by_requester_request", (q) =>
      q.eq("requestedByUserId", session.adult._id).eq("requestId", requestId),
    )
    .take(2);
  if (previous.length > 1 || (previous[0] && previous[0]._id !== request?._id)) {
    fail("chapter_deletion_request_conflict");
  }
  // The authorized requester can recover the result even if the single-use proof expired.
  if (request && previous[0]) return statusOf(request);

  if (typeof recentAuthProof !== "string" || recentAuthProof.length === 0) {
    fail("recent_authentication_required");
  }
  try {
    await requireRecentAuthentication(ctx, now, {
      action: "chapterDeletion:requestChapterDeletion",
      payload,
      proof: recentAuthProof,
    });
  } catch (error) {
    if (error instanceof DomainError && error.code === "recent_authentication_required") {
      fail("recent_authentication_required");
    }
    throw error;
  }
  if (!(await scopeAuthority(ctx, session, target, "chapters:delete_request", true))) {
    fail("chapter_deletion_denied");
  }
  if (request) return statusOf(request);
  if (
    !chapter ||
    chapter.schemaVersion !== 1 ||
    chapter.status === "DRAFT" ||
    chapter.status === "DELETING" ||
    chapter.status === "DELETED" ||
    !Number.isSafeInteger(chapter.version) ||
    chapter.version < 1 ||
    chapter.version > Number.MAX_SAFE_INTEGER - 3
  ) {
    fail("chapter_deletion_denied");
  }
  const call = await chapterCall(ctx, chapter, session.environment);
  const stopped = await stopCapture(ctx, call, chapter, now, session.adult._id, session.device._id);
  return writeChapterQuarantine(ctx, stopped, call, session.adult._id, requestId, now);
}

/** Persist quarantine after the caller has verified its authority and the capture boundary. */
export async function writeChapterQuarantine(
  ctx: MutationCtx,
  chapter: Chapter,
  call: Call,
  requestedByUserId: Id<"users">,
  requestId: string,
  now: number,
): Promise<ChapterDeletionStatus> {
  const chapterId = chapter._id;
  const requestStatus = { status: "quarantined", updatedAt: now } as const;
  await ctx.db.insert("chapterDeletionRequests", {
    schemaVersion: 1,
    chapterId,
    callId: call._id,
    familyId: chapter.familyId,
    profileId: chapter.profileId,
    environment: call.environment,
    requestedByUserId,
    requestId,
    version: 1,
    createdAt: now,
    ...requestStatus,
  });
  await ctx.db.patch(chapterId, {
    status: "DELETING",
    version: chapter.version + 1,
    updatedAt: now,
  });
  await ctx.db.insert("auditLogs", {
    actorUserId: requestedByUserId,
    action: "chapter.deletion.quarantined",
    targetType: "chapter",
    targetId: chapterId,
    createdAt: now,
  });
  return requestStatus;
}
