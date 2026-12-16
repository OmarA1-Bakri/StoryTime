import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  compositionFinalVerificationSchema,
  compositionReceiptSchema,
  compositionVerificationSchema,
  type ChapterCompositionCommand,
} from "../../../../packages/validators/src/chapterComposition";
import type {
  ChapterCompositionClient,
  CompositionSnapshot,
} from "../providers/chapterCompositionClient";
import type { LocalIllustrationStoreBinding } from "../providers/chapterTurnClient";
import type {
  PrivateReplayObject,
  PrivateReplayStorage,
} from "../providers/storage/PrivateReplayStorage";
import {
  InvalidReviewedChapterAssets,
  materializeChapterAssets,
  type ChapterObject,
  type ChapterObjectDraft,
} from "./chapterAssets";
import { buildChapterManifest } from "./chapterManifest";
import { renderChapterReplay } from "./chapterRender";
import {
  verifyChapterReplay,
  verifyFinalChapterReplay,
  type ChapterReplayVerificationDependencies,
} from "./chapterReplayVerification";
import { createCompositionCompute } from "./compositionCompute";
import { createReplayIllustrationReader } from "./readReplayIllustration";

type Failure = Extract<ChapterCompositionCommand, { op: "fail" }>["code"];
type ComposeResult = "published" | "failed" | "lease_lost" | "commit_unconfirmed";
export type ChapterCompositionDependencies = Readonly<{
  queue: ChapterCompositionClient;
  storage: PrivateReplayStorage;
  scratchRoot: string;
  fontPath: string;
  localIllustrationStore?: LocalIllustrationStoreBinding;
}>;

const HEARTBEAT_MS = 5_000;
const IDLE_MS = 2_000;

class CompositionFailure extends Error {
  constructor(
    readonly code: Failure,
    readonly retryable: boolean,
  ) {
    super(code);
  }
}

function storageReference(object: ChapterObject): PrivateReplayObject {
  return {
    key: object.objectKey,
    version: object.objectVersion,
    byteLength: object.sizeBytes,
    sha256: object.sha256,
  };
}

function matchesDraft(stored: PrivateReplayObject, draft: ChapterObjectDraft) {
  return (
    stored.key === draft.objectKey &&
    stored.byteLength === draft.sizeBytes &&
    stored.sha256 === draft.sha256
  );
}

function draftOf({ objectKey, sha256, sizeBytes }: ChapterObjectDraft): ChapterObjectDraft {
  return { objectKey, sha256, sizeBytes };
}

function requireLinkedAssets(
  { source, scenes, receipt }: CompositionSnapshot,
  localIllustrationStore: LocalIllustrationStoreBinding | undefined,
) {
  for (const { illustration, sceneVersion } of scenes) {
    if (!illustration) continue;
    if (!localIllustrationStore || illustration.localStoreId !== localIllustrationStore.expectedId)
      throw new InvalidReviewedChapterAssets();
    if (source.assets.length === 0 && !receipt) continue;

    const { image } = illustration;
    const assets = source.assets.filter(
      (asset) => asset.kind === "scene" && asset.sceneVersion === sceneVersion,
    );
    const asset = assets[0];
    if (
      assets.length !== 1 ||
      asset.kind !== "scene" ||
      asset.format !== "image/webp" ||
      asset.objectKey !==
        `composition-assets/${source.scope.environment}/${source.attempt.id}/${sceneVersion}.webp` ||
      asset.sha256 !== image.sha256 ||
      asset.sizeBytes !== image.byteLength
    ) {
      throw new InvalidReviewedChapterAssets();
    }
  }
}

export async function composeClaimedChapter(
  initial: CompositionSnapshot,
  { queue, storage, scratchRoot, fontPath, localIllustrationStore }: ChapterCompositionDependencies,
  stop: AbortSignal,
): Promise<ComposeResult> {
  const { lease } = initial;
  const hasLinkedScenes = initial.scenes.some((scene) => scene.illustration !== undefined);
  const authority = new AbortController();
  const signal = AbortSignal.any([stop, authority.signal]);
  const compute = createCompositionCompute(
    (observations, sealed, active) =>
      queue.execute({ op: "compute", lease, observations, sealed }, active),
    authority.signal,
  );
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let leaseUntil = initial.leaseUntil;
  let attemptedCommit = false;

  function trackExpiry(until: number) {
    clearTimeout(deadline);
    leaseUntil = until;
    const remaining = until - Date.now();
    if (remaining <= 0) authority.abort();
    else deadline = setTimeout(() => authority.abort(), Math.min(remaining, 2_147_483_647));
  }

  trackExpiry(leaseUntil);
  const heartbeats = (async () => {
    try {
      while (!signal.aborted) {
        const interval = Math.max(1, Math.min(HEARTBEAT_MS, (leaseUntil - Date.now()) / 3));
        await delay(interval, undefined, { signal });
        const current = await queue.execute({ op: "heartbeat", lease }, signal);
        if (!current || signal.aborted) break;
        trackExpiry(current.leaseUntil);
      }
    } catch {
      // Uncertain lease authority cancels local work. The durable queue can re-claim it.
    } finally {
      if (!stop.aborted) authority.abort();
    }
  })();

  function requireAccepted(accepted: boolean): void {
    if (!accepted) {
      authority.abort();
      throw new Error("chapter_composition_lease_lost");
    }
  }

  function current(snapshot: CompositionSnapshot | null): CompositionSnapshot {
    if (
      !snapshot ||
      !isDeepStrictEqual(snapshot.lease, lease) ||
      !isDeepStrictEqual(snapshot.scenes, initial.scenes) ||
      (hasLinkedScenes &&
        (snapshot.leaseUntil <= Date.now() ||
          !isDeepStrictEqual(
            { ...snapshot.source, assets: [] },
            { ...initial.source, assets: [] },
          )))
    ) {
      authority.abort();
      throw new Error("chapter_composition_lease_lost");
    }
    signal.throwIfAborted();
    return snapshot;
  }

  async function load(active: AbortSignal) {
    active.throwIfAborted();
    const snapshot = current(await queue.execute({ op: "load", lease }, active));
    active.throwIfAborted();
    requireLinkedAssets(snapshot, localIllustrationStore);
    return snapshot;
  }

  async function write(
    draft: ChapterObjectDraft,
    bytes: AsyncIterable<Uint8Array>,
    active: AbortSignal,
  ): Promise<ChapterObject> {
    await load(active);
    active.throwIfAborted();
    const stored = await storage.createImmutable(draft.objectKey, bytes, {
      sha256: draft.sha256,
      byteLength: draft.sizeBytes,
      signal: active,
    });
    if (!matchesDraft(stored, draft)) throw new Error("chapter_composition_storage_mismatch");
    const object = { ...draft, objectVersion: stored.version };
    requireAccepted(await queue.execute({ op: "object", lease, object }, active));
    return object;
  }

  const openPrivateVersion: ChapterReplayVerificationDependencies["openPrivateVersion"] = async (
    _claim,
    request,
    active,
  ) => {
    const contentType = request.objectKey.endsWith("/replay.mp4")
      ? "video/mp4"
      : request.objectKey.endsWith("/captions.vtt")
        ? "text/vtt"
        : request.objectKey.endsWith("/thumbnail.jpg")
          ? "image/jpeg"
          : null;
    if (!contentType) return null;
    const object = await storage.head(request.objectKey, request.objectVersion);
    if (!object || object.key !== request.objectKey || object.version !== request.objectVersion)
      return null;
    return {
      objectKey: object.key,
      objectVersion: object.version,
      contentType,
      visibility: "private",
      immutable: true,
      gatewayOnly: true,
      bytes: await storage.readPinned(object, { signal: active }),
    };
  };

  try {
    signal.throwIfAborted();
    let snapshot = current(initial);
    if (snapshot.source.scope.environment !== "test" && snapshot.source.scope.environment !== "dev")
      throw new CompositionFailure("invalid_input", false);
    if (
      hasLinkedScenes &&
      process.env.APP_ENV !== (snapshot.source.scope.environment === "dev" ? "development" : "test")
    ) {
      throw new CompositionFailure("invalid_input", false);
    }
    requireLinkedAssets(snapshot, localIllustrationStore);
    if (snapshot.source.assets.length === 0 && !snapshot.receipt) {
      if (hasLinkedScenes) {
        // With published scenes and no asset receipts yet, only the missing assets may fail.
        const preflight = buildChapterManifest(snapshot.source);
        if (preflight.status !== "rejected" || preflight.code !== "asset_conflict")
          throw new CompositionFailure("invalid_input", false);
      }
      const readIllustration = localIllustrationStore
        ? createReplayIllustrationReader({
            localIllustrationStore,
            authorize: async (active) => {
              const fresh = await load(active);
              return fresh.source.assets.length === 0 && fresh.receipt === null;
            },
          })
        : undefined;
      const assets = await materializeChapterAssets(
        snapshot.source,
        snapshot.scenes,
        async (objects, active) =>
          requireAccepted(
            await queue.execute({ op: "intent", lease, kind: "asset", objects }, active),
          ),
        async (draft, bytes, active) => {
          async function* contents() {
            yield bytes;
          }
          return write(draft, contents(), active);
        },
        signal,
        readIllustration,
      );
      snapshot = current(
        await queue.execute(
          {
            op: "assets",
            lease,
            assets,
          },
          signal,
        ),
      );
      requireLinkedAssets(snapshot, localIllustrationStore);
    }

    const canonical = buildChapterManifest(snapshot.source);
    if (canonical.status !== "built") throw new CompositionFailure("invalid_input", false);
    const { manifest } = canonical;

    if (!snapshot.receipt) {
      const rendered = await compute.run(renderChapterReplay, {
        manifest,
        leaseId: lease.leaseId,
        scratchRoot,
        fontPath,
        signal,
        authorize: async (active) => {
          const { source } = await load(active);
          return { leaseId: lease.leaseId, source };
        },
        readPrivate: async function* (ref, active) {
          yield* await storage.readPinned(storageReference(ref), { signal: active });
        },
        stage: async ({ video, captions, thumbnail, manifestSha256, stageId }, active) => {
          const videoDraft = draftOf(video);
          const captionsDraft = draftOf(captions);
          const thumbnailDraft = draftOf(thumbnail);
          requireAccepted(
            await queue.execute(
              {
                op: "intent",
                lease,
                kind: "stage",
                stageId,
                manifestSha256,
                objects: [videoDraft, captionsDraft, thumbnailDraft],
              },
              active,
            ),
          );
          const storedVideo = await write(videoDraft, video.bytes, active);
          const storedCaptions = await write(captionsDraft, captions.bytes, active);
          const storedThumbnail = await write(thumbnailDraft, thumbnail.bytes, active);
          return {
            videoVersion: storedVideo.objectVersion,
            captionsVersion: storedCaptions.objectVersion,
            thumbnailVersion: storedThumbnail.objectVersion,
          };
        },
        // The queue's orphan sweep sees all intents, including writes that lost their receipt.
        discard: async () => {},
      });
      if (rendered.status !== "staged") {
        const permanent = [
          "manifest_mismatch",
          "render_limits",
          "unsupported_input",
          "size_mismatch",
          "checksum_mismatch",
          "invalid_captions",
          "invalid_output",
        ].includes(rendered.code);
        throw new CompositionFailure(permanent ? "invalid_input" : "transient", !permanent);
      }
      requireAccepted(
        await queue.execute(
          {
            op: "receipt",
            lease,
            receipt: compositionReceiptSchema.parse(rendered.receipt),
          },
          signal,
        ),
      );
      snapshot = await load(signal);
    }

    const verificationInput = { manifest, leaseId: lease.leaseId, scratchRoot, signal };
    const receipt = snapshot.receipt;
    if (!receipt) throw new Error("chapter_composition_receipt_missing");
    if (!snapshot.stageVerified) {
      const staged = await compute.run(verifyChapterReplay, verificationInput, {
        loadAuthority: async (_claim, active) => {
          const { source, receipt } = await load(active);
          return receipt && { source, receipt };
        },
        openPrivateVersion,
      });
      if (staged.status !== "verified")
        throw new CompositionFailure("verification_failed", staged.retryable);
      requireAccepted(
        await queue.execute(
          {
            op: "stageVerified",
            lease,
            verification: compositionVerificationSchema.parse(staged),
          },
          signal,
        ),
      );
      snapshot = await load(signal);
    }

    if (!snapshot.finalObjects) {
      const video = { ...draftOf(receipt.video), objectKey: manifest.output.videoKey };
      const captions = { ...draftOf(receipt.captions), objectKey: manifest.output.captionsKey };
      const thumbnail = { ...draftOf(receipt.thumbnail), objectKey: manifest.output.thumbnailKey };
      requireAccepted(
        await queue.execute(
          {
            op: "intent",
            lease,
            kind: "final",
            stageId: receipt.stageId,
            manifestSha256: manifest.sha256,
            objects: [video, captions, thumbnail],
          },
          signal,
        ),
      );
      async function* readStaged(object: ChapterObject) {
        yield* await storage.readPinned(storageReference(object), { signal });
      }
      await write(video, readStaged(receipt.video), signal);
      await write(captions, readStaged(receipt.captions), signal);
      await write(thumbnail, readStaged(receipt.thumbnail), signal);
    }

    const verified = await compute.run(verifyFinalChapterReplay, verificationInput, {
      loadAuthority: async (_claim, active) => {
        const { source, receipt, stageVerified, finalObjects } = await load(active);
        return receipt && stageVerified && finalObjects ? { source, receipt, finalObjects } : null;
      },
      openPrivateVersion,
    });
    if (verified.status !== "verified")
      throw new CompositionFailure("verification_failed", verified.retryable);

    const command = {
      op: "commit",
      lease,
      verification: compositionFinalVerificationSchema.parse(verified),
    } as const;
    await compute.finish();
    signal.throwIfAborted();
    attemptedCommit = true;
    let committed: boolean;
    try {
      committed = await queue.execute(command, signal);
    } catch {
      // A lost acknowledgement may follow a successful CAS. Repeat the exact command once.
      stop.throwIfAborted();
      committed = await queue.execute(command, stop);
    }
    return committed ? "published" : "commit_unconfirmed";
  } catch (error) {
    if (attemptedCommit) return "commit_unconfirmed";
    await compute.finish();
    if (authority.signal.aborted) return "lease_lost";
    const failure = stop.aborted
      ? new CompositionFailure("cancelled", true)
      : error instanceof InvalidReviewedChapterAssets
        ? new CompositionFailure("invalid_input", false)
        : error instanceof CompositionFailure
          ? error
          : new CompositionFailure("transient", true);
    try {
      return (await queue.execute(
        {
          op: "fail",
          lease,
          code: failure.code,
          retryable: failure.retryable,
        },
        AbortSignal.timeout(5_000),
      ))
        ? "failed"
        : "lease_lost";
    } catch {
      return "lease_lost";
    }
  } finally {
    clearTimeout(deadline);
    authority.abort();
    await heartbeats;
  }
}

export async function sweepChapterCompositionOrphan(
  { queue, storage }: Pick<ChapterCompositionDependencies, "queue" | "storage">,
  signal: AbortSignal,
): Promise<boolean> {
  const claim = await queue.execute({ op: "claimOrphan" }, signal);
  if (!claim) return false;
  const { orphanId, cleanupLeaseId, object } = claim;
  const stored = await storage.head(object.objectKey);
  if (
    stored &&
    (!matchesDraft(stored, object) ||
      (object.objectVersion !== undefined && stored.version !== object.objectVersion))
  )
    throw new Error("chapter_composition_orphan_mismatch");

  const fence = {
    orphanId,
    cleanupLeaseId,
    objectVersion: stored?.version ?? object.objectVersion ?? null,
  };
  const authorize = () => queue.execute({ op: "authorizeOrphan", ...fence }, signal);
  if (stored) {
    if (!(await storage.deleteExact(stored, authorize))) return false;
  } else if (!(await storage.fenceMissing(object.objectKey, authorize))) {
    return false;
  }
  return queue.execute({ op: "completeOrphan", ...fence }, signal);
}

export async function runChapterCompositionLoop(
  dependencies: ChapterCompositionDependencies,
  concurrency: number,
  signal: AbortSignal,
  report: (event: "service_unavailable" | "job_unconfirmed" | "orphan_unavailable") => void,
) {
  async function poll(lane: "compose" | "orphan") {
    while (!signal.aborted) {
      try {
        if (lane === "orphan") {
          if (await sweepChapterCompositionOrphan(dependencies, signal)) continue;
        } else {
          const claim = await dependencies.queue.execute({ op: "claim" }, signal);
          if (claim) {
            const result = await composeClaimedChapter(claim, dependencies, signal);
            if (result === "commit_unconfirmed") report("job_unconfirmed");
            continue;
          }
        }
      } catch {
        if (!signal.aborted)
          report(lane === "compose" ? "service_unavailable" : "orphan_unavailable");
      }
      await delay(IDLE_MS, undefined, { signal }).catch(() => undefined);
    }
  }
  await Promise.all([
    poll("orphan"),
    ...Array.from({ length: concurrency }, () => poll("compose")),
  ]);
}
