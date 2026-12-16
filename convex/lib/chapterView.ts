import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { hasCanonicalLobby } from "./callShutdown";
import { allowedChapterStatuses } from "./calls";
import { requireChapterActingDevice } from "./childMode";
import {
  chapterPresenceReadLimit,
  closureReferencesMatch,
  committedHandoffMatches,
  hasCurrentChapterAuthority,
  lobbyParticipantsMatch,
  resolveCompletedChapterRoom,
  resolveRecordedChapterRoom,
  type ChapterRole,
  type CompletedChapterRoom,
} from "./chapterPresence";
import { DomainError } from "./errors";

/**
 * Read-only chapter pre-entry projection.
 *
 * The query resolves the authenticated adult and trusted device from the verified session; the only
 * caller-supplied value is the call ID. Only the original caller's device (role `remote`) and the
 * already-claimed nearby device (role `child`) may read it. The stage is derived from persisted,
 * provider-backed lifecycle evidence:
 *
 * - `preparing` while the exact adult-lobby closure or the chapter-room provisioning is still in
 *   flight;
 * - `ready` only once the adult lobby is provider-confirmed absent, exactly one PREPARED chapter
 *   media binding and one COMPLETED `verify` provisioning intent name the same exact room and SID,
 *   and current family/consent/device/entitlement/chapter authority still holds;
 * - `failed` only for a terminal failure of that provisioning chain (dead-lettered closure or
 *   provisioning, or a completed closure with no durable provisioning intent).
 *
 * `ready` means the participant may request the separately authorized, join-only restricted chapter
 * token. It is not a token, grant, recording acceptance or chapter advance; the token boundary
 * revalidates capture consent, both acceptances and the recording notice and may still deny.
 *
 * Presence counts only provider event evidence for the same exact room incarnation and current call
 * version. A missing lobby element, stale/duplicated evidence or lost current authority returns
 * `null`; nothing is repaired or created here.
 */

type Call = Doc<"callSessions">;
type Handoff = Doc<"recordingHandoffs">;
type Closure = Doc<"handoffClosureIntents">;
type Provision = Doc<"chapterProvisionIntents">;

export type ChapterViewStage = "preparing" | "ready" | "failed";

export type ChapterView = {
  callId: Id<"callSessions">;
  version: number;
  authorityRevision: number;
  role: ChapterRole;
  stage: ChapterViewStage;
  remotePresent: boolean;
  childPresent: boolean;
};

type Presence = { remotePresent: boolean; childPresent: boolean };
const absent: Presence = { remotePresent: false, childPresent: false };

function participantRole(call: Call, device: Doc<"trustedDevices">): ChapterRole | null {
  if (call.callerAdultId === call.recipientAdultId) return null;
  if (!call.recipientDeviceId || call.callerDeviceId === call.recipientDeviceId) return null;
  if (device._id === call.callerDeviceId && device.adultUserId === call.callerAdultId) {
    return "remote";
  }
  if (device._id === call.recipientDeviceId && device.adultUserId === call.recipientAdultId) {
    return "child";
  }
  return null;
}

/**
 * The closure must still reference the exact call, handoff and closed lobby, and its status must be
 * one the pre-entry projection understands. A completed closure additionally needs a sane
 * provider-confirmed departure time.
 */
function closureState(closure: Closure, timestamp: number): ChapterViewStage | null {
  const departedAt = closure.roomAbsentConfirmedAt;
  if (closure.status === "DEAD_LETTER") return "failed";
  if (closure.status === "PENDING" || closure.status === "RUNNING") return "preparing";
  if (
    closure.status !== "COMPLETED" ||
    typeof departedAt !== "number" ||
    !Number.isSafeInteger(departedAt) ||
    departedAt < closure.createdAt ||
    departedAt > timestamp
  ) {
    return null;
  }
  return "ready";
}

/**
 * Reads the provider-backed presence rows for the verified room. Every row must name this exact
 * room, SID, call version and authority revision and the correct role identity; an ambiguous or
 * corrupt row fails the whole read closed instead of showing a partial presence.
 */
async function readPresence(ctx: QueryCtx, room: CompletedChapterRoom): Promise<Presence | null> {
  const rows = await ctx.db
    .query("chapterPresence")
    .withIndex("by_call", (q) => q.eq("callId", room.call._id))
    .take(chapterPresenceReadLimit);
  if (rows.length >= chapterPresenceReadLimit) return null;
  let remotePresent = false;
  let childPresent = false;
  for (const row of rows) {
    const identity =
      row.role === "remote" ? room.media.remoteParticipantId : room.media.childParticipantId;
    if (
      row.schemaVersion !== 1 ||
      row.environment !== room.environment ||
      row.callId !== room.call._id ||
      row.chapterId !== room.chapter._id ||
      row.provisionIntentId !== room.provision._id ||
      row.roomName !== room.media.chapterRoomName ||
      row.roomSid !== room.provision.roomSid ||
      row.callVersion !== room.call.version ||
      row.authorityRevision !== room.call.authorityRevision ||
      row.identity !== identity
    ) {
      return null;
    }
    if (row.kind !== "joined") continue;
    if (row.role === "remote") remotePresent = true;
    else childPresent = true;
  }
  return { remotePresent, childPresent };
}

/**
 * Presence for a call that has advanced into recording. Connection evidence was stamped with the
 * call version that was current when each connection was observed, so a later authorized
 * transition (start/stop) cannot rewrite it. Only evidence for the same room incarnation, role
 * identity and current authority revision counts; the latest event per connection decides whether
 * that connection is still present.
 */
async function readRecordedPresence(
  ctx: QueryCtx,
  room: Awaited<ReturnType<typeof resolveRecordedChapterRoom>>,
): Promise<Presence | null> {
  if (!room) return null;
  const rows = await ctx.db
    .query("chapterPresence")
    .withIndex("by_call", (q) => q.eq("callId", room.call._id))
    .take(chapterPresenceReadLimit);
  if (rows.length >= chapterPresenceReadLimit) return null;
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const identity =
      row.role === "remote" ? room.media.remoteParticipantId : room.media.childParticipantId;
    if (
      row.schemaVersion !== 1 ||
      row.environment !== room.environment ||
      row.callId !== room.call._id ||
      row.chapterId !== room.chapter._id ||
      row.provisionIntentId !== room.provision._id ||
      row.roomName !== room.media.chapterRoomName ||
      row.roomSid !== room.provision.roomSid ||
      row.callVersion > room.call.version ||
      row.authorityRevision !== room.call.authorityRevision ||
      row.identity !== identity
    ) {
      return null;
    }
    const previous = latest.get(row.connectionId);
    if (!previous || row.occurredAt > previous.occurredAt) latest.set(row.connectionId, row);
  }
  let remotePresent = false;
  let childPresent = false;
  for (const row of latest.values()) {
    if (row.kind !== "joined") continue;
    if (row.role === "remote") remotePresent = true;
    else childPresent = true;
  }
  return { remotePresent, childPresent };
}

export async function readChapterView(
  ctx: QueryCtx,
  callId: Id<"callSessions">,
): Promise<ChapterView | null> {
  const environment = process.env.APP_ENV;
  if (environment !== "development" && environment !== "test") return null;
  const timestamp = Date.now();

  let device: Doc<"trustedDevices">;
  try {
    ({ device } = await requireChapterActingDevice(ctx, environment, callId));
  } catch (error) {
    if (error instanceof DomainError || error instanceof ConvexError) return null;
    throw error;
  }

  const call = await ctx.db.get(callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    !call.open ||
    (call.status !== "HANDOFF_CONFIRMED" &&
      call.status !== "ACTIVE" &&
      call.status !== "RECONNECTING")
  ) {
    return null;
  }
  const role = participantRole(call, device);
  if (!role) return null;

  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.schemaVersion !== 1 ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    !allowedChapterStatuses(call).includes(chapter.status)
  ) {
    return null;
  }
  const shared = {
    callId: call._id,
    version: call.version,
    authorityRevision: call.authorityRevision,
    role,
  } as const;

  if (call.status === "ACTIVE" || call.status === "RECONNECTING") {
    // The pre-entry waiting projection remains available, unchanged, through the recorded call.
    // It never grants media or recording; it reports the same provider-backed presence and ready
    // stage for the exact room incarnation.
    if (!(await hasCurrentChapterAuthority(ctx, call, timestamp))) return null;
    const recorded = await resolveRecordedChapterRoom(ctx, call._id);
    if (!recorded) return null;
    const presence = await readRecordedPresence(ctx, recorded);
    if (!presence) return null;
    return { ...shared, stage: "ready", ...presence };
  }

  const lobby = call.adultLobby;
  if (!lobby || !hasCanonicalLobby(call, lobby) || !lobbyParticipantsMatch(call, lobby)) {
    return null;
  }

  const handoffs = await ctx.db
    .query("recordingHandoffs")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (handoffs.length !== 1) return null;
  const handoff: Handoff = handoffs[0];
  if (!committedHandoffMatches(handoff, call, lobby, timestamp)) return null;

  const closures = await ctx.db
    .query("handoffClosureIntents")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (closures.length !== 1) return null;
  const closure: Closure = closures[0];
  if (!closureReferencesMatch(closure, call, handoff, lobby)) return null;
  const closureStage = closureState(closure, timestamp);
  if (!closureStage) return null;

  // The whole projection requires current authority. A revoked grant, expired entitlement, disabled
  // device, pending deletion or unauthorized chapter status makes the view unavailable, never
  // "preparing".
  if (!(await hasCurrentChapterAuthority(ctx, call, timestamp))) return null;

  if (closureStage === "failed") return { ...shared, stage: "failed", ...absent };

  if (closureStage === "preparing") {
    // A provisioning intent cannot legitimately exist before its closure completes. Retaining that
    // invariant keeps a half-prepared room from being mistaken for progress.
    const early = await ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .take(1);
    if (early.length > 0) return null;
    return { ...shared, stage: "preparing", ...absent };
  }

  const provisions = await ctx.db
    .query("chapterProvisionIntents")
    .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
    .take(2);
  if (provisions.length > 1) return null;
  const provision: Provision | undefined = provisions[0];
  // The completed closure and its durable provisioning intent commit in one transaction. A missing
  // intent is a terminal inconsistency, not something this read can repair.
  if (!provision) return { ...shared, stage: "failed", ...absent };
  if (
    provision.environment !== environment ||
    provision.callId !== call._id ||
    provision.chapterId !== call.chapterId ||
    provision.handoffId !== handoff._id ||
    provision.closureIntentId !== closure._id
  ) {
    return null;
  }
  if (provision.status === "DEAD_LETTER") return { ...shared, stage: "failed", ...absent };
  if (provision.status === "PENDING" || provision.status === "RUNNING") {
    return { ...shared, stage: "preparing", ...absent };
  }

  // Exactly one completed verify provisioning intent, the PREPARED media identity and the closure
  // must agree, and current authority must still hold. This is the same resolution presence ingest
  // requires, so "ready" and provider evidence can never describe different room incarnations.
  const room = await resolveCompletedChapterRoom(ctx, { callId: call._id });
  if (!room) return { ...shared, stage: "failed", ...absent };
  const presence = await readPresence(ctx, room);
  if (!presence) return null;
  return { ...shared, stage: "ready", ...presence };
}
