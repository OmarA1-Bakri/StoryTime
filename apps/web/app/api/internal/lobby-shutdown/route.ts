import { timingSafeEqual } from "node:crypto";
import { isStrongServiceSecret } from "@storytime/validators";
import { z } from "zod";
import {
  createLobbyRoomAdmin,
  type LobbyRoomAdmin,
  type LobbyRoomAdminConfig,
  type LobbyRoomSnapshot,
} from "./room-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 2048;
const maxAuthorizationBytes = 4096;
const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const serviceSecret = /^[!-~]{32,256}$/;
const liveKitSecret = /^[!-~]{32,512}$/;
const liveKitKey = /^[!-~]{1,256}$/;
const canonicalLobbyRoom =
  /^st-lobby-(development|test)-([A-Za-z0-9_-]{1,256})-([1-9][0-9]{0,15})$/;

type SandboxEnvironment = "development" | "test";

const secureHeaders = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  vary: "authorization",
} as const;

const requestSchema = z
  .object({
    environment: z.enum(["development", "test"]),
    intentId: z.string().regex(opaqueId),
    callId: z.string().regex(opaqueId),
    authorityRevision: z
      .number()
      .int()
      .positive()
      .refine((value) => Number.isSafeInteger(value)),
    roomName: z.string().regex(/^[A-Za-z0-9_-]{1,300}$/),
    roomSid: z.string().regex(opaqueId),
  })
  .strict();

type LobbyRequest = z.infer<typeof requestSchema>;

type LobbyBinding = {
  environment: SandboxEnvironment;
  intentId: string;
  callId: string;
  authorityRevision: number;
  roomRevision: number;
  roomName: string;
  roomSid: string;
};

type RuntimeConfig = {
  environment: SandboxEnvironment;
  shutdownSecret: string;
  livekit: LobbyRoomAdminConfig;
};

function response(
  status: number,
  body: { ok: true; roomAbsent: true } | { ok: false; error: string },
) {
  return Response.json(body, { status, headers: secureHeaders });
}

function success() {
  return response(200, { ok: true, roomAbsent: true });
}

function failure(status: number, error: string) {
  return response(status, { ok: false, error });
}

function normalizeLiveKitHost(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    const secure = url.protocol === "wss:" || url.protocol === "https:";
    const localInsecure = local && (url.protocol === "ws:" || url.protocol === "http:");
    if (
      (!secure && !localInsecure) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "")
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function readConfig(env: NodeJS.ProcessEnv): RuntimeConfig | { status: number; error: string } {
  const environment = env.APP_ENV;
  if (environment !== "development" && environment !== "test") {
    return { status: 404, error: "not_found" };
  }

  const shutdownSecret = env.STORYTIME_LOBBY_SHUTDOWN_SECRET;
  if (!isStrongServiceSecret(shutdownSecret) || !serviceSecret.test(shutdownSecret)) {
    return { status: 503, error: "shutdown_unavailable" };
  }

  const host = normalizeLiveKitHost(env.LIVEKIT_URL);
  const apiKey = env.LIVEKIT_API_KEY;
  const apiSecret = env.LIVEKIT_API_SECRET;
  if (
    !host ||
    typeof apiKey !== "string" ||
    !liveKitKey.test(apiKey) ||
    typeof apiSecret !== "string" ||
    !liveKitSecret.test(apiSecret)
  ) {
    return { status: 503, error: "shutdown_unavailable" };
  }

  return {
    environment,
    shutdownSecret,
    livekit: { host, apiKey, apiSecret },
  };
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

function lobbyRoomName(environment: SandboxEnvironment, callId: string, authorityRevision: number) {
  return `st-lobby-${environment}-${callId}-${authorityRevision}`;
}

function parseLobbyBinding(
  request: LobbyRequest,
  environment: SandboxEnvironment,
): LobbyBinding | null {
  if (request.environment !== environment) return null;
  const match = canonicalLobbyRoom.exec(request.roomName);
  if (!match) return null;

  const roomEnvironment = match[1];
  const callId = match[2];
  const roomRevision = Number(match[3]);
  // Consent loss bumps authority once. A committed handoff bumps it once more
  // before loss, while the room keeps the revision it was opened under. Only
  // those two persisted relationships are valid: loss alone (+1) or loss after
  // handoff (+2). Anything else is stale, malformed, or unproven evidence.
  const revisionGap = request.authorityRevision - roomRevision;
  if (
    (roomEnvironment !== "development" && roomEnvironment !== "test") ||
    roomEnvironment !== environment ||
    callId !== request.callId ||
    !Number.isSafeInteger(roomRevision) ||
    roomRevision < 1 ||
    (revisionGap !== 1 && revisionGap !== 2) ||
    request.roomName !== lobbyRoomName(roomEnvironment, callId, roomRevision)
  ) {
    return null;
  }

  return {
    environment: roomEnvironment,
    intentId: request.intentId,
    callId,
    authorityRevision: request.authorityRevision,
    roomRevision,
    roomName: request.roomName,
    roomSid: request.roomSid,
  };
}

async function listExactRooms(
  admin: LobbyRoomAdmin,
  roomName: string,
): Promise<LobbyRoomSnapshot[] | null> {
  try {
    const rooms = await admin.listRooms(roomName);
    return rooms.filter((room) => room.name === roomName);
  } catch {
    return null;
  }
}

/**
 * Removes only the lobby incarnation named by persisted Convex evidence.
 *
 * A provider read is authoritative for both presence and absence. A delete is
 * never reported as successful until a fresh read confirms the expected room is
 * gone. A room that appeared under the same name with a different SID is not
 * deleted and is never reported absent. Deletes are idempotent, so a retry after
 * an uncertain response can safely resolve to the fresh absence result.
 */
async function removeLobbyRoom(admin: LobbyRoomAdmin, binding: LobbyBinding) {
  const before = await listExactRooms(admin, binding.roomName);
  if (before === null) return failure(503, "provider_unavailable");
  if (before.length === 0) return success();
  if (before.length !== 1 || before[0]?.sid !== binding.roomSid) {
    return failure(409, "room_conflict");
  }

  try {
    await admin.deleteRoom(binding.roomName);
  } catch {
    // The provider may have applied the deletion before its response was lost.
    // Only fresh authoritative absence can turn that uncertainty into success.
    const afterFailedDelete = await listExactRooms(admin, binding.roomName);
    if (afterFailedDelete === null) return failure(502, "provider_unconfirmed");
    if (afterFailedDelete.length === 0) return success();
    return failure(502, "provider_unconfirmed");
  }

  const after = await listExactRooms(admin, binding.roomName);
  if (after === null) return failure(502, "provider_unconfirmed");
  if (after.length === 0) return success();
  if (after.some((room) => room.sid === binding.roomSid)) {
    return failure(502, "provider_unconfirmed");
  }
  return failure(409, "room_conflict");
}

export async function POST(request: Request) {
  const config = readConfig(process.env);
  if ("status" in config) return failure(config.status, config.error);

  if (!hasNoBrowserOrigin(request)) return failure(403, "origin_rejected");
  if (!authorized(request.headers.get("authorization"), config.shutdownSecret)) {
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

  // The Convex shutdown action resolves this binding from the persisted
  // callShutdownIntents row before calling this route. This route re-checks the
  // canonical room derivation and the post-loss revision relationship so a
  // malformed or stale service payload can never reach room deletion.
  const binding = parseLobbyBinding(parsed.data, config.environment);
  if (!binding) return failure(400, "invalid_request");

  let admin: LobbyRoomAdmin;
  try {
    admin = createLobbyRoomAdmin(config.livekit);
  } catch {
    return failure(503, "shutdown_unavailable");
  }

  return removeLobbyRoom(admin, binding);
}
