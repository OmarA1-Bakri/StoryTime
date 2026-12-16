import { isStrongServiceSecret, normalizeConvexSiteUrl } from "@storytime/validators";
import {
  EgressStatus,
  TrackSource,
  TrackType,
  WebhookReceiver,
  type WebhookEvent,
} from "livekit-server-sdk";

export const runtime = "nodejs";

const maxWebhookBytes = 64 * 1024;
const maxEventAgeMs = 5 * 60 * 1000;
const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const chapterRoom = /^st-chapter-(development|test)-[0-9a-f]{40}$/;
const chapterIdentity = /^chapter-(?:remote|child)-[0-9a-f]{40}$/;
const roomSidPattern = /^RM_[A-Za-z0-9_-]{1,120}$/;
const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,120}$/;
const trackSidPattern = /^TR_[A-Za-z0-9_-]{1,120}$/;
const egressIdPattern = /^EG_[A-Za-z0-9_-]{1,120}$/;
const chapterSegmentPath = "/internal/livekit-chapter-segments";
const maxSignedInt64 = 9_223_372_036_854_775_807n;

type ReplyBody = { ok: boolean; error?: string; ignored?: boolean };

type ChapterTrackEvent = {
  eventId: string;
  occurredAt: number;
  roomName: string;
  roomSid: string;
  kind: "published" | "unpublished";
  identity: string;
  participantSid: string;
  trackSid: string;
  source: "camera" | "microphone";
};

type ChapterEgressEvent = {
  eventId: string;
  occurredAt: number;
  roomName: string;
  roomSid: string;
  kind: "egress";
  egressId: string;
  trackSid: string;
  phase: "requested" | "active" | "stopping" | "stopped" | "failed";
  providerStartedAtNs?: string;
  providerEndedAtNs?: string;
};

type ChapterSegmentEvent = ChapterTrackEvent | ChapterEgressEvent;

type Normalized<T> = { state: "forward"; payload: T } | { state: "ignored" } | { state: "invalid" };

function reply(status: number, body: ReplyBody) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function ignored() {
  return reply(200, { ok: true, ignored: true });
}

async function readWebhook(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let body = "";
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return body + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > maxWebhookBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/** Event identity and wall-clock bounds shared by every signed provider event. */
function eventBase(
  event: WebhookEvent,
  now: number,
): { eventId: string; occurredAt: number } | null {
  const occurredAt = Number(event.createdAt) * 1000;
  if (!opaqueId.test(event.id)) return null;
  if (!Number.isSafeInteger(occurredAt) || occurredAt > now || now - occurredAt > maxEventAgeMs) {
    return null;
  }
  return { eventId: event.id, occurredAt };
}

function trackSource(type: number, source: number): "camera" | "microphone" | null {
  if (source === TrackSource.CAMERA) return type === TrackType.VIDEO ? "camera" : null;
  if (source === TrackSource.MICROPHONE) return type === TrackType.AUDIO ? "microphone" : null;
  return null;
}

function egressPhase(status: number): ChapterEgressEvent["phase"] | null {
  switch (status) {
    case EgressStatus.EGRESS_STARTING:
      return "requested";
    case EgressStatus.EGRESS_ACTIVE:
      return "active";
    case EgressStatus.EGRESS_ENDING:
      return "stopping";
    case EgressStatus.EGRESS_COMPLETE:
      return "stopped";
    case EgressStatus.EGRESS_FAILED:
    case EgressStatus.EGRESS_ABORTED:
    case EgressStatus.EGRESS_LIMIT_REACHED:
      return "failed";
    default:
      return null;
  }
}

function terminalEgressTimes(
  phase: ChapterEgressEvent["phase"],
  occurredAt: number,
  { startedAt, endedAt }: NonNullable<WebhookEvent["egressInfo"]>,
) {
  if (phase !== "stopped" && phase !== "failed") return undefined;
  // LiveKit createdAt has second resolution. Include the last nanosecond of that second.
  const lastEventNanosecond = BigInt(occurredAt) * 1_000_000n + 999_999_999n;
  if (
    typeof startedAt !== "bigint" ||
    typeof endedAt !== "bigint" ||
    startedAt <= 0n ||
    endedAt < startedAt ||
    endedAt > maxSignedInt64 ||
    endedAt > lastEventNanosecond
  ) {
    return undefined;
  }
  return { providerStartedAtNs: startedAt.toString(), providerEndedAtNs: endedAt.toString() };
}

/**
 * Only the two canonical chapter tracks are forwarded. Lobby and unrelated rooms are acknowledged
 * and discarded: their media is never chapter evidence. Provider payloads that do not carry the
 * complete track object are likewise discarded without inventing a role or source.
 */
function normalizeTrack(
  event: WebhookEvent,
  environment: "development" | "test",
  now: number,
): Normalized<ChapterTrackEvent> {
  const base = eventBase(event, now);
  if (!base) return { state: "invalid" };
  const roomName = event.room?.name;
  const roomSid = event.room?.sid;
  if (!roomName || !roomSid) return { state: "invalid" };
  // The adult lobby and unrelated rooms never carry chapter track evidence.
  if (!roomName.startsWith("st-chapter-")) return { state: "ignored" };
  const roomToken = chapterRoom.exec(roomName)?.[1];
  if (roomToken !== environment) return { state: "invalid" };
  if (!roomSidPattern.test(roomSid)) return { state: "invalid" };

  const participant = event.participant;
  const track = event.track;
  if (!participant || !track) return { state: "ignored" };
  const source = trackSource(track.type, track.source);
  if (
    !chapterIdentity.test(participant.identity) ||
    !participantSidPattern.test(participant.sid) ||
    !trackSidPattern.test(track.sid) ||
    !source
  ) {
    return { state: "invalid" };
  }

  return {
    state: "forward",
    payload: {
      ...base,
      roomName,
      roomSid,
      kind: event.event === "track_published" ? "published" : "unpublished",
      identity: participant.identity,
      participantSid: participant.sid,
      trackSid: track.sid,
      source,
    },
  };
}

/**
 * Egress events are provider lifecycle evidence only. The route derives the phase from the
 * provider status, requires the single-track request shape this product starts, and forwards no
 * object path, destination, file result, error text or other raw object data. Composite or unknown
 * egresses are acknowledged and discarded.
 */
function normalizeEgress(
  event: WebhookEvent,
  environment: "development" | "test",
  now: number,
): Normalized<ChapterEgressEvent> {
  const base = eventBase(event, now);
  if (!base) return { state: "invalid" };
  const info = event.egressInfo;
  if (!info) return { state: "invalid" };
  const roomName = info.roomName;
  if (typeof roomName !== "string" || roomName.length > 300) return { state: "invalid" };
  if (!roomName.startsWith("st-chapter-")) return { state: "ignored" };
  const roomToken = chapterRoom.exec(roomName)?.[1];
  if (roomToken !== environment) return { state: "invalid" };
  if (typeof info.roomId !== "string" || !roomSidPattern.test(info.roomId)) {
    return { state: "invalid" };
  }
  if (event.room && (event.room.name !== roomName || event.room.sid !== info.roomId)) {
    return { state: "invalid" };
  }
  if (typeof info.egressId !== "string" || !egressIdPattern.test(info.egressId)) {
    return { state: "invalid" };
  }

  const phase = egressPhase(info.status);
  if (!phase) return { state: "invalid" };
  const phaseMatchesEvent =
    event.event === "egress_started"
      ? phase === "requested" || phase === "active"
      : event.event === "egress_ended"
        ? phase === "stopped" || phase === "failed"
        : true;
  if (!phaseMatchesEvent) return { state: "invalid" };

  // Only the exact startTrackEgress shape is ours. Other egress kinds are not chapter segments.
  if (!info.request || info.request.case !== "track") return { state: "ignored" };
  const trackSid = info.request.value.trackId;
  if (typeof trackSid !== "string" || !trackSidPattern.test(trackSid)) {
    return { state: "invalid" };
  }

  return {
    state: "forward",
    payload: {
      ...base,
      roomName,
      roomSid: info.roomId,
      kind: "egress",
      egressId: info.egressId,
      trackSid,
      phase,
      ...terminalEgressTimes(phase, base.occurredAt, info),
    },
  };
}

async function forwardSegment(
  site: string,
  ingressSecret: string,
  invalidError: "invalid_track_event" | "invalid_egress_event",
  payload: ChapterSegmentEvent,
): Promise<Response> {
  try {
    const response = await fetch(`${site}${chapterSegmentPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ingressSecret}` },
      body: JSON.stringify(payload),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 204) return ignored();
    if (response.status === 400) return reply(400, { ok: false, error: invalidError });
    if (response.ok) return reply(200, { ok: true });
  } catch {
    // The provider can retry transient delivery failures.
  }
  return reply(502, { ok: false, error: "segment_delivery_failed" });
}

export async function POST(request: Request) {
  const environment = process.env.APP_ENV;
  if (environment !== "development" && environment !== "test") {
    return reply(404, { ok: false, error: "not_found" });
  }
  const key = process.env.LIVEKIT_API_KEY;
  const secret = process.env.LIVEKIT_API_SECRET;
  const ingressSecret = process.env.LIVEKIT_LOBBY_INGRESS_SECRET;
  const site = normalizeConvexSiteUrl(process.env.CONVEX_SITE_URL, { allowLocal: true });
  if (!key?.trim() || !secret?.trim() || !isStrongServiceSecret(ingressSecret) || !site) {
    return reply(503, { ok: false, error: "presence_unavailable" });
  }

  const authorization = request.headers.get("authorization");
  if (!authorization || authorization.length > 4096) {
    return reply(401, { ok: false, error: "invalid_webhook" });
  }
  if (Number(request.headers.get("content-length")) > maxWebhookBytes) {
    return reply(413, { ok: false, error: "webhook_too_large" });
  }

  let event: WebhookEvent;
  try {
    const body = await readWebhook(request);
    if (body === null) return reply(413, { ok: false, error: "webhook_too_large" });
    event = await new WebhookReceiver(key, secret).receive(body, authorization, false, 5);
  } catch {
    return reply(401, { ok: false, error: "invalid_webhook" });
  }

  const now = Date.now();
  if (event.event === "track_published" || event.event === "track_unpublished") {
    const normalized = normalizeTrack(event, environment, now);
    if (normalized.state === "ignored") return ignored();
    if (normalized.state === "invalid") {
      return reply(400, { ok: false, error: "invalid_track_event" });
    }
    return forwardSegment(site, ingressSecret, "invalid_track_event", normalized.payload);
  }
  if (
    event.event === "egress_started" ||
    event.event === "egress_updated" ||
    event.event === "egress_ended"
  ) {
    const normalized = normalizeEgress(event, environment, now);
    if (normalized.state === "ignored") return ignored();
    if (normalized.state === "invalid") {
      return reply(400, { ok: false, error: "invalid_egress_event" });
    }
    return forwardSegment(site, ingressSecret, "invalid_egress_event", normalized.payload);
  }

  if (event.event !== "participant_joined" && event.event !== "participant_left") {
    return ignored();
  }
  const roomName = event.room?.name;
  const roomSid = event.room?.sid;
  const identity = event.participant?.identity;
  const connectionId = event.participant?.sid;
  const occurredAt = Number(event.createdAt) * 1000;
  if (
    !roomName ||
    !opaqueId.test(roomName) ||
    !roomSid ||
    !opaqueId.test(roomSid) ||
    !identity ||
    !opaqueId.test(identity) ||
    !connectionId ||
    !opaqueId.test(connectionId) ||
    !opaqueId.test(event.id) ||
    !Number.isSafeInteger(occurredAt) ||
    occurredAt > now ||
    now - occurredAt > maxEventAgeMs
  ) {
    return reply(400, { ok: false, error: "invalid_presence_event" });
  }
  const chapter = roomName.startsWith("st-chapter-");
  if (!chapter && !roomName.startsWith("st-lobby-")) {
    return ignored();
  }
  const validTarget = chapter
    ? chapterRoom.exec(roomName)?.[1] === environment && chapterIdentity.test(identity)
    : roomName.startsWith(`st-lobby-${environment}-`);
  if (!validTarget) {
    return reply(400, { ok: false, error: "invalid_presence_event" });
  }

  const path = chapter ? "livekit-chapter-presence" : "livekit-lobby-presence";
  try {
    const response = await fetch(`${site}/internal/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ingressSecret}` },
      body: JSON.stringify({
        roomName,
        roomSid,
        identity,
        connectionId,
        eventId: event.id,
        kind: event.event === "participant_joined" ? "joined" : "left",
        occurredAt,
      }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 204) return ignored();
    if (response.status === 400) {
      return reply(400, { ok: false, error: "invalid_presence_event" });
    }
    if (response.ok) return reply(200, { ok: true });
  } catch {
    // The provider can retry transient delivery failures.
  }
  return reply(502, { ok: false, error: "presence_delivery_failed" });
}
