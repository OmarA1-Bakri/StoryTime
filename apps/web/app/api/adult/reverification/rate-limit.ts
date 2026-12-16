import { createHash } from "node:crypto";

/**
 * Bounded in-process limiter for the provisional reverification issuer.
 *
 * This is not a distributed limiter: a multi-instance deployment could multiply the allowance.
 * Issuance is disabled outside development/test, and a shared store must replace this before any
 * production enablement. Keys are hashes so opaque identities and client addresses are not kept
 * in plaintext in process memory.
 */

export const clientWindowLimit = 30;
export const subjectWindowLimit = 10;
export const rateLimitWindowMs = 60_000;
const maxBuckets = 2_048;

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export function rateLimitKey(scope: "client" | "subject", value: string): string {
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

export function consumeRateLimit(key: string, limit: number, nowMs: number): RateLimitDecision {
  if (
    key.length === 0 ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    !Number.isInteger(limit) ||
    limit <= 0
  ) {
    return { allowed: false, retryAfterSeconds: Math.ceil(rateLimitWindowMs / 1000) };
  }

  const bucket = buckets.get(key);
  if (!bucket || nowMs >= bucket.resetAt) {
    if (buckets.size >= maxBuckets) evict(nowMs);
    buckets.set(key, { count: 1, resetAt: nowMs + rateLimitWindowMs });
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
export function resetReverificationRateLimitForTests() {
  buckets.clear();
}
