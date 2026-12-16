import { createHash } from "node:crypto";
import { parseCostInput, type CostInput, type Scope, type Usage } from "./costInput";

const storageUnit = "byte_ms";
const maxRows = 100_000;
const maxChunk = BigInt(Number.MAX_SAFE_INTEGER);
const maxTimestamp = 8_640_000_000_000_000;
const codePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

function isStorage(category: unknown): category is "rawStorage" | "replayStorage" {
  return category === "rawStorage" || category === "replayStorage";
}

function scopeKey({ provider, category }: Scope): string {
  return JSON.stringify([provider, category]);
}

function ownValue(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) throw new Error();
  return descriptor.value;
}

function readObject<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) throw new Error();
  if (Reflect.ownKeys(value).length !== keys.length) throw new Error();
  return Object.fromEntries(keys.map((key) => [key, ownValue(value, key)])) as Record<K, unknown>;
}

function readString(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error();
  return value;
}

function readMeasure(value: unknown, max = Number.MAX_SAFE_INTEGER): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error();
  }
  return value;
}

function readVersion(value: unknown, environment: CostInput["environment"]) {
  const entry = readObject(value, [
    "versionDigest",
    "chapterDigest",
    "environment",
    "provider",
    "category",
    "rateVersion",
    "bytes",
    "createdAt",
    "removedAt",
    "presentThrough",
  ]);
  if (entry.environment !== environment || !isStorage(entry.category)) throw new Error();
  const createdAt = readMeasure(entry.createdAt, maxTimestamp);
  const removedAt = readMeasure(entry.removedAt, maxTimestamp);
  const presentThrough = readMeasure(entry.presentThrough, maxTimestamp);
  if (
    (createdAt !== null && removedAt !== null && removedAt < createdAt) ||
    (createdAt !== null && presentThrough !== null && presentThrough < createdAt) ||
    (presentThrough !== null && removedAt !== null && removedAt < presentThrough)
  ) {
    throw new Error();
  }
  return {
    versionDigest: readString(entry.versionDigest, digestPattern),
    chapterDigest: readString(entry.chapterDigest, digestPattern),
    provider: readString(entry.provider, codePattern),
    category: entry.category,
    rateVersion: readString(entry.rateVersion, codePattern),
    bytes: readMeasure(entry.bytes),
    createdAt,
    removedAt,
    presentThrough,
  };
}

function monthlyMeasure(version: ReturnType<typeof readVersion>, start: number, end: number) {
  const { createdAt, removedAt, presentThrough, bytes } = version;
  if ((removedAt !== null && removedAt <= start) || (createdAt !== null && createdAt >= end)) {
    return undefined;
  }
  const occurredAt = Math.max(start, createdAt ?? start);
  if (
    createdAt === null ||
    bytes === null ||
    (removedAt === null && (presentThrough === null || presentThrough < end))
  ) {
    return { occurredAt, units: null };
  }
  return {
    occurredAt,
    units: BigInt(bytes) * BigInt(Math.min(end, removedAt ?? end) - occurredAt),
  };
}

export function withStorageUsage(value: unknown): CostInput {
  try {
    const envelope = readObject(value, ["cost", "versions"]);
    const { versions } = envelope;
    if (
      !Array.isArray(versions) ||
      versions.length > maxRows ||
      Reflect.ownKeys(versions).length !== versions.length + 1
    ) {
      throw new Error();
    }
    const cost = parseCostInput(envelope.cost);
    const expected = new Set(cost.expected.map(scopeKey));
    if (
      cost.usage.length > maxRows ||
      cost.usage.some((row) => isStorage(row.category) || !expected.has(scopeKey(row))) ||
      cost.rates.some(
        (rate) =>
          !expected.has(scopeKey(rate)) || (isStorage(rate.category) && rate.unit !== storageUnit),
      ) ||
      cost.invoices.some((invoice) => !expected.has(scopeKey(invoice)))
    ) {
      throw new Error();
    }

    const seen = new Map<string, ReturnType<typeof readVersion>>();
    for (let index = 0; index < versions.length; index++) {
      const version = readVersion(ownValue(versions, String(index)), cost.environment);
      if (!expected.has(scopeKey(version))) throw new Error();
      const prior = seen.get(version.versionDigest);
      // Parsed records have a fixed field order, independent of input key order.
      if (prior && JSON.stringify(prior) !== JSON.stringify(version)) throw new Error();
      seen.set(version.versionDigest, version);
    }

    const start = Date.parse(`${cost.month}-01T00:00:00.000Z`);
    const monthEnd = new Date(start);
    monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1);
    const usage: Usage[] = [...cost.usage];
    const eventDigests = new Set(usage.map(({ eventDigest }) => eventDigest));
    const orderedVersions = [...seen.values()].sort((left, right) =>
      left.versionDigest < right.versionDigest ? -1 : 1,
    );
    for (const version of orderedVersions) {
      const measure = monthlyMeasure(version, start, monthEnd.getTime());
      if (!measure) continue;
      const { occurredAt, units } = measure;
      const chunkCount = units === null || units === 0n ? 1n : (units + maxChunk - 1n) / maxChunk;
      if (chunkCount > BigInt(maxRows - usage.length)) throw new Error();

      let remaining = units;
      for (let index = 0; index < Number(chunkCount); index++) {
        const eventDigest = createHash("sha256")
          .update(
            JSON.stringify([
              "storage-byte-ms-v1",
              cost.environment,
              cost.month,
              version.versionDigest,
              index,
            ]),
          )
          .digest("hex");
        if (eventDigests.has(eventDigest)) throw new Error();
        eventDigests.add(eventDigest);
        const chunk = remaining !== null && remaining > maxChunk ? maxChunk : remaining;
        usage.push({
          provider: version.provider,
          category: version.category,
          chapterDigest: version.chapterDigest,
          rateVersion: version.rateVersion,
          unit: storageUnit,
          eventDigest,
          occurredAt,
          units: chunk === null ? null : Number(chunk),
        });
        if (remaining !== null && chunk !== null) remaining -= chunk;
      }
    }
    return parseCostInput({ ...cost, usage });
  } catch {
    throw new Error("Invalid cost input");
  }
}
