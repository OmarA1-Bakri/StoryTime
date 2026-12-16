import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { readAdultBetaPolicy } from "./adultBeta";
import type { VerifiedChapterRoomBinding } from "./chapterProvision";

/**
 * Fixed recovery window for one signed chapter connection loss.
 *
 * A lost connection is not a new session and never extends authority. The call records one fixed
 * deadline when a required role loses its last signed connection; that device may rejoin the exact
 * persisted provider room only before the deadline. At the deadline the existing recording stop
 * path is used, so a rejoin can neither slide the window nor leave an open call behind.
 */

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Media = Doc<"chapterMedia">;
type Provision = Doc<"chapterProvisionIntents">;
type Recording = Doc<"chapterRecordings">;
type Presence = Doc<"chapterPresence">;
type Context = QueryCtx | MutationCtx;

export const chapterReconnectWindowMs = 60_000;
export const chapterRejoinTimeoutMs = 5_000;
export const chapterRejoinMaxEgressIds = 4;

const chapterPresenceReadLimit = 65;
const maxResponseBytes = 8_192;
const serviceSecretPattern = /^[!-~]{32,256}$/;
const opaqueIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const chapterRoomNamePattern = /^st-chapter-(?:development|test)-[0-9a-f]{40}$/;
const remoteParticipantPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,120}$/;
const egressIdPattern = /^EG_[A-Za-z0-9_-]{1,120}$/;

export type ChapterReconnectRole = "remote" | "child";
export type ChapterReconnectState = NonNullable<Call["reconnect"]>;

export type ChapterRejoinResponse = {
  operation: "rejoin";
  chapterRoomName: string;
  roomSid: string;
};

export type ChapterRejoinTransport =
  | { ok: true; response: ChapterRejoinResponse }
  | { ok: false; reason: "invalid" | "conflict" | "unavailable" };

const expireRef = makeFunctionReference<"mutation", { recordingId: Id<"chapterRecordings"> }>(
  "chapterRecording:expire",
);

/** The structural subset of a resolved chapter room required to start a reconnect window. */
export type ChapterReconnectRoom = {
  environment: Call["environment"];
  call: Call;
  chapter: Chapter;
  media: Media;
  provision: Provision;
};

const liveRecordingPhases = new Set<Recording["phase"]>([
  "starting",
  "recording",
  "degraded",
  "recovering",
]);

/**
 * The persisted recording must name the same exact room incarnation as the resolved provision.
 * A mismatch is never repaired by a reconnect: it fails closed.
 */
export function recordingBindingMatchesRoom(
  binding: Recording["binding"],
  room: ChapterReconnectRoom,
): boolean {
  return (
    binding.environment === room.environment &&
    binding.environment === room.media.environment &&
    binding.callId === room.call._id &&
    binding.chapterId === room.chapter._id &&
    binding.authorityRevision === room.media.authorityRevision &&
    binding.authorityRevision === room.provision.handoffRevision &&
    binding.chapterRoomName === room.media.chapterRoomName &&
    binding.chapterRoomName === room.provision.chapterRoomName &&
    typeof room.provision.roomSid === "string" &&
    binding.roomSid === room.provision.roomSid &&
    binding.remoteParticipantId === room.media.remoteParticipantId &&
    binding.remoteParticipantId === room.provision.remoteParticipantId &&
    binding.childParticipantId === room.media.childParticipantId &&
    binding.childParticipantId === room.provision.childParticipantId &&
    binding.supervisorParticipantId === room.media.supervisorIdentity &&
    binding.supervisorParticipantId === room.provision.supervisorParticipantId &&
    remoteParticipantPattern.test(binding.remoteParticipantId) &&
    childParticipantPattern.test(binding.childParticipantId) &&
    supervisorParticipantPattern.test(binding.supervisorParticipantId) &&
    chapterRoomNamePattern.test(binding.chapterRoomName) &&
    binding.chapterRoomName.startsWith(`st-chapter-${binding.environment}-`)
  );
}

/** A persisted reconnect window is valid only inside its fixed one-window bound. */
export function reconnectStateMatches(
  state: ChapterReconnectState | undefined,
  role: ChapterReconnectRole,
  timestamp: number,
): boolean {
  if (!state) return false;
  return (
    state.role === role &&
    Number.isSafeInteger(state.startedAt) &&
    Number.isSafeInteger(state.deadlineAt) &&
    state.startedAt >= 1 &&
    state.deadlineAt > state.startedAt &&
    state.deadlineAt <= state.startedAt + chapterReconnectWindowMs &&
    timestamp >= state.startedAt &&
    timestamp < state.deadlineAt &&
    participantSidPattern.test(state.lostParticipantSid) &&
    opaqueIdPattern.test(state.lostConnectionId)
  );
}

async function roleHasLiveConnection(
  ctx: Context,
  room: ChapterReconnectRoom,
  role: ChapterReconnectRole,
  timestamp: number,
): Promise<boolean | null> {
  const rows = await ctx.db
    .query("chapterPresence")
    .withIndex("by_call", (q) => q.eq("callId", room.call._id))
    .take(chapterPresenceReadLimit);
  if (rows.length >= chapterPresenceReadLimit) return null;
  const expectedIdentity =
    role === "remote" ? room.media.remoteParticipantId : room.media.childParticipantId;
  const latest = new Map<string, Presence>();
  for (const row of rows) {
    if (row.role !== role) continue;
    if (
      row.schemaVersion !== 1 ||
      row.environment !== room.environment ||
      row.callId !== room.call._id ||
      row.chapterId !== room.chapter._id ||
      row.provisionIntentId !== room.provision._id ||
      row.roomName !== room.media.chapterRoomName ||
      row.roomSid !== room.provision.roomSid ||
      row.identity !== expectedIdentity ||
      row.authorityRevision !== room.call.authorityRevision ||
      row.callVersion > room.call.version ||
      !participantSidPattern.test(row.connectionId) ||
      !Number.isSafeInteger(row.occurredAt) ||
      row.occurredAt > timestamp
    ) {
      return null;
    }
    const previous = latest.get(row.connectionId);
    if (
      !previous ||
      row.occurredAt > previous.occurredAt ||
      (row.occurredAt === previous.occurredAt && row.kind === "left")
    ) {
      latest.set(row.connectionId, row);
    }
  }
  for (const row of latest.values()) {
    if (row.kind === "joined") return true;
  }
  return false;
}

/**
 * Moves an active recorded call to RECONNECTING exactly once after a signed connection loss.
 *
 * It never extends a window, never transitions a non-ACTIVE call, never accepts a different room
 * incarnation and never acts while the lost role still has a signed live connection. The deadline
 * is persisted before the caller can observe RECONNECTING, and expiry is scheduled against the
 * exact recording row.
 */
export async function beginChapterReconnect(
  ctx: MutationCtx,
  room: ChapterReconnectRoom,
  role: ChapterReconnectRole,
  lostConnectionId: string,
  timestamp: number,
): Promise<boolean> {
  const call = await ctx.db.get(room.call._id);
  if (
    !call ||
    call.environment !== room.environment ||
    call.status !== "ACTIVE" ||
    !call.open ||
    call.chapterId !== room.chapter._id ||
    call.reconnect !== undefined ||
    !opaqueIdPattern.test(lostConnectionId)
  ) {
    return false;
  }
  if (room.call._id !== call._id) return false;

  const recordings = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (recordings.length !== 1) return false;
  const recording = recordings[0];
  if (
    recording.callId !== call._id ||
    recording.chapterId !== room.chapter._id ||
    recording.startAuthorityRevision !== call.authorityRevision ||
    !liveRecordingPhases.has(recording.phase) ||
    !recordingBindingMatchesRoom(recording.binding, { ...room, call })
  ) {
    return false;
  }

  const absent = await roleHasLiveConnection(ctx, { ...room, call }, role, timestamp);
  if (absent !== false) return false;

  const lostParticipantSid =
    role === "remote" ? recording.remoteParticipantSid : recording.childParticipantSid;
  if (!participantSidPattern.test(lostParticipantSid)) return false;

  const deadlineAt = timestamp + chapterReconnectWindowMs;
  await ctx.db.patch(call._id, {
    status: "RECONNECTING",
    version: call.version + 1,
    reconnect: {
      startedAt: timestamp,
      deadlineAt,
      role,
      lostParticipantSid,
      lostConnectionId,
    },
    updatedAt: timestamp,
  });
  await ctx.scheduler.runAt(deadlineAt, expireRef, { recordingId: recording._id });
  await ctx.db.insert("auditLogs", {
    action: "chapter.reconnect.started",
    targetType: "call_session",
    targetId: call._id,
    metadata: {
      role,
      callVersion: call.version + 1,
      deadlineAt,
      reconnectWindowMs: chapterReconnectWindowMs,
    },
    createdAt: timestamp,
  });
  return true;
}

/**
 * Persisted single-track egress IDs for the recording's current participant sessions. The rejoin
 * route accepts only these exact IDs; it does not require every ID to still be active (a track may
 * have ended in the same signed loss), but every active egress must be one of them. Historical
 * sessions from a previous reconnect attempt are excluded by the current SID pair. An over-cap,
 * malformed or ambiguous segment set returns null so the caller fails closed.
 */
export async function knownRecordingEgressIds(
  ctx: Context,
  recording: Pick<Recording, "_id" | "remoteParticipantSid" | "childParticipantSid">,
): Promise<string[] | null> {
  const rows = await ctx.db
    .query("chapterSegments")
    .withIndex("by_stream", (q) => q.eq("recordingId", recording._id))
    .take(33);
  if (rows.length >= 33) return null;
  const currentSids = new Set([recording.remoteParticipantSid, recording.childParticipantSid]);
  const ids = new Set<string>();
  for (const row of rows) {
    if (!currentSids.has(row.participantSid)) continue;
    const observation = row.observation;
    if (!observation) continue;
    if (typeof observation.egressId !== "string" || !egressIdPattern.test(observation.egressId)) {
      return null;
    }
    ids.add(observation.egressId);
  }
  if (ids.size > chapterRejoinMaxEgressIds) return null;
  return [...ids].sort();
}

function isCanonicalBinding(binding: VerifiedChapterRoomBinding): boolean {
  return (
    (binding.environment === "development" || binding.environment === "test") &&
    opaqueIdPattern.test(binding.callId) &&
    opaqueIdPattern.test(binding.chapterId) &&
    Number.isSafeInteger(binding.authorityRevision) &&
    binding.authorityRevision >= 1 &&
    chapterRoomNamePattern.test(binding.chapterRoomName) &&
    binding.chapterRoomName.startsWith(`st-chapter-${binding.environment}-`) &&
    remoteParticipantPattern.test(binding.remoteParticipantId) &&
    childParticipantPattern.test(binding.childParticipantId) &&
    supervisorParticipantPattern.test(binding.supervisorParticipantId) &&
    binding.remoteParticipantId !== binding.childParticipantId &&
    binding.remoteParticipantId !== binding.supervisorParticipantId &&
    binding.childParticipantId !== binding.supervisorParticipantId &&
    typeof binding.roomSid === "string" &&
    opaqueIdPattern.test(binding.roomSid)
  );
}

function wireBinding(binding: VerifiedChapterRoomBinding) {
  return {
    environment: binding.environment,
    callId: binding.callId,
    chapterId: binding.chapterId,
    authorityRevision: binding.authorityRevision,
    chapterRoomName: binding.chapterRoomName,
    roomSid: binding.roomSid,
    remoteParticipantId: binding.remoteParticipantId,
    childParticipantId: binding.childParticipantId,
    supervisorParticipantId: binding.supervisorParticipantId,
  };
}

function readChapterRejoinConfig(environment: VerifiedChapterRoomBinding["environment"]) {
  if (process.env.APP_ENV !== environment || readAdultBetaPolicy(Date.now()).mode === "denied") {
    return null;
  }
  const originValue = process.env.STORYTIME_WEB_ORIGIN;
  const secret = process.env.STORYTIME_CHAPTER_ROOM_SECRET;
  if (
    !originValue ||
    !secret ||
    !serviceSecretPattern.test(secret) ||
    secret === process.env.STORYTIME_LOBBY_SHUTDOWN_SECRET ||
    secret === process.env.STORYTIME_CHAPTER_MEDIA_SECRET
  ) {
    return null;
  }
  try {
    const url = new URL(originValue);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "") ||
      url.origin !== originValue.replace(/\/$/, "")
    ) {
      return null;
    }
    return { origin: new URL(url.origin), secret };
  } catch {
    return null;
  }
}

function readBoundedText(response: Response): Promise<string | null> {
  return (async () => {
    if (!response.body) return null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let text = "";
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        size += value.byteLength;
        if (size > maxResponseBytes) {
          void reader.cancel().catch(() => undefined);
          return null;
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return text;
    } catch {
      return null;
    } finally {
      reader.releaseLock();
    }
  })();
}

function readSuccessResponse(
  body: unknown,
  binding: VerifiedChapterRoomBinding,
): ChapterRejoinResponse | "conflict" | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const candidate = body as Record<string, unknown>;
  const keys = Object.keys(candidate);
  if (
    keys.length !== 3 ||
    !keys.every((key) => key === "operation" || key === "chapterRoomName" || key === "roomSid") ||
    candidate.operation !== "rejoin" ||
    typeof candidate.chapterRoomName !== "string" ||
    typeof candidate.roomSid !== "string"
  ) {
    return null;
  }
  if (
    candidate.chapterRoomName !== binding.chapterRoomName ||
    candidate.roomSid !== binding.roomSid
  ) {
    return "conflict";
  }
  return {
    operation: "rejoin",
    chapterRoomName: candidate.chapterRoomName,
    roomSid: candidate.roomSid,
  };
}

/**
 * Calls the service-only rejoin verification route. Only an exact 200 naming the persisted room
 * name and SID can confirm the room read. The route is read-only; a success here is not a token,
 * an ACTIVE call, a renewed permission or a recording state. Timeout, redirect, malformed or
 * oversized bodies and every non-200 are uncertain or conflicting, never success.
 */
export async function requestChapterRejoin(
  binding: VerifiedChapterRoomBinding,
  role: ChapterReconnectRole,
  peerSid: string | null,
  egressIds: readonly string[],
): Promise<ChapterRejoinTransport> {
  if (!isCanonicalBinding(binding)) return { ok: false, reason: "invalid" };
  if (role !== "remote" && role !== "child") return { ok: false, reason: "invalid" };
  if (peerSid !== null && !participantSidPattern.test(peerSid)) {
    return { ok: false, reason: "invalid" };
  }
  if (
    egressIds.length > chapterRejoinMaxEgressIds ||
    new Set(egressIds).size !== egressIds.length ||
    egressIds.some((id) => !egressIdPattern.test(id))
  ) {
    return { ok: false, reason: "invalid" };
  }
  const config = readChapterRejoinConfig(binding.environment);
  if (!config) return { ok: false, reason: "unavailable" };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = (async (): Promise<ChapterRejoinTransport> => {
    const response = await fetch(new URL("/api/internal/chapter-rejoin", config.origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        operation: "rejoin",
        binding: wireBinding(binding),
        role,
        peerSid,
        egressIds: [...egressIds],
      }),
      redirect: "error",
      signal: controller.signal,
    });
    if (response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "unavailable" };
    }
    if (response.status === 409) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "conflict" };
    }
    if (response.status === 400 || response.status === 413 || response.status === 415) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "invalid" };
    }
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "unavailable" };
    }
    const text = await readBoundedText(response);
    if (text === null) return { ok: false, reason: "unavailable" };
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    const parsed = readSuccessResponse(body, binding);
    if (parsed === "conflict") return { ok: false, reason: "conflict" };
    return parsed === null ? { ok: false, reason: "unavailable" } : { ok: true, response: parsed };
  })().catch((): ChapterRejoinTransport => ({ ok: false, reason: "unavailable" }));

  const deadline = new Promise<ChapterRejoinTransport>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, reason: "unavailable" });
    }, chapterRejoinTimeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });

  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
