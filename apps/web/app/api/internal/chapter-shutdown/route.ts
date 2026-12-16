import { timingSafeEqual } from "node:crypto";
import { isStrongServiceSecret } from "@storytime/validators";
import { z } from "zod";
import {
  ChapterRoomProviderError,
  isCanonicalChapterRoomName,
  readLiveKitChapterRoomConfig,
  type ChapterRoomEnvironment,
  type LiveKitChapterRoomConfig,
  type VerifiedChapterRoomBinding,
} from "../../livekit/chapter/provider";
import {
  createLiveKitChapterShutdownProvider,
  type ChapterShutdownMedia,
  type ChapterShutdownResult,
} from "./provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Service-only chapter waiting-room shutdown boundary.
 *
 * `chapter-room:discard` is the retirement path for abandoned, empty preparation and refuses an
 * occupied room. A committed handoff can leave the exact provisioned room occupied by one or both
 * known chapter participants when setup fails before capture or recording begins. Convex derives
 * and persists the verified binding, then calls this route to close that exact unrecorded room.
 *
 * The route never accepts an adult, device, room derivation, participant grant, token, egress
 * request, publication switch, or recording decision. It re-validates the persisted projection and
 * runs the real bounded adapter in development/test only. A 200 is emitted only after a fresh
 * provider read confirms the exact canonical name is absent. Absence proves room absence only; it
 * is never reported as stopping or having stopped a recording.
 */

const maxBodyBytes = 4096;
const maxAuthorizationBytes = 4096;
const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const serviceSecret = /^[!-~]{32,256}$/;
const remoteParticipantPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;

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

const bindingSchema = z
  .object({
    environment: z.enum(["development", "test"]),
    callId: z.string().regex(opaqueId),
    chapterId: z.string().regex(opaqueId),
    authorityRevision: z
      .number()
      .int()
      .positive()
      .refine((value) => Number.isSafeInteger(value)),
    chapterRoomName: z.string().refine(isCanonicalChapterRoomName),
    remoteParticipantId: z.string().regex(remoteParticipantPattern),
    childParticipantId: z.string().regex(childParticipantPattern),
    supervisorParticipantId: z.string().regex(supervisorParticipantPattern),
    /** The persisted provider SID is mandatory for shutdown; no provisional binding is accepted. */
    roomSid: z.string().regex(roomSidPattern),
  })
  .strict();

const requestSchema = z
  .object({
    operation: z.literal("shutdown"),
    binding: bindingSchema,
  })
  .strict();

type ParsedBinding = z.infer<typeof bindingSchema>;
type SandboxEnvironment = ChapterRoomEnvironment;

type RuntimeConfig =
  | {
      ok: true;
      environment: SandboxEnvironment;
      secret: string;
      livekit: LiveKitChapterRoomConfig;
    }
  | { ok: false; status: number; error: string };

function success(result: ChapterShutdownResult) {
  return Response.json(
    {
      operation: "shutdown",
      chapterRoomName: result.chapterRoomName,
      roomSid: result.roomSid,
      roomAbsent: true,
    },
    { status: 200, headers: secureHeaders },
  );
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

  const secret = env.STORYTIME_CHAPTER_ROOM_SECRET;
  if (
    !isStrongServiceSecret(secret) ||
    !serviceSecret.test(secret) ||
    distinctSecretNames.some((name) => env[name] === secret)
  ) {
    return { ok: false, status: 503, error: "chapter_shutdown_unavailable" };
  }

  const livekit = readLiveKitChapterRoomConfig(env);
  if (!livekit || livekit.environment !== environment) {
    return { ok: false, status: 503, error: "chapter_shutdown_unavailable" };
  }

  return { ok: true, environment, secret, livekit };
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

/** Re-validates the exact projection the adapter will consume before a provider client exists. */
function verifiedBinding(
  input: ParsedBinding,
  environment: SandboxEnvironment,
): VerifiedChapterRoomBinding | null {
  if (input.environment !== environment) return null;
  if (!input.chapterRoomName.startsWith(`st-chapter-${environment}-`)) return null;
  const identities = [
    input.remoteParticipantId,
    input.childParticipantId,
    input.supervisorParticipantId,
  ];
  if (new Set(identities).size !== identities.length) return null;
  return {
    environment: input.environment,
    callId: input.callId,
    chapterId: input.chapterId,
    authorityRevision: input.authorityRevision,
    chapterRoomName: input.chapterRoomName,
    remoteParticipantId: input.remoteParticipantId,
    childParticipantId: input.childParticipantId,
    supervisorParticipantId: input.supervisorParticipantId,
    roomSid: input.roomSid,
  };
}

function createChapterShutdown(livekit: LiveKitChapterRoomConfig): ChapterShutdownMedia | null {
  try {
    return createLiveKitChapterShutdownProvider(livekit);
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
  return failure(503, "chapter_shutdown_unavailable");
}

async function execute(
  binding: VerifiedChapterRoomBinding,
  livekit: LiveKitChapterRoomConfig,
): Promise<Response> {
  const media = createChapterShutdown(livekit);
  if (!media) return failure(503, "chapter_shutdown_unavailable");
  try {
    // The adapter returns only after a fresh read confirms absence; a resolved delete alone is
    // not enough to make this response truthful.
    const result = await media.shutdownRoom(binding);
    return success(result);
  } catch (error) {
    return providerFailure(error);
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

  const parsed = requestSchema.safeParse(parsedJson);
  if (!parsed.success) return failure(400, "invalid_request");

  const binding = verifiedBinding(parsed.data.binding, config.environment);
  if (!binding) return failure(400, "invalid_request");

  return execute(binding, config.livekit);
}
