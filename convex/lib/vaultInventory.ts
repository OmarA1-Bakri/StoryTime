import {
  chapterPlaybackObjectSchema,
  type ChapterPlaybackObject,
} from "../../packages/validators/src/chapterVault";
import {
  compositionObjectSchema,
  maxCompositionThumbnailBytes,
} from "../../packages/validators/src/chapterComposition";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type Publication = Doc<"chapterReplayPublications">;
type Inventory = Doc<"vaultInventories">;
type Partition = Pick<Publication, "familyId" | "environment">;

function storageObject(input: unknown): ChapterPlaybackObject | null {
  const parsed = compositionObjectSchema.safeParse(input);
  if (!parsed.success) return null;
  const reference = parsed.data;
  const result = chapterPlaybackObjectSchema.safeParse({
    key: reference.objectKey,
    version: reference.objectVersion,
    byteLength: reference.sizeBytes,
    sha256: reference.sha256,
  });
  return result.success ? result.data : null;
}

export function publicationObjects(publication: Publication) {
  const video = storageObject(publication.video);
  const captions = storageObject(publication.captions);
  if (!video || !captions || video.key === captions.key) return null;
  const pairBytes = video.byteLength + captions.byteLength;
  if (publication.schemaVersion === 1) {
    return { video, captions, thumbnail: null, sizeBytes: pairBytes };
  }
  if (publication.schemaVersion !== 2) return null;
  const thumbnail = storageObject(publication.thumbnail);
  const prefix = video.key.slice(0, video.key.lastIndexOf("/") + 1);
  if (
    !thumbnail ||
    thumbnail.byteLength > maxCompositionThumbnailBytes ||
    !prefix ||
    video.key !== `${prefix}replay.mp4` ||
    captions.key !== `${prefix}captions.vtt` ||
    thumbnail.key !== `${prefix}thumbnail.jpg`
  ) {
    return null;
  }
  return { video, captions, thumbnail, sizeBytes: pairBytes + thumbnail.byteLength };
}

function validCount(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

async function verifiedBatchBytes(ctx: MutationCtx, publications: readonly Publication[]) {
  const chapters = new Set<Publication["chapterId"]>();
  let total = 0;
  for (const { _id, familyId, environment, chapterId } of publications) {
    if (chapters.has(chapterId)) return null;
    chapters.add(chapterId);
    const matches = await ctx.db
      .query("chapterReplayPublications")
      .withIndex("by_family_environment_chapter", (q) =>
        q.eq("familyId", familyId).eq("environment", environment).eq("chapterId", chapterId),
      )
      .take(2);
    if (matches.length !== 1 || matches[0]._id !== _id) return null;
    const objects = publicationObjects(matches[0]);
    if (!objects || !validCount(objects.sizeBytes)) return null;
    total += objects.sizeBytes;
    if (!validCount(total)) return null;
  }
  return total;
}

function nextGeneration(generation: number) {
  // Fence off any scan started at the last safe generation without wrapping to an old value.
  return validCount(generation) ? generation + 1 : generation;
}

async function advancePartition(
  ctx: MutationCtx,
  { familyId, environment }: Partition,
  publications: readonly Publication[],
  now: number,
  direction: 1 | -1,
) {
  const inventories = await ctx.db
    .query("vaultInventories")
    .withIndex("by_family_environment", (q) =>
      q.eq("familyId", familyId).eq("environment", environment),
    )
    .take(2);
  if (inventories.length === 0) {
    await ctx.db.insert("vaultInventories", {
      schemaVersion: 1,
      familyId,
      environment,
      generation: 1,
    });
    return;
  }

  // Only a singleton can have a trusted snapshot. Even corrupt inventory must allow purge.
  if (inventories.length > 1) {
    for (const inventory of inventories) {
      await ctx.db.patch(inventory._id, {
        generation: nextGeneration(inventory.generation),
        snapshot: undefined,
      });
    }
    return;
  }

  const inventory = inventories[0];
  const generation = nextGeneration(inventory.generation);
  const previous = inventory.snapshot;
  let snapshot: Inventory["snapshot"];
  if (
    validCount(generation) &&
    previous?.generation === inventory.generation &&
    validCount(previous.usedBytes) &&
    validCount(previous.calculatedAt) &&
    validCount(now)
  ) {
    const bytes = await verifiedBatchBytes(ctx, publications);
    if (bytes !== null) {
      const usedBytes = previous.usedBytes + direction * bytes;
      if (validCount(usedBytes)) snapshot = { generation, usedBytes, calculatedAt: now };
    }
  }
  await ctx.db.patch(inventory._id, { generation, snapshot });
}

/** Call immediately after inserting the publication, in the same mutation. */
export async function noteVaultInsert(ctx: MutationCtx, publication: Publication, now: number) {
  await advancePartition(ctx, publication, [publication], now, 1);
}

/** Call before deleting the supplied persisted rows, in the same mutation. */
export async function noteVaultRemoval(
  ctx: MutationCtx,
  publications: readonly Publication[],
  now: number,
) {
  const partitions = new Map<string, Publication[]>();
  for (const publication of publications) {
    const key = `${publication.environment}:${publication.familyId}`;
    const partition = partitions.get(key);
    if (partition) partition.push(publication);
    else partitions.set(key, [publication]);
  }
  for (const partition of partitions.values()) {
    await advancePartition(ctx, partition[0], partition, now, -1);
  }
}
