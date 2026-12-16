import { auth } from "@clerk/nextjs/server";
import { z } from "zod";
import { normalizeIssuer } from "../../adult/reverification/config";
import {
  authorizeAdultLobbyAccess,
  bindAdultLobbyRoom,
  readBridgeConfig,
  requestAdultLobbyProvisioning,
  type BridgeConfig,
} from "./bridge";
import {
  chapterJoinTokenTtlSeconds,
  createLiveKitChapterJoinProvider,
  isCanonicalChapterJoinTarget,
  readChapterAccessConfig,
  readLiveKitChapterJoinConfig,
  requestChapterAccess,
  type ChapterBridgeConfig,
  type ChapterJoinMedia,
} from "./chapter";
import {
  createLiveKitLobbyProvider,
  LobbyProviderError,
  readLiveKitLobbyConfig,
  type AdultLobbyMedia,
} from "./provider";
import {
  consumeTokenRateLimit,
  tokenClientWindowLimit,
  tokenRateLimitKey,
  tokenSubjectWindowLimit,
} from "./rate-limit";

/**
 * Adult-lobby token issuance (ST-205), development/test only.
 *
 * Two credential carriers are supported at the same endpoint:
 *
 * - The web client uses Clerk's ambient browser session cookie. Because that credential is sent
 *   automatically by the browser, the request must prove a same-origin document context.
 * - The native client sends its Clerk session token as a bearer credential. It has no ambient
 *   browser credential, so no browser origin is required, but the bearer is verified with the
 *   Clerk SDK and must carry a Convex audience bound to the same verified session.
 *
 * The credential carrier decides the flow. A missing Origin is never interpreted as "native"; a
 * bearer request without an Origin is native because it presented a bearer. A request that presents
 * both carriers is rejected instead of choosing one.
 *
 * The request is a call binding, never a participant assertion. Convex derives the adult, device,
 * role and identity from the verified Clerk session and rechecks current claim/authority before
 * provisioning and again immediately before this handler signs. The LiveKit adapter only ever sees
 * the server-authoritative room name, room SID and identity.
 */

const maxBodyBytes = 1024;
const maxTokenLength = 8_192;
const maxClerkSecretLength = 4_096;
const opaqueCallId = /^[A-Za-z0-9_-]{1,256}$/;
const clerkSessionId = /^sess_[A-Za-z0-9]{1,128}$/;
const nativeBearer = /^Bearer ([A-Za-z0-9._~+/=-]{1,8192})$/i;
const convexAudience = "convex";
const clerkVerificationTimeoutMs = 5_000;

const legacyRequestSchema = z
  .object({
    sessionId: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-zA-Z0-9_-]+$/),
  })
  .strict();
const lobbyRequestSchema = z
  .object({
    callId: z.string().regex(opaqueCallId),
    expectedCallVersion: z.number().int().positive().safe(),
    expectedAuthorityRevision: z.number().int().positive().safe(),
  })
  .strict();
/**
 * Chapter joins require an explicit purpose so a lobby grant can never be reused as chapter
 * authority (or the reverse). The purpose is a server-side discriminator only; it is not sent to
 * Convex. The lobby body intentionally stays purpose-free.
 */
const chapterRequestSchema = z
  .object({
    purpose: z.literal("chapter"),
    callId: z.string().regex(opaqueCallId),
    expectedCallVersion: z.number().int().positive().safe(),
    expectedAuthorityRevision: z.number().int().positive().safe(),
  })
  .strict();

const epochSeconds = z
  .number()
  .int()
  .positive()
  .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000));
const signedSessionClaimsSchema = z
  .object({
    iss: z.string().min(1).max(512),
    sub: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
    sid: z.string().regex(clerkSessionId),
    iat: epochSeconds,
    exp: epochSeconds,
    aud: z.unknown().optional(),
  })
  .passthrough();

const responseHeaders = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  vary: "authorization, cookie",
};

function errorResponse(
  status: number,
  error: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return Response.json({ error }, { status, headers: { ...responseHeaders, ...extraHeaders } });
}

function isJsonContentType(value: string | null): boolean {
  return value !== null && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(value.trim());
}

async function readBoundedBody(request: Request): Promise<string | null> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      bytes += value.byteLength;
      if (bytes > maxBodyBytes) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    return null;
  }
}

/**
 * Browser requests use an ambient Clerk cookie, so the Origin must name this exact server and any
 * fetch metadata must be same-origin. Requests without an Origin are rejected rather than inferred.
 */
function hasTrustedOrigin(request: Request): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

/**
 * A native bearer is not an ambient credential, so an absent Origin is valid. A present Origin and
 * any fetch metadata still have to describe this exact server, never a cross-site caller.
 */
function hasTrustedNativeOrigin(request: Request): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function hasAmbientCookie(request: Request): boolean {
  const cookie = request.headers.get("cookie");
  return cookie !== null && cookie.trim().length > 0;
}

type NativeCredential =
  { kind: "absent" } | { kind: "bearer"; token: string } | { kind: "invalid" };

/**
 * Presence of the Authorization header selects the native credential carrier. A malformed value is
 * never downgraded to the cookie flow, and a cookie is never consulted to complete a bearer request.
 */
function readNativeCredential(request: Request): NativeCredential {
  const header = request.headers.get("authorization");
  if (header === null) return { kind: "absent" };
  const match = nativeBearer.exec(header);
  return match ? { kind: "bearer", token: match[1] } : { kind: "invalid" };
}

function clientAddress(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  if (first) return first;
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}

type ClerkSession = Awaited<ReturnType<typeof auth>>;

function hasConvexAudience(value: unknown): boolean {
  return (
    value === convexAudience ||
    (Array.isArray(value) &&
      value.every((entry) => typeof entry === "string") &&
      value.includes(convexAudience))
  );
}

async function readSessionToken(session: ClerkSession): Promise<string | null> {
  try {
    const token = hasConvexAudience(session.sessionClaims?.aud)
      ? await session.getToken()
      : await session.getToken({ template: convexAudience });
    return typeof token === "string" && token.length > 0 && token.length <= maxTokenLength
      ? token
      : null;
  } catch {
    return null;
  }
}

/**
 * Structural subset of the Clerk server SDK used by the native flow. Dependencies are injectable so
 * the authorization boundary can be exercised with deterministic synthetic tokens.
 */
export type ClerkSdk = {
  verifyToken: typeof import("@clerk/nextjs/server").verifyToken;
  clerkClient(): Promise<{
    sessions: {
      getToken(
        sessionId: string,
        template?: string,
        expiresInSeconds?: number,
      ): Promise<{ jwt?: string }>;
    };
  }>;
};

type NativeClerkConfig = {
  secretKey: string;
  issuer: string;
};

type NativeSessionClaims = {
  subject: string;
  sessionId: string;
  audience: unknown;
};

type ClerkTokenResult<T> =
  { ok: true; value: T } | { ok: false; reason: "unavailable" | "invalid" };

function readNativeClerkConfig(env: Record<string, string | undefined>): NativeClerkConfig | null {
  const secretKey = env.CLERK_SECRET_KEY;
  if (
    typeof secretKey !== "string" ||
    secretKey.length === 0 ||
    secretKey.length > maxClerkSecretLength ||
    secretKey !== secretKey.trim()
  ) {
    return null;
  }
  const issuer = normalizeIssuer(env.CLERK_JWT_ISSUER_DOMAIN);
  return issuer === null ? null : { secretKey, issuer };
}

async function loadClerkSdk(): Promise<ClerkSdk | null> {
  try {
    const sdk = await import("@clerk/nextjs/server");
    if (typeof sdk.verifyToken !== "function" || typeof sdk.clerkClient !== "function") {
      return null;
    }
    return { verifyToken: sdk.verifyToken, clerkClient: sdk.clerkClient };
  } catch {
    return null;
  }
}

function withClerkTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("native_lobby_token_timeout")),
      clerkVerificationTimeoutMs,
    );
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

// Clerk's public verifier throws with a reason. Key-fetch, configuration and timeout failures
// fall outside these credential rejections.
const invalidClerkTokenReasons = new Set([
  "token-expired",
  "token-invalid",
  "token-invalid-algorithm",
  "token-invalid-authorized-parties",
  "token-invalid-signature",
  "token-not-active-yet",
  "token-iat-in-the-future",
  "token-verification-failed",
  "jwk-kid-mismatch",
]);

function readNativeSessionClaims(value: unknown, issuer: string): NativeSessionClaims | null {
  const parsed = signedSessionClaimsSchema.safeParse(value);
  if (!parsed.success) return null;
  const signedIssuer = normalizeIssuer(parsed.data.iss);
  if (signedIssuer === null || signedIssuer !== issuer) return null;
  if (parsed.data.exp <= parsed.data.iat) return null;
  return {
    subject: parsed.data.sub,
    sessionId: parsed.data.sid,
    audience: parsed.data.aud,
  };
}

async function verifyNativeSession(input: {
  token: string;
  config: NativeClerkConfig;
  clerk: ClerkSdk;
  audience?: string;
}): Promise<ClerkTokenResult<NativeSessionClaims>> {
  try {
    const verified = await withClerkTimeout(
      input.clerk.verifyToken(input.token, {
        secretKey: input.config.secretKey,
        ...(input.audience === undefined ? {} : { audience: input.audience }),
      }),
    );
    const claims = readNativeSessionClaims(verified, input.config.issuer);
    return claims === null ? { ok: false, reason: "invalid" } : { ok: true, value: claims };
  } catch (error) {
    const invalid =
      error instanceof Error &&
      "reason" in error &&
      typeof error.reason === "string" &&
      invalidClerkTokenReasons.has(error.reason);
    return { ok: false, reason: invalid ? "invalid" : "unavailable" };
  }
}

/**
 * Exchanges a verified native Clerk session token for a Convex-audience token minted for that exact
 * session. The minted token is verified again and its `sub`/`sid` must match the verified session,
 * so the provider transaction cannot be spliced onto a different actor or session.
 */
async function mintSessionBoundConvexToken(input: {
  session: NativeSessionClaims;
  config: NativeClerkConfig;
  clerk: ClerkSdk;
}): Promise<ClerkTokenResult<string>> {
  let token: string | undefined;
  try {
    const client = await withClerkTimeout(input.clerk.clerkClient());
    const minted = await withClerkTimeout(
      client.sessions.getToken(input.session.sessionId, convexAudience),
    );
    token = minted.jwt;
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (typeof token !== "string" || token.length === 0 || token.length > maxTokenLength) {
    return { ok: false, reason: "unavailable" };
  }

  const verified = await verifyNativeSession({ ...input, token, audience: convexAudience });
  if (!verified.ok) return verified;
  const claims = verified.value;
  if (
    !hasConvexAudience(claims.audience) ||
    claims.subject !== input.session.subject ||
    claims.sessionId !== input.session.sessionId
  ) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, value: token };
}

type CarrierOutcome = { ok: true; convexToken: string } | { ok: false; response: Response };

function clerkTokenError(reason: "invalid" | "unavailable"): CarrierOutcome {
  return {
    ok: false,
    response:
      reason === "invalid"
        ? errorResponse(401, "unauthorized")
        : errorResponse(503, "media_authorization_unavailable"),
  };
}

/**
 * Resolves a session-bound Convex token for the native bearer carrier, consuming the shared rate
 * limits and rejecting every malformed, expired or cross-session credential before the boundary.
 */
async function resolveNativeConvexToken(input: {
  request: Request;
  bearer: string;
  env: Record<string, string | undefined>;
  nowMs: number;
  clerk: ClerkSdk | null | undefined;
}): Promise<CarrierOutcome> {
  const clerkConfig = readNativeClerkConfig(input.env);
  if (!clerkConfig) {
    return { ok: false, response: errorResponse(503, "media_authorization_unavailable") };
  }

  const clientDecision = consumeTokenRateLimit(
    tokenRateLimitKey("client", clientAddress(input.request)),
    tokenClientWindowLimit,
    input.nowMs,
  );
  if (!clientDecision.allowed) {
    return {
      ok: false,
      response: errorResponse(429, "rate_limited", {
        "retry-after": String(clientDecision.retryAfterSeconds),
      }),
    };
  }

  const clerk = input.clerk === undefined ? await loadClerkSdk() : input.clerk;
  if (!clerk) {
    return { ok: false, response: errorResponse(503, "media_authorization_unavailable") };
  }
  const verified = await verifyNativeSession({
    token: input.bearer,
    config: clerkConfig,
    clerk,
  });
  if (!verified.ok) return clerkTokenError(verified.reason);
  const nativeSession = verified.value;

  const subjectDecision = consumeTokenRateLimit(
    tokenRateLimitKey("subject", `${nativeSession.subject}\u0000${nativeSession.sessionId}`),
    tokenSubjectWindowLimit,
    input.nowMs,
  );
  if (!subjectDecision.allowed) {
    return {
      ok: false,
      response: errorResponse(429, "rate_limited", {
        "retry-after": String(subjectDecision.retryAfterSeconds),
      }),
    };
  }

  // A Convex-audience session token is already bound to the verified session. Otherwise mint a
  // token for the exact verified `sid` and verify the minted audience/session before using it.
  if (hasConvexAudience(nativeSession.audience)) {
    return { ok: true, convexToken: input.bearer };
  }
  const minted = await mintSessionBoundConvexToken({
    session: nativeSession,
    config: clerkConfig,
    clerk,
  });
  if (!minted.ok) return clerkTokenError(minted.reason);
  return { ok: true, convexToken: minted.value };
}

/** Resolves the same session-bound Convex token for the ambient browser cookie carrier. */
async function resolveBrowserConvexToken(input: {
  request: Request;
  session: ClerkSession | null;
  nowMs: number;
}): Promise<CarrierOutcome> {
  const clientDecision = consumeTokenRateLimit(
    tokenRateLimitKey("client", clientAddress(input.request)),
    tokenClientWindowLimit,
    input.nowMs,
  );
  if (!clientDecision.allowed) {
    return {
      ok: false,
      response: errorResponse(429, "rate_limited", {
        "retry-after": String(clientDecision.retryAfterSeconds),
      }),
    };
  }

  const browserSession = input.session;
  if (!browserSession?.userId) {
    return { ok: false, response: errorResponse(401, "unauthorized") };
  }
  const subjectDecision = consumeTokenRateLimit(
    tokenRateLimitKey("subject", `${browserSession.userId}\u0000${browserSession.sessionId ?? ""}`),
    tokenSubjectWindowLimit,
    input.nowMs,
  );
  if (!subjectDecision.allowed) {
    return {
      ok: false,
      response: errorResponse(429, "rate_limited", {
        "retry-after": String(subjectDecision.retryAfterSeconds),
      }),
    };
  }

  const convexToken = await readSessionToken(browserSession);
  if (!convexToken) {
    return { ok: false, response: errorResponse(401, "unauthorized") };
  }
  return { ok: true, convexToken };
}

type ChapterBinding = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};

/**
 * Chapter join issuance. Convex authorizes the current adult, family, chapter readiness, recording
 * authority and role, and returns only the role-specific identity and room for that exact call
 * revision. This handler rechecks the call binding and canonical target, then signs a join-only
 * token; any mismatch or malformed boundary result denies without signing.
 */
async function issueChapterToken(input: {
  request: Request;
  session: ClerkSession | null;
  native: NativeCredential;
  binding: ChapterBinding;
  environment: "development" | "test";
  provider: ChapterJoinMedia;
  accessConfig: ChapterBridgeConfig;
  fetchImpl: typeof fetch;
  nowMs: number;
  env: Record<string, string | undefined>;
  clerk: ClerkSdk | null | undefined;
}): Promise<Response> {
  const resolved =
    input.native.kind === "bearer"
      ? await resolveNativeConvexToken({
          request: input.request,
          bearer: input.native.token,
          env: input.env,
          nowMs: input.nowMs,
          clerk: input.clerk,
        })
      : await resolveBrowserConvexToken({
          request: input.request,
          session: input.session,
          nowMs: input.nowMs,
        });
  if (!resolved.ok) return resolved.response;

  const access = await requestChapterAccess({
    config: input.accessConfig,
    token: resolved.convexToken,
    ...input.binding,
    fetchImpl: input.fetchImpl,
  });
  if (!access.ok) return errorResponse(access.status, access.code);

  const granted = access.value;
  if (
    granted.callId !== input.binding.callId ||
    granted.version !== input.binding.expectedCallVersion ||
    granted.authorityRevision !== input.binding.expectedAuthorityRevision
  ) {
    return errorResponse(409, "media_authorization_conflict");
  }
  if (
    !isCanonicalChapterJoinTarget({
      environment: input.environment,
      roomName: granted.roomName,
      roomSid: granted.roomSid,
      role: granted.role,
      identity: granted.identity,
    })
  ) {
    return errorResponse(503, "media_authorization_unavailable");
  }

  try {
    const signed = await input.provider.signJoinToken({
      environment: input.environment,
      roomName: granted.roomName,
      role: granted.role,
      identity: granted.identity,
      nowMs: input.nowMs,
    });
    if (
      signed.token.length === 0 ||
      signed.token.length > maxTokenLength ||
      !Number.isSafeInteger(signed.expiresAt) ||
      signed.expiresAt <= input.nowMs ||
      signed.expiresAt > input.nowMs + chapterJoinTokenTtlSeconds * 1000
    ) {
      return errorResponse(503, "media_authorization_unavailable");
    }
    return Response.json(
      { token: signed.token, serverUrl: input.provider.serverUrl, expiresAt: signed.expiresAt },
      { status: 200, headers: responseHeaders },
    );
  } catch {
    return errorResponse(503, "media_authorization_unavailable");
  }
}

type LobbyBinding = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};

/**
 * Shared issuance path. Both credential carriers converge here with a server-derived Convex token
 * that is used unchanged for provisioning, provider-evidence binding and final authorization.
 */
async function issueLobbyToken(input: {
  convexToken: string;
  binding: LobbyBinding;
  environment: "development" | "test";
  provider: AdultLobbyMedia;
  bridgeConfig: BridgeConfig;
  fetchImpl: typeof fetch;
  nowMs: number;
}): Promise<Response> {
  const { convexToken, binding, environment, provider, bridgeConfig, fetchImpl, nowMs } = input;

  const provisioning = await requestAdultLobbyProvisioning({
    config: bridgeConfig,
    token: convexToken,
    ...binding,
    fetchImpl,
  });
  if (!provisioning.ok) return errorResponse(provisioning.status, provisioning.code);
  const grant = provisioning.value;
  if (
    grant.callId !== binding.callId ||
    !grant.roomName.startsWith(`st-lobby-${environment}-`) ||
    (grant.stage === "provision" && grant.roomSid !== null) ||
    (grant.stage === "bound" && grant.roomSid === null)
  ) {
    return errorResponse(409, "media_authorization_conflict");
  }

  let confirmed: { roomSid: string; created: boolean };
  try {
    confirmed = await provider.ensureRoom({
      roomName: grant.roomName,
      ...(grant.roomSid === null ? {} : { expectedRoomSid: grant.roomSid }),
    });
  } catch (error) {
    return error instanceof LobbyProviderError && error.code === "conflict"
      ? errorResponse(409, "media_authorization_conflict")
      : errorResponse(503, "media_authorization_unavailable");
  }

  if (grant.stage === "provision") {
    const bound = await bindAdultLobbyRoom({
      config: bridgeConfig,
      ...binding,
      roomSid: confirmed.roomSid,
      fetchImpl,
    });
    if (!bound.ok) {
      // Only a definitive rejection proves the transaction did not commit. Ambiguous outcomes
      // keep the room so a retry can reuse the deterministic name.
      if (bound.definitive && confirmed.created) await provider.discardRoom(grant.roomName);
      return errorResponse(bound.status, bound.code);
    }
  } else if (grant.roomSid !== confirmed.roomSid) {
    return errorResponse(409, "media_authorization_conflict");
  }

  const access = await authorizeAdultLobbyAccess({
    config: bridgeConfig,
    token: convexToken,
    ...binding,
    fetchImpl,
  });
  if (!access.ok) return errorResponse(access.status, access.code);
  const granted = access.value;
  if (
    granted.callId !== binding.callId ||
    granted.role !== grant.role ||
    granted.roomName !== grant.roomName ||
    granted.roomSid !== confirmed.roomSid ||
    granted.authorityRevision !== binding.expectedAuthorityRevision ||
    !granted.identity.startsWith(`${granted.role}-`)
  ) {
    return errorResponse(409, "media_authorization_conflict");
  }

  try {
    const signed = await provider.signAccessToken({
      roomName: granted.roomName,
      identity: granted.identity,
      nowMs,
    });
    if (signed.token.length === 0 || signed.token.length > maxTokenLength) {
      return errorResponse(503, "media_authorization_unavailable");
    }
    return Response.json(
      { token: signed.token, serverUrl: provider.serverUrl, expiresAt: signed.expiresAt },
      { status: 200, headers: responseHeaders },
    );
  } catch {
    return errorResponse(503, "media_authorization_unavailable");
  }
}

export type TokenHandlerDependencies = {
  provider?: AdultLobbyMedia;
  chapterProvider?: ChapterJoinMedia;
  fetchImpl?: typeof fetch;
  now?: () => number;
  env?: Record<string, string | undefined>;
  /** Explicit null simulates an unavailable Clerk SDK; undefined loads the installed SDK. */
  clerk?: ClerkSdk | null;
};

export async function handleTokenRequest(
  request: Request,
  dependencies: TokenHandlerDependencies = {},
): Promise<Response> {
  const env = dependencies.env ?? process.env;
  const native = readNativeCredential(request);

  let session: ClerkSession | null = null;
  if (native.kind === "invalid") return errorResponse(401, "unauthorized");
  if (native.kind === "bearer") {
    // A request that presents both a bearer and an ambient cookie is ambiguous. Reject it instead
    // of letting one carrier silently win.
    if (hasAmbientCookie(request)) return errorResponse(401, "unauthorized");
  } else {
    try {
      session = await auth();
    } catch {
      return errorResponse(401, "unauthorized");
    }
    if (!session?.userId) return errorResponse(401, "unauthorized");
  }

  if (!isJsonContentType(request.headers.get("content-type"))) {
    return errorResponse(415, "unsupported_media_type");
  }
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > maxBodyBytes) {
      return errorResponse(413, "payload_too_large");
    }
  }
  const bodyText = await readBoundedBody(request);
  if (bodyText === null) return errorResponse(413, "payload_too_large");

  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return errorResponse(400, "invalid_json");
  }

  // Retained legacy denial: a caller-selected session can never authorize adult-lobby media.
  if (legacyRequestSchema.safeParse(body).success) {
    return errorResponse(503, "media_authorization_unavailable");
  }

  // An explicit purpose selects the chapter flow; a purpose-free body stays the lobby request. A
  // body that names any other purpose is never treated as a lobby request.
  const chapterIntent =
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    Object.hasOwn(body, "purpose");
  if (chapterIntent) {
    const chapterParsed = chapterRequestSchema.safeParse(body);
    if (!chapterParsed.success) return errorResponse(400, "invalid_request");

    const chapterEnvironment = env.APP_ENV;
    if (chapterEnvironment !== "development" && chapterEnvironment !== "test") {
      return errorResponse(404, "not_found");
    }

    if (native.kind === "bearer") {
      if (!hasTrustedNativeOrigin(request)) return errorResponse(403, "origin_rejected");
    } else {
      const chapterSessionId =
        typeof session?.sessionId === "string" && clerkSessionId.test(session.sessionId)
          ? session.sessionId
          : null;
      if (!chapterSessionId) return errorResponse(401, "unauthorized");
      if (!hasTrustedOrigin(request)) return errorResponse(403, "origin_rejected");
    }

    const chapterConfig = readLiveKitChapterJoinConfig(env);
    const accessConfig = readChapterAccessConfig(env);
    if (!chapterConfig || !accessConfig) {
      return errorResponse(503, "media_authorization_unavailable");
    }
    const chapterNowMs = (dependencies.now ?? Date.now)();
    if (!Number.isSafeInteger(chapterNowMs) || chapterNowMs < 0) {
      return errorResponse(503, "media_authorization_unavailable");
    }

    return issueChapterToken({
      request,
      session,
      native,
      binding: {
        callId: chapterParsed.data.callId,
        expectedCallVersion: chapterParsed.data.expectedCallVersion,
        expectedAuthorityRevision: chapterParsed.data.expectedAuthorityRevision,
      },
      environment: chapterEnvironment,
      provider: dependencies.chapterProvider ?? createLiveKitChapterJoinProvider(chapterConfig),
      accessConfig,
      fetchImpl: dependencies.fetchImpl ?? fetch,
      nowMs: chapterNowMs,
      env,
      clerk: dependencies.clerk,
    });
  }

  const parsed = lobbyRequestSchema.safeParse(body);
  if (!parsed.success) return errorResponse(400, "invalid_request");

  const environment = env.APP_ENV;
  if (environment !== "development" && environment !== "test") {
    return errorResponse(404, "not_found");
  }

  if (native.kind === "bearer") {
    if (!hasTrustedNativeOrigin(request)) return errorResponse(403, "origin_rejected");
  } else {
    const sessionId =
      typeof session?.sessionId === "string" && clerkSessionId.test(session.sessionId)
        ? session.sessionId
        : null;
    if (!sessionId) return errorResponse(401, "unauthorized");
    if (!hasTrustedOrigin(request)) return errorResponse(403, "origin_rejected");
  }

  const providerConfig = readLiveKitLobbyConfig(env);
  const bridgeConfig: BridgeConfig | null = readBridgeConfig(env);
  if (!providerConfig || !bridgeConfig) {
    return errorResponse(503, "media_authorization_unavailable");
  }
  const nowMs = (dependencies.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    return errorResponse(503, "media_authorization_unavailable");
  }

  const provider = dependencies.provider ?? createLiveKitLobbyProvider(providerConfig);
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const binding: LobbyBinding = {
    callId: parsed.data.callId,
    expectedCallVersion: parsed.data.expectedCallVersion,
    expectedAuthorityRevision: parsed.data.expectedAuthorityRevision,
  };

  if (native.kind === "bearer") {
    const resolved = await resolveNativeConvexToken({
      request,
      bearer: native.token,
      env,
      nowMs,
      clerk: dependencies.clerk,
    });
    if (!resolved.ok) return resolved.response;

    return issueLobbyToken({
      convexToken: resolved.convexToken,
      binding,
      environment,
      provider,
      bridgeConfig,
      fetchImpl,
      nowMs,
    });
  }

  const resolved = await resolveBrowserConvexToken({ request, session, nowMs });
  if (!resolved.ok) return resolved.response;

  return issueLobbyToken({
    convexToken: resolved.convexToken,
    binding,
    environment,
    provider,
    bridgeConfig,
    fetchImpl,
    nowMs,
  });
}
