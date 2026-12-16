import { timingSafeEqual } from "node:crypto";
import { isStrongServiceSecret } from "@storytime/validators";
import {
  ChapterEgressProviderError,
  createLiveKitChapterEgressProvider,
  readLiveKitChapterEgressConfig,
  type ChapterTrackEgress,
  type LiveKitChapterEgressConfig,
} from "../chapter-egress/provider";
import {
  ChapterPermissionProviderError,
  createLiveKitChapterPermissionsProvider,
  readLiveKitChapterPermissionsConfig,
  type ChapterPermissionsMedia,
} from "../chapter-permissions/provider";
import type {
  ChapterRoomEnvironment,
  LiveKitChapterRoomConfig,
} from "../../livekit/chapter/provider";
import {
  chapterMediaRequestSchema,
  normalizeChapterMediaRequest,
  projectActivatedResult,
  projectObservationResult,
  projectReconciliationResult,
  projectRevokedResult,
  type ChapterMediaCommand,
  type ChapterMediaResult,
} from "./contract";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Service-only transport for the isolated chapter permissions and track egress adapters.
 *
 * The adapters existed with no caller: no route, Convex action, worker or UI could invoke them.
 * This boundary is that caller. It authenticates a dedicated same-origin service secret, validates
 * one strict six-operation command, runs the real bounded adapter in development/test only, and
 * independently validates and minimally projects the provider result.
 *
 * It never derives authority, evaluates consent or recording acceptance, signs a token, creates or
 * deletes a room, changes a join grant, chooses a track, starts composite/auto egress, persists
 * segment state, or claims media is verified. Convex must commit handoff/recording authority and
 * persist the exact binding and idempotency key before calling it. Success is provider mechanics
 * only; a 200 is never evidence that recording started, that media is playable, or that a chapter
 * is ready.
 */

const maxBodyBytes = 4096;
const maxAuthorizationBytes = 4096;
const serviceSecret = /^[!-~]{32,256}$/;

/**
 * The dedicated service secret must not double as any identity, provider, storage, webhook, or
 * other internal service credential. Comparing names only; values are never logged or returned.
 */
const distinctSecretNames = [
  "LIVEKIT_API_KEY",
  "LIVEKIT_API_SECRET",
  "CLERK_SECRET_KEY",
  "CLERK_SYNC_SECRET",
  "CLERK_WEBHOOK_SIGNING_SECRET",
  "STORYTIME_CHAPTER_ROOM_SECRET",
  "STORYTIME_LOBBY_SHUTDOWN_SECRET",
  "STORYTIME_REAUTH_SECRET",
  "VPC_WEBHOOK_SECRET",
  "VPC_PROVIDER_API_KEY",
  "REVENUECAT_WEBHOOK_SECRET",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "LOCAL_S3_ACCESS_KEY",
  "LOCAL_S3_SECRET_KEY",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "GROQ_API_KEY",
  "FAL_KEY",
  "OPENAI_API_KEY",
  "POSTHOG_KEY",
  "SENTRY_DSN",
  "REVENUECAT_API_KEY",
] as const;

const secureHeaders = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  vary: "authorization",
} as const;

type RuntimeConfig =
  | { ok: true; environment: ChapterRoomEnvironment; secret: string }
  | { ok: false; status: number; error: string };

function success(operation: ChapterMediaCommand["operation"], result: ChapterMediaResult) {
  return Response.json({ operation, result }, { status: 200, headers: secureHeaders });
}

function failure(status: number, error: string) {
  return Response.json({ ok: false, error }, { status, headers: secureHeaders });
}

function readConfig(env: NodeJS.ProcessEnv): RuntimeConfig {
  const environment = env.APP_ENV;
  if (environment !== "development" && environment !== "test") {
    // Do not advertise this operational path outside the sandbox.
    return { ok: false, status: 404, error: "not_found" };
  }

  const secret = env.STORYTIME_CHAPTER_MEDIA_SECRET;
  if (
    !isStrongServiceSecret(secret) ||
    !serviceSecret.test(secret) ||
    distinctSecretNames.some((name) => env[name] === secret)
  ) {
    return { ok: false, status: 503, error: "chapter_media_unavailable" };
  }

  return { ok: true, environment, secret };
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

async function readBoundedBody(request: Request): Promise<BodyRead> {
  const reader = request.body?.getReader();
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
      if (bytes > maxBodyBytes) {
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

function createPermissionsMedia(config: LiveKitChapterRoomConfig): ChapterPermissionsMedia | null {
  try {
    return createLiveKitChapterPermissionsProvider(config);
  } catch {
    return null;
  }
}

function createEgressMedia(config: LiveKitChapterEgressConfig): ChapterTrackEgress | null {
  try {
    return createLiveKitChapterEgressProvider(config);
  } catch {
    return null;
  }
}

/**
 * Normalizes every adapter/SDK failure. Raw provider text, endpoint, credential, object key or
 * stack detail never reaches the response or a log. `rollback_unconfirmed` and
 * `revocation_unconfirmed` stay distinct from generic unavailability because both mean media may
 * still be live or a grant may still exist: they must never be retried as if nothing happened.
 */
function mediaFailure(error: unknown) {
  if (error instanceof ChapterPermissionProviderError) {
    switch (error.code) {
      case "invalid":
        return failure(400, "invalid_request");
      case "conflict":
        return failure(409, "chapter_media_conflict");
      case "rollback_unconfirmed":
        return failure(503, "rollback_unconfirmed");
      case "revocation_unconfirmed":
        return failure(503, "revocation_unconfirmed");
      default:
        return failure(503, "chapter_media_unavailable");
    }
  }
  if (error instanceof ChapterEgressProviderError) {
    if (error.code === "invalid") return failure(400, "invalid_request");
    if (error.code === "conflict") return failure(409, "chapter_media_conflict");
  }
  return failure(503, "chapter_media_unavailable");
}

async function execute(
  command: ChapterMediaCommand,
  environment: ChapterRoomEnvironment,
): Promise<Response> {
  switch (command.operation) {
    case "activate":
    case "revoke": {
      const config = readLiveKitChapterPermissionsConfig(process.env);
      if (!config || config.environment !== environment) {
        return failure(503, "chapter_media_unavailable");
      }
      const media = createPermissionsMedia(config);
      if (!media) return failure(503, "chapter_media_unavailable");
      try {
        if (command.operation === "activate") {
          const result = await media.activate(command.input);
          return success("activate", projectActivatedResult(result, command.input));
        }
        const result = await media.revoke(command.input);
        return success("revoke", projectRevokedResult(result, command.input));
      } catch (error) {
        return mediaFailure(error);
      }
    }
    case "start":
    case "reconcile":
    case "observe":
    case "stop": {
      const config = readLiveKitChapterEgressConfig(process.env);
      if (!config || config.environment !== environment) {
        return failure(503, "chapter_media_unavailable");
      }
      const media = createEgressMedia(config);
      if (!media) return failure(503, "chapter_media_unavailable");
      try {
        switch (command.operation) {
          case "start": {
            const result = await media.startSegment(command.input);
            return success("start", projectObservationResult(result, command.input, null));
          }
          case "reconcile": {
            const result = await media.reconcileSegment(command.input);
            return success("reconcile", projectReconciliationResult(result, command.input));
          }
          case "observe": {
            const result = await media.observeSegment(command.input, command.egressId);
            return success(
              "observe",
              projectObservationResult(result, command.input, command.egressId),
            );
          }
          case "stop": {
            const result = await media.stopSegment(command.input, command.egressId);
            return success(
              "stop",
              projectObservationResult(result, command.input, command.egressId),
            );
          }
          default:
            return failure(400, "invalid_request");
        }
      } catch (error) {
        return mediaFailure(error);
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

  const body = await readBoundedBody(request);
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

  const parsed = chapterMediaRequestSchema.safeParse(parsedJson);
  if (!parsed.success) return failure(400, "invalid_request");

  const command = normalizeChapterMediaRequest(parsed.data, config.environment);
  if (!command) return failure(400, "invalid_request");

  return execute(command, config.environment);
}
