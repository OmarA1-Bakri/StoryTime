import { verifyRecentAuthProof, type RecentAuthAction } from "@storytime/validators";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAdultSession } from "./childMode";
import { assert } from "./errors";

/**
 * Consumption side of ADR-031's adult reverification proof.
 *
 * Convex derives the binding from its own verified identity and from the mutation's actual
 * arguments, verifies the opaque HMAC proof with the deployment secret, then consumes the
 * SHA-256 digest of that proof in the same transaction as the authorized write. Only the digest
 * and a bounded retention deadline are persisted: never the proof, Clerk claims or command body.
 */

type Context = QueryCtx | MutationCtx;

/** The trusted-claim fallback window retained by the pre-ADR-031 contract. */
const trustedClaimTtlMs = 5 * 60 * 1000;

/**
 * Proofs are valid for at most 60 seconds, so retaining a receipt for the full trusted-claim
 * freshness window guarantees it outlives every proof that could still verify against it.
 */
export const recentAuthReceiptRetentionMs = trustedClaimTtlMs;

/** Delete at most this many expired receipts per cleanup to keep work bounded. */
export const recentAuthReceiptCleanupLimit = 8;

const maxProofLength = 512;
const opaqueIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const environmentValues = new Set(["development", "test"]);

export type RecentAuthProofConfig = {
  environment: "development" | "test";
  /** Normalized https origin shared with the issuer's `CLERK_JWT_ISSUER_DOMAIN`. */
  issuer: string;
  /** Server-only secret shared with the web/mobile issuer. */
  secret: string;
};

export type RecentAuthCommand = {
  action: RecentAuthAction;
  /** Exact command arguments, excluding `recentAuthProof`. */
  payload: Record<string, unknown>;
  /** Required for adult return and read from the current server lock in epoch milliseconds. */
  factorVerifiedAfterMs?: number;
};

function nonEmptyTrimmed(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return null;
  if (value !== value.trim()) return null;
  return value;
}

function readSecret(value: unknown): string | null {
  const secret = nonEmptyTrimmed(value, 4096);
  if (secret === null) return null;
  return new TextEncoder().encode(secret).byteLength >= 32 ? secret : null;
}

function normalizeHttpsIssuer(value: unknown): string | null {
  const issuer = nonEmptyTrimmed(value, 512);
  if (issuer === null) return null;
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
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

/** Proof consumption is limited to the same development/test environments as the issuer. */
export function readRecentAuthProofConfig(
  env: Record<string, string | undefined> = process.env,
): RecentAuthProofConfig | null {
  const environment = env.APP_ENV;
  if (environment === undefined || !environmentValues.has(environment)) return null;
  const issuer = normalizeHttpsIssuer(env.CLERK_JWT_ISSUER_DOMAIN);
  const secret = readSecret(env.STORYTIME_REAUTH_SECRET);
  if (issuer === null || secret === null) return null;
  return {
    environment: environment === "development" ? "development" : "test",
    issuer,
    secret,
  };
}

/**
 * Reads the trusted auth-claim fallback, not a caller assertion. Kept for callers that have not
 * migrated to proof consumption; supplied proofs never fall back to this path.
 */
export async function requireRecentAdultAuthentication(ctx: Context, timestamp: number) {
  const identity = await ctx.auth.getUserIdentity();
  const reauthenticatedAt = identity?.storytime_reauthenticated_at;
  const verified =
    typeof reauthenticatedAt === "number" &&
    Number.isSafeInteger(reauthenticatedAt) &&
    reauthenticatedAt <= timestamp &&
    timestamp - reauthenticatedAt <= trustedClaimTtlMs;
  assert(verified, "recent_authentication_required", "Recent adult authentication is required");
}

async function proofDigest(proof: string): Promise<string> {
  const bytes = new TextEncoder().encode(proof);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function identityClaim(identity: { readonly [key: string]: unknown }, name: string): string | null {
  const value = identity[name];
  return typeof value === "string" && opaqueIdPattern.test(value) ? value : null;
}

/**
 * Verifies and atomically consumes one recent-authentication proof.
 *
 * - Adult return requires a proof whose guaranteed first-factor time is after committed handoff.
 * - Self-account deletion, child-profile deletion, invitation management and member removal
 *   require a proof. Their command boundaries require an unlocked adult session.
 * - Other actions preserve the pre-ADR-031 trusted-claim path when no proof is supplied.
 * - A supplied proof that is malformed, expired, replayed, bound to another identity/session,
 *   environment, issuer, action or argument set denies with the same redacted code and never
 *   falls back to the trusted claim.
 * - The receipt insert shares the caller's Convex transaction: a failed domain write, audit or
 *   provider step rolls the consumption back, so the original unexpired proof may commit once.
 */
export async function requireRecentAuthentication(
  ctx: MutationCtx,
  timestamp: number,
  command: RecentAuthCommand & { proof: string | undefined },
) {
  if (
    command.proof === undefined &&
    command.action !== "childMode:returnToAdult" &&
    command.action !== "accountDeletion:request" &&
    command.action !== "invitations:createInvitation" &&
    command.action !== "invitations:revokeInvitation" &&
    command.action !== "invitations:resendInvitation" &&
    command.action !== "profileDeletion:request" &&
    command.action !== "profileMembers:removeMember"
  ) {
    await requireRecentAdultAuthentication(ctx, timestamp);
    return;
  }

  const proof: unknown = command.proof;
  assert(
    typeof proof === "string" &&
      proof.length > 0 &&
      proof.length <= maxProofLength &&
      Number.isSafeInteger(timestamp) &&
      timestamp >= 0,
    "recent_authentication_required",
    "Recent adult authentication is required",
  );

  const config = readRecentAuthProofConfig();
  const identity = await ctx.auth.getUserIdentity();
  assert(
    identity !== null && config !== null,
    "recent_authentication_required",
    "Recent adult authentication is required",
  );

  const issuer = normalizeHttpsIssuer(identity.issuer);
  const subject = identityClaim(identity, "subject");
  const sid = identityClaim(identity, "sid");
  assert(
    issuer !== null && issuer === config.issuer && subject !== null && sid !== null,
    "recent_authentication_required",
    "Recent adult authentication is required",
  );

  const verified = await verifyRecentAuthProof({
    key: config.secret,
    identity: { issuer, subject, sid },
    environment: config.environment,
    action: command.action,
    payload: command.payload,
    proof,
    nowMs: timestamp,
    factorVerifiedAfterMs: command.factorVerifiedAfterMs,
  });
  assert(verified, "recent_authentication_required", "Recent adult authentication is required");

  if (command.action === "accountDeletion:request") {
    await requireAdultSession(ctx);
  }

  const digest = await proofDigest(proof);
  const consumed = await ctx.db
    .query("recentAuthReceipts")
    .withIndex("by_digest", (q) => q.eq("digest", digest))
    .unique();
  assert(!consumed, "recent_authentication_required", "Recent adult authentication is required");

  await ctx.db.insert("recentAuthReceipts", {
    digest,
    expiresAt: timestamp + recentAuthReceiptRetentionMs,
    createdAt: timestamp,
  });

  await deleteExpiredRecentAuthReceipts(ctx, timestamp);
}

export async function deleteExpiredRecentAuthReceipts(ctx: MutationCtx, timestamp: number) {
  const expired = await ctx.db
    .query("recentAuthReceipts")
    .withIndex("by_expires_at", (q) => q.lte("expiresAt", timestamp))
    .take(recentAuthReceiptCleanupLimit);
  for (const receipt of expired) {
    await ctx.db.delete(receipt._id);
  }
}
