import { timingSafeEqual } from "node:crypto";
import { isStrongServiceSecret, normalizeConvexSiteUrl } from "@storytime/validators";
import {
  chapterRoomAdmissionResponseSchema,
  chapterRoomOperationRequestSchema,
  chapterRoomSettlementResponseSchema,
  type ChapterRoomAdmissionRequest,
  type ChapterRoomOperationRequest,
  type ChapterRoomSettlementRequest,
} from "@storytime/validators/src/chapterRoomAdmission";
import {
  ChapterRoomProviderError,
  createLiveKitChapterRoomProvider,
  readLiveKitChapterRoomConfig,
  type ChapterRoomEnvironment,
  type LiveKitChapterRoomConfig,
} from "../../livekit/chapter/provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Service-only chapter-room control boundary.
 *
 * Convex derives and persists the exact chapter binding, then calls this route to exercise provider
 * mechanics. The route never accepts an adult, child, device, room derivation, participant grant,
 * token, egress request, or playback authority. Prepare requires durable admission from Convex
 * before provider work and acknowledgement of the exact result before success.
 * Known-SID operations exercise only the bounded sandbox adapter.
 */

const maxBodyBytes = 4096;
const maxCallbackBodyBytes = 512;
const callbackDeadlineMs = 5_000;
const maxAuthorizationBytes = 4096;
const serviceSecret = /^[!-~]{32,256}$/;

/**
 * A dedicated service secret must not double as any identity, provider, webhook, or other internal
 * service credential. Comparing names only; values are never logged or returned.
 */
const distinctSecretNames = [
  "LIVEKIT_API_KEY",
  "LIVEKIT_API_SECRET",
  "CLERK_SECRET_KEY",
  "CLERK_SYNC_SECRET",
  "CLERK_WEBHOOK_SIGNING_SECRET",
  "STORYTIME_LOBBY_SHUTDOWN_SECRET",
  "STORYTIME_REAUTH_SECRET",
  "VPC_WEBHOOK_SECRET",
  "VPC_PROVIDER_API_KEY",
  "REVENUECAT_WEBHOOK_SECRET",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
] as const;

const secureHeaders = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  vary: "authorization",
} as const;

type RuntimeConfig = {
  ok: true;
  environment: ChapterRoomEnvironment;
  secret: string;
  livekit: LiveKitChapterRoomConfig;
  convexSite: string | null;
};

function success(
  operation: ChapterRoomOperationRequest["operation"],
  chapterRoomName: string,
  roomSid: string,
) {
  return Response.json(
    { operation, chapterRoomName, roomSid },
    { status: 200, headers: secureHeaders },
  );
}

function failure(status: number, error: string) {
  return Response.json({ ok: false, error }, { status, headers: secureHeaders });
}

function readConfig(
  env: NodeJS.ProcessEnv,
): RuntimeConfig | { ok: false; status: number; error: string } {
  const environment = env.APP_ENV;
  if (environment !== "development" && environment !== "test") {
    // Do not advertise this operational path outside the sandbox.
    return { ok: false, status: 404, error: "not_found" };
  }

  const secret = env.STORYTIME_CHAPTER_ROOM_SECRET;
  if (
    !isStrongServiceSecret(secret) ||
    !serviceSecret.test(secret) ||
    distinctSecretNames.some((name) => env[name] === secret)
  ) {
    return { ok: false, status: 503, error: "chapter_room_unavailable" };
  }

  const livekit = readLiveKitChapterRoomConfig(env);
  if (!livekit || livekit.environment !== environment) {
    return { ok: false, status: 503, error: "chapter_room_unavailable" };
  }

  const convexSite = normalizeConvexSiteUrl(env.CONVEX_SITE_URL, { allowLocal: true });
  return { ok: true, environment, secret, livekit, convexSite };
}

function hasNoBrowserOrigin(request: Request) {
  return request.headers.get("origin") === null && request.headers.get("sec-fetch-site") === null;
}

function authorized(header: string | null, expected: string) {
  if (!header || header.length > maxAuthorizationBytes) return false;
  const match = /^Bearer ([!-~]{32,256})$/.exec(header);
  if (!match?.[1]) return false;
  const supplied = Buffer.from(match[1], "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return supplied.length === expectedBytes.length && timingSafeEqual(supplied, expectedBytes);
}

function isJsonContentType(value: string | null) {
  if (value === null) return false;
  return /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(value.trim());
}

type BodyRead = { ok: true; text: string } | { ok: false; reason: "too_large" | "unreadable" };

async function readBoundedBody(source: Request | Response, limit: number): Promise<BodyRead> {
  const reader = source.body?.getReader();
  if (!reader) return { ok: true, text: "" };
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    reader.releaseLock();
  }
}

async function callConvex(
  site: string,
  secret: string,
  path: "admit" | "settle",
  payload: ChapterRoomAdmissionRequest | ChapterRoomSettlementRequest,
): Promise<unknown> {
  // Settlement is independent of the caller's request lifetime. Convex can still need the exact
  // SID for fenced cleanup after the original caller stops waiting.
  const signal = AbortSignal.timeout(callbackDeadlineMs);
  try {
    const response = await fetch(new URL(`/internal/chapter-room/${path}`, site), {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (
      response.redirected ||
      response.status !== 200 ||
      !isJsonContentType(response.headers.get("content-type"))
    ) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = await readBoundedBody(response, maxCallbackBodyBytes);
    signal.throwIfAborted();
    return body.ok ? (JSON.parse(body.text) as unknown) : null;
  } catch {
    return null;
  }
}

function createChapterMedia(config: LiveKitChapterRoomConfig) {
  try {
    return createLiveKitChapterRoomProvider(config);
  } catch {
    return null;
  }
}

/** Normalizes every adapter/SDK failure. Raw provider text never reaches the response or a log. */
function providerFailure(error: unknown) {
  if (error instanceof ChapterRoomProviderError) {
    if (error.code === "conflict") return failure(409, "room_conflict");
    if (error.code === "invalid") return failure(400, "invalid_request");
  }
  return failure(503, "chapter_room_unavailable");
}

async function execute(
  request: ChapterRoomOperationRequest,
  config: RuntimeConfig,
): Promise<Response> {
  if (request.binding.environment !== config.environment) return failure(400, "invalid_request");

  switch (request.operation) {
    case "prepare": {
      const { convexSite, secret } = config;
      if (!convexSite) return failure(503, "chapter_room_unavailable");
      const { intentId, attempt, roomGeneration, binding } = request;
      const admission = { intentId, attempt, roomGeneration, binding };
      const decision = chapterRoomAdmissionResponseSchema.safeParse(
        await callConvex(convexSite, secret, "admit", admission),
      );
      if (!decision.success) return failure(503, "chapter_room_unavailable");
      if (!decision.data.admitted) return failure(409, "room_conflict");

      const media = createChapterMedia(config.livekit);
      if (!media) return failure(503, "chapter_room_unavailable");
      try {
        const prepared = await media.prepareRoom(binding);
        // Preparation is a pre-token operation: no participant may already occupy the room.
        if (prepared.participantIdentities.length !== 0) {
          return failure(409, "room_conflict");
        }
        const settled = chapterRoomSettlementResponseSchema.safeParse(
          await callConvex(convexSite, secret, "settle", {
            ...admission,
            roomSid: prepared.roomSid,
          }),
        );
        if (!settled.success) return failure(503, "chapter_room_unavailable");
        return success("prepare", prepared.chapterRoomName, prepared.roomSid);
      } catch (error) {
        return providerFailure(error);
      }
    }
    case "verify": {
      const media = createChapterMedia(config.livekit);
      if (!media) return failure(503, "chapter_room_unavailable");
      try {
        const verified = await media.verifyRoom(request.binding);
        return success("verify", verified.chapterRoomName, verified.roomSid);
      } catch (error) {
        return providerFailure(error);
      }
    }
    case "discard": {
      const { binding } = request;
      const media = createChapterMedia(config.livekit);
      if (!media) return failure(503, "chapter_room_unavailable");
      try {
        // A confirmed removal and a confirmed pre-existing absence are both terminal success.
        await media.discardRoom(binding);
        return success("discard", binding.chapterRoomName, binding.roomSid);
      } catch (error) {
        return providerFailure(error);
      }
    }
    default:
      return failure(400, "invalid_request");
  }
}

export async function POST(request: Request) {
  const config = readConfig(process.env);
  if (!config.ok) return failure(config.status, config.error);

  if (!hasNoBrowserOrigin(request)) return failure(403, "origin_rejected");
  if (!authorized(request.headers.get("authorization"), config.secret)) {
    return failure(401, "unauthorized");
  }
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return failure(415, "unsupported_media_type");
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > maxBodyBytes) {
      return failure(413, "payload_too_large");
    }
  }

  const body = await readBoundedBody(request, maxBodyBytes);
  if (!body.ok) {
    return body.reason === "too_large"
      ? failure(413, "payload_too_large")
      : failure(400, "invalid_json");
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(body.text);
  } catch {
    return failure(400, "invalid_json");
  }

  const parsed = chapterRoomOperationRequestSchema.safeParse(parsedJson);
  if (!parsed.success) return failure(400, "invalid_request");

  return execute(parsed.data, config);
}
