/**
 * Server-only configuration for the adult reverification issuer.
 *
 * This module deliberately reads from the supplied server environment instead of any client
 * bundle. Issuance is provisionally limited to development and test deployments; preview and
 * production are disabled until ADR-031 is accepted and the paired consumer is verified.
 */

export type ReverificationEnvironment = "development" | "test";

export type ReverificationConfig = {
  environment: ReverificationEnvironment;
  /** Server-only STORYTIME_REAUTH_SECRET; at least 256 bits of UTF-8 key material. */
  secret: string;
  /** Server-only Clerk backend secret used by the Clerk SDK to verify session tokens. */
  clerkSecretKey: string;
  /** Exact trusted Clerk issuer (https origin) resolved from CLERK_JWT_ISSUER_DOMAIN. */
  issuer: string;
  /** Trusted web origins for authorized-party checks; null when not configured. */
  webOrigins: readonly string[] | null;
  /** Convex's configured Clerk application ID. */
  convexAudience: "convex";
};

export type ReverificationConfigResult =
  | { ok: true; config: ReverificationConfig }
  | { ok: false; code: "reverification_disabled" | "reverification_unavailable" };

const disabledEnvironments = new Set(["preview", "production"]);
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

function nonEmptyTrimmed(value: string | undefined, maxLength: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return null;
  if (value !== value.trim()) return null;
  return value;
}

function readSecret(value: string | undefined): string | null {
  const secret = nonEmptyTrimmed(value, 4096);
  if (secret === null) return null;
  return new TextEncoder().encode(secret).byteLength >= 32 ? secret : null;
}

function readOrigin(value: string, allowLoopbackHttp: boolean): string | null {
  if (value !== value.trim() || value.length === 0) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const loopback = url.protocol === "http:" && loopbackHosts.has(url.hostname);
  if (url.protocol !== "https:" && !(allowLoopbackHttp && loopback)) return null;
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.port === "0"
  ) {
    return null;
  }
  return url.origin;
}

/** Normalizes a configured issuer or a signed `iss` claim to a comparable https origin. */
export function normalizeIssuer(value: string | undefined): string | null {
  const issuer = nonEmptyTrimmed(value, 512);
  if (issuer === null) return null;
  return readOrigin(issuer, false);
}

/** Normalizes a trusted web origin or a signed `azp` claim. Loopback http is development-only. */
export function normalizeWebOrigin(value: string | undefined): string | null {
  const origin = nonEmptyTrimmed(value, 512);
  if (origin === null) return null;
  return readOrigin(origin, true);
}

function readWebOrigins(value: string | undefined): readonly string[] | null {
  const raw = nonEmptyTrimmed(value, 2048);
  if (raw === null) return null;
  const parts = raw.split(",");
  if (parts.length > 8) return null;
  const origins = new Set<string>();
  for (const part of parts) {
    const origin = readOrigin(part.trim(), true);
    if (origin === null) return null;
    origins.add(origin);
  }
  return origins.size > 0 ? [...origins] : null;
}

export function readReverificationConfig(
  env: Record<string, string | undefined> = process.env,
): ReverificationConfigResult {
  const environment = env.APP_ENV;
  if (environment !== undefined && disabledEnvironments.has(environment)) {
    return { ok: false, code: "reverification_disabled" };
  }
  if (environment !== "development" && environment !== "test") {
    return { ok: false, code: "reverification_unavailable" };
  }

  const secret = readSecret(env.STORYTIME_REAUTH_SECRET);
  const clerkSecretKey = nonEmptyTrimmed(env.CLERK_SECRET_KEY, 4096);
  const issuer = normalizeIssuer(env.CLERK_JWT_ISSUER_DOMAIN);
  if (secret === null || clerkSecretKey === null || issuer === null) {
    return { ok: false, code: "reverification_unavailable" };
  }

  return {
    ok: true,
    config: {
      environment,
      secret,
      clerkSecretKey,
      issuer,
      webOrigins: readWebOrigins(env.STORYTIME_WEB_ORIGINS),
      convexAudience: "convex",
    },
  };
}
