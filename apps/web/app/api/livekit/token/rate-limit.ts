import { createHash } from "node:crypto";

/**
 * Bounded in-process limiter for adult-lobby token requests.
 *
 * This is not a distributed limiter: a multi-instance development deployment could multiply the
 * allowance. Issuance is disabled outside development/test; a shared store must replace this before
 * any production enablement. Keys are hashes so opaque identities and client addresses are not kept
 * in plaintext in process memory.
 */

export const tokenClientWindowLimit = 30;
export const tokenSubjectWindowLimit = 20;
export const tokenRateLimitWindowMs = 60_000;
const maxBuckets = 2_048;

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export function tokenRateLimitKey(scope: "client" | "subject", value: string): string {
  return createHash("sha256").update(scope).update("\u0000").update(value).digest("hex");
}

function evict(nowMs: number) {
  for (const [key, bucket] of buckets) {
    if (nowMs >= bucket.resetAt) buckets.delete(key);
  }
  while (buckets.size >= maxBuckets) {
    const oldest = buckets.keys().next();
    if (oldest.done) break;
    buckets.delete(oldest.value);
  }
}

export function consumeTokenRateLimit(
  key: string,
  limit: number,
  nowMs: number,
): RateLimitDecision {
  if (
    key.length === 0 ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    !Number.isInteger(limit) ||
    limit <= 0
  ) {
    return { allowed: false, retryAfterSeconds: Math.ceil(tokenRateLimitWindowMs / 1000) };
  }

  const bucket = buckets.get(key);
  if (!bucket || nowMs >= bucket.resetAt) {
    if (buckets.size >= maxBuckets) evict(nowMs);
    buckets.set(key, { count: 1, resetAt: nowMs + tokenRateLimitWindowMs });
    return { allowed: true };
  }
  if (bucket.count >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000)),
    };
  }
  bucket.count += 1;
  return { allowed: true };
}

/** Test-only reset so each synthetic case starts from a deterministic limiter state. */
export function resetTokenRateLimitForTests() {
  buckets.clear();
}
