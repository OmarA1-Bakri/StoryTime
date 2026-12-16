import {
  chapterIllustrationKey,
  chapterIllustrationRequests,
} from "../../packages/validators/src/chapterIllustration";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { LiveSetupAuthority } from "./chapterSetup";
import { sha256 } from "./turnProcessorRetention";

type Scene = Extract<Doc<"chapterTurnScenes">, { source: "reviewed_sample" }>;

/** Checks the publication chain after the caller has established live participant authority. */
export async function readPublishedSceneIllustration(
  ctx: QueryCtx,
  { environment, call, chapter, recording }: LiveSetupAuthority,
  baton: Doc<"chapterBatons">,
  scene: Scene,
  now: number,
) {
  if (
    !scene.illustrationJobId ||
    scene._id !== baton.sceneId ||
    scene.chapterId !== chapter._id ||
    scene.schemaVersion !== 1 ||
    scene.sampleVersion !== 1 ||
    scene.fallback ||
    !Number.isSafeInteger(scene.publishedAt) ||
    scene.publishedAt < recording.startedAt ||
    scene.publishedAt > now
  ) {
    return null;
  }

  const [turn, job, scenes] = await Promise.all([
    ctx.db.get(scene.turnId),
    ctx.db.get(scene.illustrationJobId),
    ctx.db
      .query("chapterTurnScenes")
      .withIndex("by_chapter_version", (q) =>
        q.eq("chapterId", chapter._id).eq("version", scene.version),
      )
      .take(2),
  ]);
  if (
    scenes.length !== 1 ||
    scenes[0]._id !== scene._id ||
    turn?.schemaVersion !== 1 ||
    turn.callId !== call._id ||
    turn.chapterId !== chapter._id ||
    turn.batonId !== baton._id ||
    turn.recordingId !== recording._id ||
    turn.state.kind !== "published" ||
    turn.state.sceneId !== scene._id ||
    turn.state.publishedAt !== scene.publishedAt ||
    job?.schemaVersion !== 1 ||
    job.environment !== environment ||
    job.processingMode !== "synthetic" ||
    job.status !== "published" ||
    job.callId !== call._id ||
    job.chapterId !== chapter._id ||
    job.turnId !== turn._id ||
    job.terminalAt !== scene.publishedAt ||
    !Number.isSafeInteger(job.batonVersion) ||
    job.batonVersion <= turn.openedBatonVersion ||
    job.batonVersion >= baton.version
  ) {
    return null;
  }

  const image = chapterIllustrationRequests.confirm.shape.image.safeParse(job.illustration);
  if (!image.success) return null;

  const key = chapterIllustrationKey(
    await sha256(JSON.stringify([environment, chapter._id, turn._id])),
  );
  if (image.data.key !== key) return null;

  const [owners, digest] = await Promise.all([
    ctx.db
      .query("chapterTurnJobs")
      .withIndex("by_illustration_key", (q) => q.eq("illustration.key", key))
      .take(2),
    sha256(
      JSON.stringify([
        scene.art,
        scene.caption,
        scene.fallback,
        [image.data.sha256, image.data.version],
      ]),
    ),
  ]);
  const receipts = job.settlements?.filter((receipt) => receipt.attempt === job.attempt);
  return owners.length === 1 &&
    owners[0]._id === job._id &&
    receipts?.length === 1 &&
    receipts[0].outcome === "finished" &&
    receipts[0].sceneDigest === digest
    ? image.data
    : null;
}
