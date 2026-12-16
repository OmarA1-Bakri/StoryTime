import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { normalizeConvexSiteUrl } from "../../../packages/validators/src/serviceBoundary";
import { loadWorkerConfig, assertSafeProductionConfig } from "./config";
import { hostedCaptureAdapter, hostedReplayFactory } from "./hostedBeta";
import { hostedTurnSourceAdapter } from "./hostedTurnBoot";
import { runCallNotificationLoop, runCallReceiptLoop } from "./jobs/callNotificationsLoop";
import { runChapterCompositionLoop } from "./jobs/chapterComposition";
import { runChapterPurgeLoop } from "./jobs/chapterPurge";
import { runChapterCaptureLoop, runChapterRetentionLoop } from "./jobs/chapterRetentionLoop";
import {
  createSyntheticChapterTurnProviders,
  runChapterTurnLoop,
  type ChapterTurnSourceResolver,
} from "./jobs/chapterTurnProcessing";
import { runProcessorDeletionLoop } from "./jobs/processorDeletionLoop";
import { logger } from "./logger";
import { createCallNotificationClient } from "./providers/callNotificationClient";
import { createCallPushClient } from "./providers/callPushClient";
import { createCallReceiptClient } from "./providers/callReceiptClient";
import { createChapterCompositionClient } from "./providers/chapterCompositionClient";
import { createChapterPurgeClient } from "./providers/chapterPurgeClient";
import { createChapterRetentionClient } from "./providers/chapterRetentionClient";
import {
  createChapterTurnClient,
  type LocalIllustrationStoreBinding,
} from "./providers/chapterTurnClient";
import {
  createSyntheticProcessorDeletionAdapter,
  type SyntheticProcessorDeletionRecord,
} from "./providers/processorDeletion";
import { createProcessorDeletionClient } from "./providers/processorDeletionClient";
import { createSyntheticIllustrationProviders } from "./providers/SyntheticIllustration";
import { LocalChapterCaptureClosure } from "./providers/storage/ChapterCaptureClosure";
import {
  LocalChapterCaptureSource,
  type ChapterCaptureSource,
} from "./providers/storage/ChapterCaptureSource";
import { verifyLocalIllustrationStore } from "./providers/storage/LocalIllustrationIdentity";
import {
  LocalPrivateReplayStorage,
  type PrivateReplayStorage,
} from "./providers/storage/PrivateReplayStorage";
import { createSyntheticTurnHost } from "./providers/storage/SyntheticTurnHost";

export function workerStatus(): string {
  return "StoryTime worker scaffold ready";
}

export function bootWorker({
  submittedTurnSource,
  processorDeletion,
  signal: hostSignal,
  fetchRequest = fetch,
}: {
  submittedTurnSource?: ChapterTurnSourceResolver;
  processorDeletion?: {
    deletionId: string;
    records: ReadonlyMap<string, SyntheticProcessorDeletionRecord>;
  };
  signal?: AbortSignal;
  fetchRequest?: typeof fetch;
} = {}): void | Promise<void> {
  const config = loadWorkerConfig();
  assertSafeProductionConfig(config);
  const hostedTurnSource = hostedTurnSourceAdapter(
    process.env,
    fetchRequest,
    Boolean(submittedTurnSource || processorDeletion),
  );
  const hostedCapture = hostedCaptureAdapter(process.env, fetchRequest);
  const openHosted = hostedReplayFactory(process.env, fetchRequest, hostedCapture);
  const notificationSetting = process.env.STORYTIME_CALL_NOTIFICATIONS;
  if (
    notificationSetting !== undefined &&
    notificationSetting !== "0" &&
    notificationSetting !== "1"
  ) {
    throw new Error("call_notification_worker_configuration_invalid");
  }
  const notifications = notificationSetting === "1";
  const composition = process.env.STORYTIME_CHAPTER_COMPOSITION === "1";
  const capture = process.env.STORYTIME_CHAPTER_CAPTURE_IMPORT === "1";
  const retention = process.env.STORYTIME_CHAPTER_RETENTION === "1";
  const purge = process.env.STORYTIME_CHAPTER_PURGE === "1";
  const turns = process.env.CHAPTER_TURN_PROCESSING === "synthetic";
  const media = composition || capture || retention || purge;

  const {
    APP_ENV,
    NODE_ENV,
    CONVEX_SITE_URL,
    CALL_NOTIFICATION_WORKER_SECRET,
    CHAPTER_COMPOSITION_WORKER_SECRET,
    CHAPTER_COMPOSITION_SCRATCH_ROOT,
    CHAPTER_COMPOSITION_FONT_PATH,
    CHAPTER_CAPTURE_PRODUCER_STATE_ROOT,
    CHAPTER_CAPTURE_SOURCE_ROOT,
    CHAPTER_RETENTION_WORKER_SECRET,
    CHAPTER_RETENTION_SCRATCH_ROOT,
    CHAPTER_PURGE_WORKER_SECRET,
    CHAPTER_TURN_WORKER_SECRET,
    STORYTIME_PROCESSOR_DELETION,
    PROCESSOR_DELETION_WORKER_SECRET,
    STORYTIME_REPLAY_ROOT,
    STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE: illustrationStoreId,
    STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT: turnSourceRoot,
  } = process.env;
  const stop = new AbortController();
  const signal = hostSignal ? AbortSignal.any([hostSignal, stop.signal]) : stop.signal;
  const loops: Array<(signal: AbortSignal) => Promise<void>> = [];
  if (STORYTIME_PROCESSOR_DELETION !== undefined && STORYTIME_PROCESSOR_DELETION !== "0") {
    if (
      STORYTIME_PROCESSOR_DELETION !== "1" ||
      (APP_ENV !== "development" && APP_ENV !== "test") ||
      (NODE_ENV !== "development" && NODE_ENV !== "test") ||
      !CONVEX_SITE_URL ||
      !PROCESSOR_DELETION_WORKER_SECRET ||
      typeof processorDeletion?.records?.get !== "function"
    ) {
      throw new Error("processor_deletion_worker_configuration_invalid");
    }
    const queue = createProcessorDeletionClient({
      environment: APP_ENV,
      siteUrl: CONVEX_SITE_URL,
      secret: PROCESSOR_DELETION_WORKER_SECRET,
      deletionId: processorDeletion.deletionId,
      fetchRequest,
    });
    const adapter = createSyntheticProcessorDeletionAdapter(processorDeletion.records);
    loops.push((signal) =>
      runProcessorDeletionLoop({ queue, adapter }, signal, (event) =>
        logger.warn("Processor deletion worker", { event }),
      ),
    );
  }
  if (notifications) {
    if (
      (APP_ENV !== "development" && APP_ENV !== "test") ||
      (NODE_ENV !== "development" && NODE_ENV !== "test") ||
      !CONVEX_SITE_URL ||
      !CALL_NOTIFICATION_WORKER_SECRET
    ) {
      throw new Error("call_notification_worker_configuration_invalid");
    }
    const clientConfig = {
      environment: APP_ENV,
      siteUrl: CONVEX_SITE_URL,
      secret: CALL_NOTIFICATION_WORKER_SECRET,
      signal,
      fetchRequest,
    } as const;
    const queue = createCallNotificationClient(clientConfig);
    const push = createCallPushClient(clientConfig);
    const receipts = createCallReceiptClient(clientConfig);
    const expo = { workerId: randomUUID(), environment: APP_ENV, fetchRequest } as const;
    const report = (event: string) => logger.warn("Call notification worker", { event });

    loops.push(
      (signal) =>
        runCallNotificationLoop(
          { ...expo, ...push, queue, persistTicket: receipts.persistTicket },
          signal,
          report,
        ),
      (signal) => runCallReceiptLoop({ ...expo, queue: receipts }, signal, report),
    );
  }

  let localIllustrationStore: LocalIllustrationStoreBinding | undefined;
  if (illustrationStoreId !== undefined || turnSourceRoot !== undefined) {
    const origin = normalizeConvexSiteUrl(CONVEX_SITE_URL, { allowLocal: true });
    if (
      (APP_ENV !== "development" && APP_ENV !== "test") ||
      NODE_ENV !== APP_ENV ||
      config.storageProvider !== "local" ||
      process.env.AI_MODE !== "mock" ||
      !origin?.startsWith("http://")
    ) {
      throw new Error("synthetic_worker_sandbox_configuration_invalid");
    }
    if (
      turnSourceRoot !== undefined &&
      (!turns || !isAbsolute(turnSourceRoot) || submittedTurnSource)
    ) {
      throw new Error("chapter_turn_sandbox_configuration_invalid");
    }
    if (illustrationStoreId !== undefined) {
      if (
        !(turns || composition || purge) ||
        !illustrationStoreId ||
        !STORYTIME_REPLAY_ROOT ||
        !isAbsolute(STORYTIME_REPLAY_ROOT)
      ) {
        throw new Error("synthetic_illustration_store_configuration_invalid");
      }
      localIllustrationStore = {
        rootDirectory: STORYTIME_REPLAY_ROOT,
        expectedId: illustrationStoreId,
      };
    }
  }

  let prepareTurnSource: (() => Promise<void>) | undefined;
  function start() {
    const run = () => {
      logger.info("StoryTime worker booted", { appEnv: config.appEnv, aiMode: config.aiMode });
      return loops.length ? runWorkerLoops(loops, stop, signal) : undefined;
    };
    if (!localIllustrationStore && !prepareTurnSource) return run();
    return (async () => {
      if (localIllustrationStore) {
        await verifyLocalIllustrationStore(
          localIllustrationStore.rootDirectory,
          localIllustrationStore.expectedId,
        );
      }
      await prepareTurnSource?.();
      if (!signal.aborted) await run();
    })();
  }
  if (!(media || turns)) return start();

  if (
    (APP_ENV !== "development" && APP_ENV !== "test") ||
    (NODE_ENV !== "development" && NODE_ENV !== "test") ||
    (!openHosted && config.storageProvider !== "local") ||
    !CONVEX_SITE_URL
  ) {
    throw new Error("chapter_worker_sandbox_configuration_invalid");
  }

  if (turns) {
    const configuredTurnSource = hostedTurnSource ?? submittedTurnSource;
    if (
      process.env.AI_MODE !== "mock" ||
      !CHAPTER_TURN_WORKER_SECRET ||
      (!configuredTurnSource && turnSourceRoot === undefined)
    ) {
      throw new Error("chapter_turn_sandbox_configuration_invalid");
    }
    const queue = createChapterTurnClient(
      CONVEX_SITE_URL,
      CHAPTER_TURN_WORKER_SECRET,
      fetchRequest,
    );
    const workerId = randomUUID();
    const providers = createSyntheticChapterTurnProviders();
    const privateIllustration = localIllustrationStore
      ? {
          ...createSyntheticIllustrationProviders(),
          siteUrl: CONVEX_SITE_URL,
          secret: CHAPTER_TURN_WORKER_SECRET,
          fetchRequest,
          localIllustrationStore,
        }
      : undefined;
    const addTurnLoop = (getSource: ChapterTurnSourceResolver) => {
      loops.push((signal) =>
        runChapterTurnLoop(
          {
            workerId,
            environment: APP_ENV,
            queue,
            getSource,
            providers,
            ...(privateIllustration && { privateIllustration }),
          },
          signal,
          (event) => logger.warn("Chapter turn worker", { event }),
        ),
      );
    };
    if (configuredTurnSource) addTurnLoop(configuredTurnSource);
    if (turnSourceRoot !== undefined) {
      prepareTurnSource = async () => addTurnLoop(await createSyntheticTurnHost(turnSourceRoot));
    }
  }
  if (!media) return start();

  if (!openHosted && (!STORYTIME_REPLAY_ROOT || !isAbsolute(STORYTIME_REPLAY_ROOT))) {
    throw new Error("chapter_worker_sandbox_configuration_invalid");
  }
  let storage: PrivateReplayStorage;
  const environment = APP_ENV === "development" ? "dev" : "test";
  if (composition) {
    if (
      !Number.isSafeInteger(config.compositionConcurrency) ||
      config.compositionConcurrency < 1 ||
      config.compositionConcurrency > 8 ||
      !CHAPTER_COMPOSITION_WORKER_SECRET ||
      !CHAPTER_COMPOSITION_SCRATCH_ROOT ||
      !isAbsolute(CHAPTER_COMPOSITION_SCRATCH_ROOT) ||
      !CHAPTER_COMPOSITION_FONT_PATH ||
      !isAbsolute(CHAPTER_COMPOSITION_FONT_PATH)
    ) {
      throw new Error("chapter_composition_sandbox_configuration_invalid");
    }
    const queue = createChapterCompositionClient(
      CONVEX_SITE_URL,
      CHAPTER_COMPOSITION_WORKER_SECRET,
      fetchRequest,
    );
    loops.push((signal) =>
      runChapterCompositionLoop(
        {
          queue,
          storage,
          scratchRoot: CHAPTER_COMPOSITION_SCRATCH_ROOT,
          fontPath: CHAPTER_COMPOSITION_FONT_PATH,
          ...(localIllustrationStore && { localIllustrationStore }),
        },
        config.compositionConcurrency,
        signal,
        (event) => logger.warn("Chapter composition worker", { event }),
      ),
    );
  }
  if (capture || retention) {
    if (!CHAPTER_RETENTION_WORKER_SECRET) {
      throw new Error("chapter_retention_sandbox_configuration_invalid");
    }
    const queue = createChapterRetentionClient(
      CONVEX_SITE_URL,
      CHAPTER_RETENTION_WORKER_SECRET,
      fetchRequest,
    );
    const report = (event: string) => logger.warn("Chapter retention worker", { event });
    if (capture) {
      let source: ChapterCaptureSource;
      if (hostedCapture) {
        source = hostedCapture;
      } else {
        if (!CHAPTER_CAPTURE_SOURCE_ROOT || !isAbsolute(CHAPTER_CAPTURE_SOURCE_ROOT)) {
          throw new Error("chapter_capture_sandbox_configuration_invalid");
        }
        source = new LocalChapterCaptureSource({
          rootDirectory: CHAPTER_CAPTURE_SOURCE_ROOT,
          environment,
        });
      }
      loops.push((signal) => runChapterCaptureLoop({ queue, source, storage }, signal, report));
    }
    if (retention) {
      if (!CHAPTER_RETENTION_SCRATCH_ROOT || !isAbsolute(CHAPTER_RETENTION_SCRATCH_ROOT)) {
        throw new Error("chapter_retention_sandbox_configuration_invalid");
      }
      loops.push((signal) =>
        runChapterRetentionLoop(
          { queue, storage, environment, scratchRoot: CHAPTER_RETENTION_SCRATCH_ROOT },
          signal,
          report,
        ),
      );
    }
  }
  if (purge) {
    if (!CHAPTER_PURGE_WORKER_SECRET) {
      throw new Error("chapter_purge_sandbox_configuration_invalid");
    }
    const queue = createChapterPurgeClient(
      CONVEX_SITE_URL,
      CHAPTER_PURGE_WORKER_SECRET,
      fetchRequest,
    );
    let captureClosure: Parameters<typeof runChapterPurgeLoop>[0]["captureClosure"] = hostedCapture;
    if (CHAPTER_CAPTURE_PRODUCER_STATE_ROOT !== undefined) {
      if (
        !isAbsolute(CHAPTER_CAPTURE_PRODUCER_STATE_ROOT) ||
        !CHAPTER_CAPTURE_SOURCE_ROOT ||
        !isAbsolute(CHAPTER_CAPTURE_SOURCE_ROOT)
      ) {
        throw new Error("chapter_capture_closure_sandbox_configuration_invalid");
      }
      captureClosure = new LocalChapterCaptureClosure({
        rootDirectory: CHAPTER_CAPTURE_SOURCE_ROOT,
        producerStateDirectory: CHAPTER_CAPTURE_PRODUCER_STATE_ROOT,
        environment,
      });
    }
    const dependencies = {
      queue,
      ...(captureClosure && { captureClosure }),
      ...(localIllustrationStore && { localIllustrationStore }),
    };
    loops.push((signal) =>
      runChapterPurgeLoop({ ...dependencies, storage }, signal, (event) =>
        logger.warn("Chapter purge worker", { event }),
      ),
    );
  }
  if (openHosted) {
    const hosted = openHosted();
    storage = hosted.storage;
    return Promise.resolve().then(start).finally(hosted.close);
  }
  storage = new LocalPrivateReplayStorage({ rootDirectory: STORYTIME_REPLAY_ROOT! });
  return start();
}

async function runWorkerLoops(
  loops: Array<(signal: AbortSignal) => Promise<void>>,
  stop: AbortController,
  signal: AbortSignal,
): Promise<void> {
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  const workers = loops.map((run) => Promise.resolve().then(() => run(signal)));
  try {
    await Promise.all(workers);
  } finally {
    shutdown();
    await Promise.allSettled(workers);
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }
}

if (process.env.STORYTIME_WORKER_AUTOSTART === "1") {
  void (async () => {
    try {
      await bootWorker();
    } catch {
      logger.error("StoryTime worker startup failed");
      process.exitCode = 1;
    }
  })();
}
