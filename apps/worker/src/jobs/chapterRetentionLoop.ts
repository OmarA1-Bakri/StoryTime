import { setTimeout as delay } from "node:timers/promises";
import type {
  ChapterCaptureClient,
  ChapterRetentionClient,
  ChapterRetentionFailureCode,
} from "../providers/chapterRetentionClient";
import type {
  PrivateReplayObject,
  PrivateReplayStorage,
} from "../providers/storage/PrivateReplayStorage";
import { runChapterCaptureImport } from "./chapterCaptureImport";
import {
  runChapterRetentionJob,
  type ChapterRetentionDependencies,
  type ChapterRetentionJob,
  type ChapterRetentionResult,
} from "./chapterRetention";

const HEARTBEAT_MS = 15_000;
const POLL_MS = 2_000;

type RetentionDependencies = {
  queue: ChapterRetentionClient;
  storage: Pick<PrivateReplayStorage, "head" | "readPinned">;
  scratchRoot: string;
  environment: ChapterRetentionJob["environment"];
};

type CaptureDependencies = Omit<
  Parameters<typeof runChapterCaptureImport>[1],
  "reserve" | "admit"
> & {
  queue: ChapterCaptureClient;
};

type Reporter = (event: "retention_unavailable" | "capture_unavailable") => void;

function failureCode(
  result: Exclude<ChapterRetentionResult, { status: "verified" }>,
): ChapterRetentionFailureCode {
  if (result.code === "timeout") return "timeout";
  return result.retryable ? "worker_unavailable" : "verification_failed";
}

async function retainClaim(
  job: ChapterRetentionJob,
  { queue, storage, scratchRoot, environment }: RetentionDependencies,
  stop: AbortSignal,
): Promise<void> {
  if (job.environment !== environment || !(await queue.heartbeat(job, stop))) return;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([stop, lifetime.signal]);
  const heartbeat = (async () => {
    try {
      while (!signal.aborted) {
        await delay(HEARTBEAT_MS, undefined, { signal });
        if (signal.aborted) break;
        if (!(await queue.heartbeat(job, signal))) break;
      }
    } catch {
      // Loss of a confirmed lease cancels private work and leaves recovery to the scheduler.
    } finally {
      lifetime.abort();
    }
  })();
  type ObjectVersion = Parameters<ChapterRetentionDependencies["headPrivateObject"]>[0];
  const metadata = ({ key, version, byteLength }: PrivateReplayObject) => ({
    environment,
    objectKey: key,
    objectVersion: version,
    sizeBytes: byteLength,
    visibility: "private",
    immutable: true,
  });
  let pendingHead: Promise<PrivateReplayObject | null> | undefined;
  const head = async (
    version: ObjectVersion,
    active: AbortSignal,
  ): Promise<PrivateReplayObject | null> => {
    active.throwIfAborted();
    if (version.environment !== environment) return null;
    pendingHead = storage.head(version.objectKey, version.objectVersion);
    const object = await pendingHead;
    active.throwIfAborted();
    return object;
  };
  let pendingRead: Promise<unknown> | undefined;
  let readerClosed: Promise<void> | undefined;
  const open = async (version: ObjectVersion, active: AbortSignal) => {
    const reference = await head(version, active);
    if (!reference) return null;
    const body = await storage.readPinned(reference, { signal: active });
    // The verified reader may never start iterating if cancellation beats its open.
    body.on("error", () => undefined);
    readerClosed = body.closed
      ? Promise.resolve()
      : new Promise((resolve) => body.once("close", resolve));
    if (active.aborted) body.destroy();
    return { metadata: metadata(reference), body };
  };

  try {
    const result = await runChapterRetentionJob(
      job,
      { scratchRoot, signal },
      {
        now: Date.now,
        loadLease: queue.loadLease,
        async headPrivateObject(version, active) {
          const object = await head(version, active);
          return object && metadata(object);
        },
        readPrivateObject(version, active) {
          pendingRead = open(version, active);
          return pendingRead;
        },
        async commit(fence, receipt, active) {
          try {
            return await queue.commit(fence, receipt, active);
          } catch {
            // A missing acknowledgement is ambiguous. Replay only the same fenced receipt.
            active.throwIfAborted();
            return queue.commit(fence, receipt, active);
          }
        },
      },
    );
    if (result.status === "verified" || signal.aborted) return;
    await queue.fail(job, failureCode(result), signal);
  } finally {
    lifetime.abort();
    await pendingHead?.catch(() => undefined);
    await pendingRead?.catch(() => undefined);
    await readerClosed;
    await heartbeat;
  }
}

export async function runChapterRetentionBatch(
  dependencies: RetentionDependencies,
  signal: AbortSignal,
): Promise<void> {
  const { queue } = dependencies;
  for (const jobId of new Set(await queue.list(signal))) {
    if (signal.aborted) return;
    const claim = await queue.claim(jobId, signal);
    if (claim && claim.jobId === jobId) await retainClaim(claim, dependencies, signal);
  }
}

export async function runChapterCaptureBatch(
  { queue, ...dependencies }: CaptureDependencies,
  signal: AbortSignal,
  cursor: string | null = null,
): Promise<string | null> {
  const page = await queue.listCapture(cursor, signal);
  for (const candidate of page.candidates) {
    if (signal.aborted) break;
    await runChapterCaptureImport(
      candidate,
      { ...dependencies, reserve: queue.reserve, admit: queue.admit },
      signal,
    );
  }
  return page.cursor;
}

async function poll(
  batch: () => Promise<void>,
  signal: AbortSignal,
  report: () => void,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await batch();
    } catch {
      if (!signal.aborted) report();
    }
    await delay(POLL_MS, undefined, { signal }).catch(() => undefined);
  }
}

export function runChapterRetentionLoop(
  dependencies: RetentionDependencies,
  signal: AbortSignal,
  report: Reporter,
): Promise<void> {
  return poll(
    () => runChapterRetentionBatch(dependencies, signal),
    signal,
    () => report("retention_unavailable"),
  );
}

export function runChapterCaptureLoop(
  dependencies: CaptureDependencies,
  signal: AbortSignal,
  report: Reporter,
): Promise<void> {
  let cursor: string | null = null;
  return poll(
    async () => {
      cursor = await runChapterCaptureBatch(dependencies, signal, cursor);
    },
    signal,
    () => report("capture_unavailable"),
  );
}
