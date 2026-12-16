import { setTimeout as delay } from "node:timers/promises";
import type { ChapterPurgeOutcome } from "../../../../packages/validators/src/chapterPurge";
import type { ChapterPurgeClaim, ChapterPurgeClient } from "../providers/chapterPurgeClient";
import type {
  ChapterCaptureClosureOutcome,
  ChapterCaptureClosureTarget,
  ChapterCaptureProbeOutcome,
  ChapterCaptureProbeTarget,
} from "../providers/storage/ChapterCaptureClosure";
import {
  createLocalIllustrationStorage,
  verifyLocalIllustrationStore,
} from "../providers/storage/LocalIllustrationIdentity";
import type { PrivateReplayStorage } from "../providers/storage/PrivateReplayStorage";

type Dependencies = {
  queue: ChapterPurgeClient;
  storage: Pick<PrivateReplayStorage, "purgeKey">;
  localIllustrationStore?: { rootDirectory: string; expectedId: string };
  captureClosure?: {
    closeExact(
      target: ChapterCaptureClosureTarget,
      authorize: () => Promise<boolean>,
      signal: AbortSignal,
      fence: ChapterPurgeClaim["fence"],
    ): Promise<ChapterCaptureClosureOutcome>;
    inspectExact(
      target: ChapterCaptureProbeTarget,
      signal: AbortSignal,
    ): Promise<ChapterCaptureProbeOutcome>;
  };
};

type PurgeTarget = Exclude<ChapterPurgeClaim["target"], { kind: "capture_probe" }>;
type Receipt = Parameters<ChapterPurgeClient["commit"]>[0];
type PurgeEvent = "service_unavailable" | "target_deferred" | "receipt_unconfirmed";
type Report = (event: PurgeEvent) => void;

function assertPurgeSandbox() {
  const { APP_ENV, NODE_ENV } = process.env;
  if (
    (APP_ENV !== "development" && APP_ENV !== "test") ||
    (NODE_ENV !== "development" && NODE_ENV !== "test")
  ) {
    throw new Error("chapter_purge_sandbox_disabled");
  }
}

async function purgeTarget(
  fence: ChapterPurgeClaim["fence"],
  target: PurgeTarget,
  { queue, storage, captureClosure, localIllustrationStore }: Dependencies,
  signal: AbortSignal,
): Promise<ChapterPurgeOutcome | "lease_lost"> {
  async function authorize(versionId: string | null) {
    signal.throwIfAborted();
    const allowed = await queue.authorize({ fence, versionId }, signal);
    signal.throwIfAborted();
    return allowed === true;
  }

  try {
    if (target.kind === "capture") {
      return (
        (await captureClosure?.closeExact(target, () => authorize(null), signal, fence)) ??
        "retryable"
      );
    }
    let objectStorage = storage;
    if (target.localStoreId !== undefined) {
      if (!localIllustrationStore || localIllustrationStore.expectedId !== target.localStoreId) {
        return "retryable";
      }
      const { rootDirectory, expectedId } = localIllustrationStore;
      await verifyLocalIllustrationStore(rootDirectory, expectedId);
      objectStorage = createLocalIllustrationStorage(localIllustrationStore);
    }
    const result = await objectStorage.purgeKey(
      {
        key: target.key,
        version: target.versionId,
        byteLength: target.byteLength,
        sha256: target.sha256,
      },
      authorize,
      signal,
    );
    if (result === "pending") return "retryable";
    if (result === "denied") return "lease_lost";
    return result;
  } catch {
    return signal.aborted ? "lease_lost" : "retryable";
  }
}

async function prepareReceipt(
  { fence, target }: ChapterPurgeClaim,
  dependencies: Dependencies,
  signal: AbortSignal,
): Promise<Receipt | null> {
  if (target.kind === "capture_probe") {
    const result = await dependencies.captureClosure?.inspectExact(target, signal);
    if (!result) return null;
    if (result.status === "provider_final") {
      return { fence, outcome: result.status, sha256: result.sha256 };
    }
    return { fence, outcome: result.status };
  }
  const outcome = await purgeTarget(fence, target, dependencies, signal);
  return outcome === "lease_lost" ? null : { fence, outcome };
}

async function confirmReceipt(
  queue: ChapterPurgeClient,
  command: Receipt,
  signal: AbortSignal,
): Promise<boolean> {
  let disposition;
  try {
    disposition = await queue.commit(command, signal);
  } catch {
    // The receipt may have committed before the response was lost. Retry the exact command.
    signal.throwIfAborted();
    disposition = await queue.commit(command, signal);
  }
  return disposition === "committed" || disposition === "duplicate";
}

export async function runChapterPurgePass(
  dependencies: Dependencies,
  signal: AbortSignal,
  report: Report,
): Promise<boolean> {
  assertPurgeSandbox();
  signal.throwIfAborted();
  const page = await dependencies.queue.listReady({ limit: 16 }, signal);
  const { progressed } = await runChapterPurgeBatch(
    Array.isArray(page) ? page : page.deletions,
    dependencies,
    signal,
    report,
  );
  return progressed;
}

async function runChapterPurgeBatch(
  deletions: string[],
  dependencies: Dependencies,
  signal: AbortSignal,
  report: Report,
) {
  const { queue } = dependencies;
  let progressed = false;
  let unavailable = false;
  for (const deletionId of new Set(deletions)) {
    signal.throwIfAborted();
    try {
      const claim = await queue.claim(
        { deletionId, captureEnabled: dependencies.captureClosure !== undefined },
        signal,
      );
      signal.throwIfAborted();
      if (claim) {
        if (claim.fence.deletionId !== deletionId) throw new Error("chapter_purge_claim_mismatch");
        if (!(await queue.heartbeat({ fence: claim.fence }, signal))) continue;
        signal.throwIfAborted();
        const command = await prepareReceipt(claim, dependencies, signal);
        if (!command) continue;
        signal.throwIfAborted();
        let confirmed = false;
        try {
          confirmed = await confirmReceipt(queue, command, signal);
        } catch {
          signal.throwIfAborted();
        }
        if (!confirmed) {
          unavailable = true;
          report("receipt_unconfirmed");
          continue;
        }
        if (command.outcome === "deleted" || command.outcome === "absent") {
          progressed = true;
        } else if (command.outcome !== "provider_final") {
          report("target_deferred");
        }
      }
      signal.throwIfAborted();
      await queue.reconcile({ deletionId }, signal);
    } catch {
      signal.throwIfAborted();
      unavailable = true;
      report("service_unavailable");
    }
  }
  return { progressed, unavailable };
}

export async function runChapterPurgeLoop(
  dependencies: Dependencies,
  signal: AbortSignal,
  report: Report,
): Promise<void> {
  assertPurgeSandbox();
  let cursor: string | null = null;
  while (!signal.aborted) {
    try {
      const page = await dependencies.queue.listReady({ limit: 16, cursor }, signal);
      const nextCursor: string | null = Array.isArray(page) ? null : page.cursor;
      const stalled: boolean = nextCursor !== null && nextCursor === cursor;
      cursor = stalled ? null : nextCursor;
      const { progressed, unavailable } = await runChapterPurgeBatch(
        Array.isArray(page) ? page : page.deletions,
        dependencies,
        signal,
        report,
      );
      if (stalled && !signal.aborted) report("service_unavailable");
      if (progressed && !unavailable && !stalled) continue;
    } catch {
      cursor = null;
      if (!signal.aborted) report("service_unavailable");
    }
    await delay(1_000, undefined, { signal }).catch(() => undefined);
  }
}
