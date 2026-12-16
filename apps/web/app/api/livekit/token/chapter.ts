import { AccessToken, type VideoGrant } from "livekit-server-sdk";
import { z } from "zod";
import { normalizeConvexCloudUrl } from "./bridge";
import { readLiveKitLobbyConfig, type LiveKitLobbyConfig } from "./provider";

/**
 * Bounded, server-only chapter join credentials (ST-206), development/test only.
 *
 * The Convex chapter authority derives which role may join, the sequential chapter participant
 * identity and the canonical chapter room name. This module carries only that server-derived
 * projection across two trust boundaries: the authenticated Convex action call and the LiveKit
 * token signature. A client can name only the call and the versions it believes are current.
 *
 * The signature is deliberately join-only. The LiveKit SDK enables publish and subscribe when
 * neither `canPublish` nor `canSubscribe` is set, and enables data publish when `canPublishData`
 * is omitted, so every media, subscription, data, metadata and administrative capability is
 * denied explicitly. No room creation, egress, agent, recording, screen-share, admin, ingress or
 * arbitrary identity is reachable here.
 */

export const chapterJoinTokenTtlSeconds = 60;
export const chapterAccessTimeoutMs = 5_000;

const maxResponseBytes = 8 * 1024;
const environmentValues = ["development", "test"] as const;
const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;
const chapterRoomNamePattern = /^st-chapter-(?:development|test)-[0-9a-f]{40}$/;
const chapterIdentityPattern = /^chapter-(?:remote|child)-[0-9a-f]{40}$/;
const remoteIdentityPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childIdentityPattern = /^chapter-child-[0-9a-f]{40}$/;

export type ChapterEnvironment = (typeof environmentValues)[number];
export type ChapterRole = "remote" | "child";

export type LiveKitChapterJoinConfig = LiveKitLobbyConfig;

/**
 * The LiveKit endpoint and credentials are the same bounded values used by the lobby adapter; a
 * chapter token never accepts a caller-supplied server URL, key or secret.
 */
export function readLiveKitChapterJoinConfig(
  env: Record<string, string | undefined> = process.env,
): LiveKitChapterJoinConfig | null {
  return readLiveKitLobbyConfig(env);
}

export function isChapterRole(value: unknown): value is ChapterRole {
  return value === "remote" || value === "child";
}

export function isChapterEnvironment(value: unknown): value is ChapterEnvironment {
  return value === "development" || value === "test";
}

function identityPatternFor(role: ChapterRole): RegExp {
  return role === "remote" ? remoteIdentityPattern : childIdentityPattern;
}

function isCanonicalJoinGrant(input: {
  environment: ChapterEnvironment;
  roomName: string;
  role: ChapterRole;
  identity: string;
}): boolean {
  if (!isChapterEnvironment(input.environment) || !isChapterRole(input.role)) return false;
  if (!chapterRoomNamePattern.test(input.roomName)) return false;
  if (!input.roomName.startsWith(`st-chapter-${input.environment}-`)) return false;
  if (!chapterIdentityPattern.test(input.identity)) return false;
  return identityPatternFor(input.role).test(input.identity);
}

/** Full server-derived target, including the persisted provider room SID returned by Convex. */
export function isCanonicalChapterJoinTarget(input: {
  environment: ChapterEnvironment;
  roomName: string;
  roomSid: string;
  role: ChapterRole;
  identity: string;
}): boolean {
  return isCanonicalJoinGrant(input) && roomSidPattern.test(input.roomSid);
}

/** Structural subset so the real adapter can be exercised with a synthetic token double. */
export type ChapterAccessToken = {
  addGrant(grant: VideoGrant): void;
  toJwt(): Promise<string>;
};

export type ChapterAccessTokenFactory = (
  apiKey: string,
  apiSecret: string,
  options: { identity: string; ttl: number },
) => ChapterAccessToken;

export type ChapterJoinMedia = {
  serverUrl: string;
  signJoinToken(input: {
    environment: ChapterEnvironment;
    roomName: string;
    role: ChapterRole;
    identity: string;
    nowMs: number;
  }): Promise<{ token: string; expiresAt: number }>;
};

/** Every capability is denied explicitly; only `roomJoin` for the exact room is granted. */
function joinOnlyGrant(room: string): VideoGrant {
  return {
    room,
    roomJoin: true,
    roomCreate: false,
    roomList: false,
    roomRecord: false,
    roomAdmin: false,
    ingressAdmin: false,
    canPublish: false,
    canPublishSources: [],
    canSubscribe: false,
    canPublishData: false,
    canUpdateOwnMetadata: false,
    hidden: false,
    recorder: false,
    agent: false,
    canSubscribeMetrics: false,
    canManageAgentSession: false,
  };
}

export function createLiveKitChapterJoinProvider(
  config: LiveKitChapterJoinConfig,
  dependencies: { createAccessToken?: ChapterAccessTokenFactory } = {},
): ChapterJoinMedia {
  const createAccessToken =
    dependencies.createAccessToken ??
    ((apiKey, apiSecret, options) => new AccessToken(apiKey, apiSecret, options));

  return {
    serverUrl: config.serverUrl,

    async signJoinToken({ environment, roomName, role, identity, nowMs }) {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
        throw new Error("chapter_join_invalid");
      }
      if (!isCanonicalJoinGrant({ environment, roomName, role, identity })) {
        throw new Error("chapter_join_invalid");
      }
      const token = createAccessToken(config.apiKey, config.apiSecret, {
        identity,
        ttl: chapterJoinTokenTtlSeconds,
      });
      token.addGrant(joinOnlyGrant(roomName));
      return {
        token: await token.toJwt(),
        expiresAt: nowMs + chapterJoinTokenTtlSeconds * 1000,
      };
    },
  };
}

const actionEnvelopeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("success"), value: z.unknown() }),
  z.object({
    status: z.literal("error"),
    errorData: z
      .object({ code: z.string().max(128) })
      .optional()
      .catch(undefined),
  }),
]);

const chapterAccessSchema = z
  .object({
    callId: z.string().regex(opaqueId),
    version: z.number().int().positive().safe(),
    authorityRevision: z.number().int().positive().safe(),
    role: z.enum(["remote", "child"]),
    roomName: z.string().min(1).max(300).regex(chapterRoomNamePattern),
    roomSid: z.string().regex(roomSidPattern),
    identity: z.string().min(1).max(340).regex(chapterIdentityPattern),
  })
  .strict();

export type ChapterAccess = z.infer<typeof chapterAccessSchema>;

export type ChapterAccessFailure = {
  ok: false;
  status: 403 | 409 | 503;
  code: string;
};

export type ChapterAccessResult = { ok: true; value: ChapterAccess } | ChapterAccessFailure;

export type ChapterBridgeConfig = { convexUrl: string };

export function readChapterAccessConfig(
  env: Record<string, string | undefined> = process.env,
): ChapterBridgeConfig | null {
  const convexUrl = normalizeConvexCloudUrl(env.NEXT_PUBLIC_CONVEX_URL, { allowLocal: true });
  return convexUrl === null ? null : { convexUrl };
}

function failure(status: ChapterAccessFailure["status"], code: string): ChapterAccessFailure {
  return { ok: false, status, code };
}

/**
 * A Convex application error is never surfaced verbatim. Version/authority races are a conflict;
 * explicit unavailability is retryable; every authentication, participant, consent, entitlement,
 * deletion, closure and readiness denial stays an opaque 403.
 */
function mapConvexError(code: string | undefined): ChapterAccessFailure {
  if (typeof code !== "string") {
    return failure(503, "media_authorization_unavailable");
  }
  if (/(?:_version_conflict|_authority_changed|_conflict)$/.test(code)) {
    return failure(409, "media_authorization_conflict");
  }
  if (/_unavailable$/.test(code)) {
    return failure(503, "media_authorization_unavailable");
  }
  return failure(403, "media_authorization_denied");
}

async function readBoundedText(response: Response): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      if (value === undefined) continue;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}

/**
 * Invokes the authenticated `chapterAccess:authorize` Convex action through the same-origin
 * `/api/action` boundary with the session-bound Convex token. The body carries only the call and
 * the expected versions; it never carries a role, identity, room, token or purpose.
 */
export async function requestChapterAccess(input: {
  config: ChapterBridgeConfig;
  token: string;
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  fetchImpl?: typeof fetch;
}): Promise<ChapterAccessResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const attempt = (async (): Promise<ChapterAccessResult> => {
    try {
      const response = await (input.fetchImpl ?? fetch)(`${input.config.convexUrl}/api/action`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          path: "chapterAccess:authorize",
          args: [
            {
              callId: input.callId,
              expectedCallVersion: input.expectedCallVersion,
              expectedAuthorityRevision: input.expectedAuthorityRevision,
            },
          ],
          format: "convex_encoded_json",
        }),
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => undefined);
        return failure(403, "media_authorization_denied");
      }

      const text = await readBoundedText(response);
      if (text === null) return failure(503, "media_authorization_unavailable");

      let envelope: z.infer<typeof actionEnvelopeSchema>;
      try {
        envelope = actionEnvelopeSchema.parse(JSON.parse(text));
      } catch {
        return failure(503, "media_authorization_unavailable");
      }
      if (envelope.status === "error") return mapConvexError(envelope.errorData?.code);
      if (!response.ok) return failure(503, "media_authorization_unavailable");

      const parsed = chapterAccessSchema.safeParse(envelope.value);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : failure(503, "media_authorization_unavailable");
    } catch {
      return failure(503, "media_authorization_unavailable");
    }
  })();

  const deadline = new Promise<ChapterAccessResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(failure(503, "media_authorization_unavailable"));
    }, chapterAccessTimeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });

  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
