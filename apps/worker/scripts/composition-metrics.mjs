const sampleFields = ["id", "ready", "elapsedMs", "maxAbsSyncMs", "storedBytes", "computeMs"];
const minimumAttempts = 100;
const minimumSuccessRate = 0.99;
const maximumP95ReadyMs = 300_000;
const maximumSyncMs = 250;

function isNonnegativeFinite(value) {
  return Number.isFinite(value) && value >= 0;
}

/**
 * Summarize one measured result per submitted synthetic manifest.
 * Compute time is local worker occupancy in milliseconds.
 */
export function summarizeComposition(samples) {
  if (!Array.isArray(samples)) {
    throw new TypeError("Composition samples must be an array");
  }

  const ids = new Set();
  const readyTimes = [];
  let hasUnverifiedReadySample = false;
  let maxAbsSyncMs = null;
  let storedBytes = 0;
  let computeMs = 0;

  for (const [index, sample] of samples.entries()) {
    if (
      sample === null ||
      typeof sample !== "object" ||
      Array.isArray(sample) ||
      Reflect.ownKeys(sample).length !== sampleFields.length ||
      !sampleFields.every((field) => Object.hasOwn(sample, field))
    ) {
      throw new TypeError(`Invalid composition sample at index ${index}`);
    }

    const {
      id,
      ready,
      elapsedMs,
      maxAbsSyncMs: syncMs,
      storedBytes: bytes,
      computeMs: occupancy,
    } = sample;
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      id.trim() !== id ||
      typeof ready !== "boolean" ||
      !isNonnegativeFinite(elapsedMs) ||
      (syncMs !== null && !isNonnegativeFinite(syncMs)) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      !isNonnegativeFinite(occupancy)
    ) {
      throw new TypeError(`Invalid composition sample at index ${index}`);
    }
    if (ids.has(id)) {
      throw new TypeError(`Duplicate composition sample ID at index ${index}`);
    }
    ids.add(id);

    if (ready) {
      readyTimes.push(elapsedMs);
      hasUnverifiedReadySample ||= syncMs === null;
    }
    if (syncMs !== null) {
      maxAbsSyncMs = Math.max(maxAbsSyncMs ?? 0, syncMs);
    }
    storedBytes += bytes;
    computeMs += occupancy;
  }

  if (!Number.isSafeInteger(storedBytes) || !Number.isFinite(computeMs)) {
    throw new RangeError("Composition metrics totals exceed the supported range");
  }

  const attempts = samples.length;
  const successes = readyTimes.length;
  const successRate = attempts === 0 ? 0 : successes / attempts;
  readyTimes.sort((left, right) => left - right);
  const p95ReadyMs = readyTimes[Math.ceil((95 * successes) / 100) - 1] ?? null;

  return {
    attempts,
    successes,
    successRate,
    p95ReadyMs,
    maxAbsSyncMs,
    storedBytes,
    computeMs,
    passes:
      attempts >= minimumAttempts &&
      successRate >= minimumSuccessRate &&
      p95ReadyMs !== null &&
      p95ReadyMs <= maximumP95ReadyMs &&
      !hasUnverifiedReadySample &&
      maxAbsSyncMs !== null &&
      maxAbsSyncMs <= maximumSyncMs,
  };
}
