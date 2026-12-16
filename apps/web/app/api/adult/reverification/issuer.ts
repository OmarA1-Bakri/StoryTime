import { auth, verifyToken } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import {
  issueRecentAuthProof,
  recentAuthPayloadSchema,
  type RecentAuthCommand,
} from "@storytime/validators";
import { z } from "zod";
import {
  normalizeIssuer,
  normalizeWebOrigin,
  readReverificationConfig,
  type ReverificationConfig,
} from "./config";
import { consumeRateLimit, rateLimitKey, subjectWindowLimit } from "./rate-limit";

/**
 * Server-only issuance for the opaque, action-bound recent-authentication proof in ADR-031.
 *
 * Freshness claims are read only from a Clerk-signed session token that the Clerk SDK has verified.
 * The request body supplies the intended command, never a timestamp, factor age, session id or
 * identity. Convex consumes the proof atomically with the authorized write; this module performs
 * no domain reads or writes and logs nothing.
 */

const maxTokenLength = 8_192;
const epochSeconds = z
  .number()
  .int()
  .positive()
  .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000));
const opaqueClerkId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);

const signedSessionClaimsSchema = z
  .object({
    iss: z.string().min(1).max(512),
    sub: opaqueClerkId,
    sid: opaqueClerkId,
    iat: epochSeconds,
    exp: epochSeconds,
    fva: z.tuple([z.number().int().nonnegative().safe(), z.number().int().min(-1).safe()]),
    azp: z.string().min(1).max(512).optional(),
  })
  .passthrough();

type VerifiedSessionClaims = {
  issuer: string;
  subject: string;
  sid: string;
  iat: number;
  exp: number;
  fva: [number, number];
  audience: unknown;
};

export type IssuanceFailureCode =
  | "invalid_request"
  | "recent_authentication_required"
  | "reverification_disabled"
  | "reverification_unavailable"
  | "rate_limited";

type IssuanceFailure = { ok: false; code: IssuanceFailureCode; retryAfterSeconds?: number };
type IssuedProof = { ok: true; recentAuthProof: string };
export type IssuanceResult = IssuedProof | IssuanceFailure;

type TokenVerificationOptions = {
  /** Set only for the Convex-audience token minted from the same session. */
  audience?: string;
  /** Set for web-minted tokens: an `azp` claim, when present, must name a trusted web origin. */
  webOrigins?: readonly string[];
};

function readVerifiedClaims(
  value: unknown,
  config: ReverificationConfig,
  webOrigins?: readonly string[],
): VerifiedSessionClaims | null {
  const parsed = signedSessionClaimsSchema.safeParse(value);
  if (!parsed.success) return null;

  const issuer = normalizeIssuer(parsed.data.iss);
  if (issuer === null || issuer !== config.issuer) return null;
  if (parsed.data.exp <= parsed.data.iat) return null;

  const azp = parsed.data.azp ? normalizeWebOrigin(parsed.data.azp) : null;
  // Clerk omits azp on tokens minted without a frontend Origin (for example through the
  // server-side backend API). A present azp must still be a trusted web origin; the web
  // helper separately enforces the incoming server-action Origin.
  if (
    webOrigins !== undefined &&
    parsed.data.azp !== undefined &&
    (azp === null || !webOrigins.includes(azp))
  ) {
    return null;
  }

  return {
    issuer,
    subject: parsed.data.sub,
    sid: parsed.data.sid,
    iat: parsed.data.iat,
    exp: parsed.data.exp,
    fva: parsed.data.fva,
    audience: parsed.data.aud,
  };
}

async function verifySignedSessionToken(
  token: string,
  config: ReverificationConfig,
  options: TokenVerificationOptions,
): Promise<VerifiedSessionClaims | null> {
  if (token.length === 0 || token.length > maxTokenLength) return null;
  try {
    const verified = await verifyToken(token, {
      secretKey: config.clerkSecretKey,
      ...(options.audience === undefined ? {} : { audience: options.audience }),
    });
    return readVerifiedClaims(verified, config, options.webOrigins);
  } catch {
    return null;
  }
}

function parseCommand(value: unknown): RecentAuthCommand | null {
  const parsed = recentAuthPayloadSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function rateLimitSubject(subject: string, nowMs: number): IssuanceFailure | null {
  const decision = consumeRateLimit(rateLimitKey("subject", subject), subjectWindowLimit, nowMs);
  return decision.allowed
    ? null
    : { ok: false, code: "rate_limited", retryAfterSeconds: decision.retryAfterSeconds };
}

async function issueProof(
  command: RecentAuthCommand,
  claims: VerifiedSessionClaims,
  config: ReverificationConfig,
  nowMs: number,
): Promise<IssuanceResult> {
  const recentAuthProof = await issueRecentAuthProof({
    key: config.secret,
    identity: {
      issuer: claims.issuer,
      subject: claims.subject,
      sid: claims.sid,
    },
    environment: config.environment,
    action: command.action,
    payload: command.payload,
    claims: { fva: claims.fva, iat: claims.iat, exp: claims.exp },
    nowMs,
  });
  return recentAuthProof === null
    ? { ok: false, code: "recent_authentication_required" }
    : { ok: true, recentAuthProof };
}

/**
 * Issues a proof for a mobile request that presented its Clerk session token as a bearer token.
 * Bearer tokens are not ambient browser credentials, so no authorized party is inferred here.
 */
export async function issueMobileReverificationProof(input: {
  command: unknown;
  bearerToken: string;
  nowMs: number;
  env?: Record<string, string | undefined>;
}): Promise<IssuanceResult> {
  const configResult = readReverificationConfig(input.env ?? process.env);
  if (!configResult.ok) return { ok: false, code: configResult.code };
  const config = configResult.config;

  const command = parseCommand(input.command);
  if (command === null) return { ok: false, code: "invalid_request" };

  const claims = await verifySignedSessionToken(input.bearerToken, config, {});
  if (claims === null) return { ok: false, code: "recent_authentication_required" };

  const limited = rateLimitSubject(claims.subject, input.nowMs);
  if (limited !== null) return limited;

  return issueProof(command, claims, config, input.nowMs);
}

/**
 * The web helper is called from a server action, so the incoming Origin is the browser's
 * same-origin Server Action request. Next.js also rejects cross-origin Server Actions; this
 * explicit allowlist check keeps the issuer independent of that framework guard.
 */
async function hasTrustedWebRequestOrigin(origins: readonly string[]): Promise<boolean> {
  try {
    const store = await headers();
    const fetchSite = store.get("sec-fetch-site");
    if (fetchSite !== null && fetchSite !== "same-origin") return false;
    const origin = store.get("origin");
    if (origin === null) return false;
    const normalized = normalizeWebOrigin(origin);
    return normalized !== null && origins.includes(normalized);
  } catch {
    return false;
  }
}

type WebSessionInput = {
  expectedSession?: string;
  nowMs?: number;
  env?: Record<string, string | undefined>;
};

type WebIssuanceInput = WebSessionInput & { command: unknown };

function matchesAudience(value: unknown, audience: string): boolean {
  return (
    value === audience ||
    (Array.isArray(value) &&
      value.every((entry) => typeof entry === "string") &&
      value.includes(audience))
  );
}

type ClerkRequestSession = Awaited<ReturnType<typeof auth>>;

async function readFreshWebSession(
  config: ReverificationConfig,
  input: WebSessionInput,
): Promise<
  | {
      ok: true;
      session: ClerkRequestSession;
      sessionToken: string;
      claims: VerifiedSessionClaims;
      webOrigins: readonly string[];
    }
  | IssuanceFailure
> {
  if (config.webOrigins === null) return { ok: false, code: "reverification_unavailable" };
  if (!(await hasTrustedWebRequestOrigin(config.webOrigins))) {
    return { ok: false, code: "recent_authentication_required" };
  }

  let session: ClerkRequestSession;
  try {
    session = await auth();
  } catch {
    return { ok: false, code: "recent_authentication_required" };
  }
  if (!session.userId || !session.sessionId) {
    return { ok: false, code: "recent_authentication_required" };
  }

  let sessionToken: string | null;
  try {
    sessionToken = await session.getToken();
  } catch {
    return { ok: false, code: "recent_authentication_required" };
  }
  if (sessionToken === null) return { ok: false, code: "recent_authentication_required" };

  const claims = await verifySignedSessionToken(sessionToken, config, {
    webOrigins: config.webOrigins,
  });
  if (
    claims === null ||
    claims.subject !== session.userId ||
    claims.sid !== session.sessionId ||
    (input.expectedSession !== undefined && claims.sid !== input.expectedSession)
  ) {
    return { ok: false, code: "recent_authentication_required" };
  }

  const nowMs = input.nowMs ?? Date.now();
  const issuedAtMs = claims.iat * 1000;
  // ADR-031 reserves one minute for Clerk's whole-minute factor age. The proof issuer
  // independently enforces the same deadline before signing.
  const factorDeadline = issuedAtMs + (4 - claims.fva[0]) * 60_000;
  if (issuedAtMs > nowMs || !(nowMs < Math.min(factorDeadline, claims.exp * 1000))) {
    return { ok: false, code: "recent_authentication_required" };
  }
  return { ok: true, session, sessionToken, claims, webOrigins: config.webOrigins };
}

/** Checks a browser session before the action collects any activation data. */
export async function checkWebActionFreshness(
  input: WebSessionInput & { expectedSession: string },
): Promise<{ ok: true } | IssuanceFailure> {
  const configResult = readReverificationConfig(input.env ?? process.env);
  if (!configResult.ok) return { ok: false, code: configResult.code };
  if (!opaqueClerkId.safeParse(input.expectedSession).success) {
    return { ok: false, code: "recent_authentication_required" };
  }
  const session = await readFreshWebSession(configResult.config, input);
  return session.ok ? { ok: true } : session;
}

/**
 * Server-only authorization for a protected web mutation. Send the selected token to Convex
 * with the proof in the same server request and keep both out of the action response.
 */
export async function issueWebActionAuthorization(
  input: WebIssuanceInput,
): Promise<(IssuedProof & { convexToken: string }) | IssuanceFailure> {
  const configResult = readReverificationConfig(input.env ?? process.env);
  if (!configResult.ok) return { ok: false, code: configResult.code };
  const config = configResult.config;
  const command = parseCommand(input.command);
  if (command === null) return { ok: false, code: "invalid_request" };
  const verified = await readFreshWebSession(config, input);
  if (!verified.ok) return verified;
  const { session, sessionToken, claims, webOrigins } = verified;

  let convexToken = sessionToken;
  let convexClaims = claims;
  if (!matchesAudience(claims.audience, config.convexAudience)) {
    let templateToken: string | null;
    try {
      templateToken = await session.getToken({ template: config.convexAudience });
    } catch {
      return { ok: false, code: "reverification_unavailable" };
    }
    if (templateToken === null) return { ok: false, code: "reverification_unavailable" };

    const templateClaims = await verifySignedSessionToken(templateToken, config, {
      audience: config.convexAudience,
      webOrigins,
    });
    if (
      templateClaims === null ||
      !matchesAudience(templateClaims.audience, config.convexAudience) ||
      templateClaims.subject !== claims.subject ||
      templateClaims.sid !== claims.sid
    ) {
      return { ok: false, code: "recent_authentication_required" };
    }
    convexToken = templateToken;
    convexClaims = templateClaims;
  }

  const nowMs = input.nowMs ?? Date.now();
  if (convexClaims.iat * 1000 > nowMs || convexClaims.exp * 1000 <= nowMs) {
    return { ok: false, code: "recent_authentication_required" };
  }
  const limited = rateLimitSubject(claims.subject, nowMs);
  if (limited !== null) return limited;

  const issued = await issueProof(command, claims, config, nowMs);
  return issued.ok ? { ...issued, convexToken } : issued;
}

export async function issueWebActionProof(input: WebIssuanceInput): Promise<IssuanceResult> {
  const issued = await issueWebActionAuthorization(input);
  return issued.ok ? { ok: true, recentAuthProof: issued.recentAuthProof } : issued;
}
