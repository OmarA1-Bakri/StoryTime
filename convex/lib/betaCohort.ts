import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { BetaFamily } from "./betaMetrics";

type Environment = Doc<"callSessions">["environment"];
type Chapter = Doc<"chapters">;
type Publication = Doc<"chapterReplayPublications">;
type BetaChapter = BetaFamily[number];

const maxFamilies = 20;
const maxChapters = 400;
const chapterJoinBatchSize = 16;

function validTime(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

// Undefined means a known exclusion. Null means the snapshot cannot be trusted.
async function readChapter(
  db: QueryCtx["db"],
  chapter: Chapter,
  environment: Environment,
  expectedPublication: Publication | undefined,
): Promise<BetaChapter | undefined | null> {
  if (chapter.status === "DELETING" || chapter.status === "DELETED") return undefined;

  const calls = await db
    .query("callSessions")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  const call = calls[0];
  if (
    calls.length !== 1 ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId
  ) {
    return null;
  }
  if (call.environment !== environment) return expectedPublication ? null : undefined;

  // The chapter index also detects a publication bound to this chapter in the wrong partition.
  const publications = await db
    .query("chapterReplayPublications")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  const { createdAt, firstReplayReportedAt } = chapter;
  if (!validTime(createdAt)) return null;
  if (chapter.status !== "READY") {
    return publications.length === 0 && !expectedPublication && firstReplayReportedAt === undefined
      ? { createdAt }
      : null;
  }

  const publication = publications[0];
  if (
    publications.length !== 1 ||
    publication._id !== expectedPublication?._id ||
    publication.callId !== call._id ||
    publication.profileId !== chapter.profileId ||
    publication.chapterVersion !== chapter.version ||
    call.open ||
    call.status !== "ENDED" ||
    !validTime(publication.createdAt) ||
    publication.createdAt < createdAt ||
    (firstReplayReportedAt !== undefined &&
      (!validTime(firstReplayReportedAt) || firstReplayReportedAt < publication.createdAt))
  ) {
    return null;
  }
  return {
    createdAt,
    completedAt: publication.createdAt,
    ...(firstReplayReportedAt === undefined ? {} : { firstReplayReportedAt }),
  };
}

export async function loadBetaCohort(
  ctx: QueryCtx,
  familyIds: readonly Id<"families">[],
  environment: "development" | "test",
): Promise<BetaFamily[] | null> {
  const { db } = ctx;
  if (
    (environment !== "development" && environment !== "test") ||
    familyIds.length === 0 ||
    familyIds.length > maxFamilies ||
    new Set(familyIds).size !== familyIds.length ||
    familyIds.some((id) => db.normalizeId("families", id) !== id)
  ) {
    return null;
  }

  const cohort: BetaFamily[] = [];
  let chaptersRemaining = maxChapters;
  let publicationsRemaining = maxChapters;
  for (const familyId of familyIds) {
    const family = await db.get(familyId);
    if (!family) return null;
    if (family.status !== "active" || family.deletedAt !== undefined) continue;
    const owner = await db.get(family.ownerUserId);
    if (!owner) return null;
    if (
      owner.status !== "active" ||
      owner.identityStatus === "disabled" ||
      owner.identityStatus === "deleted"
    ) {
      continue;
    }

    // Charge all indexed rows, including tombstones and chapters from the other environment.
    const [chapters, publications] = await Promise.all([
      db
        .query("chapters")
        .withIndex("by_family_created", (q) => q.eq("familyId", familyId))
        .take(chaptersRemaining + 1),
      db
        .query("chapterReplayPublications")
        .withIndex("by_family_environment", (q) =>
          q.eq("familyId", familyId).eq("environment", environment),
        )
        .take(publicationsRemaining + 1),
    ]);
    if (chapters.length > chaptersRemaining || publications.length > publicationsRemaining)
      return null;
    chaptersRemaining -= chapters.length;
    publicationsRemaining -= publications.length;

    const chapterIds = new Set(chapters.map((chapter) => chapter._id));
    const publicationsByChapter = new Map<Id<"chapters">, Publication>();
    for (const publication of publications) {
      if (
        !chapterIds.has(publication.chapterId) ||
        publicationsByChapter.has(publication.chapterId)
      )
        return null;
      publicationsByChapter.set(publication.chapterId, publication);
    }

    const retained: BetaChapter[] = [];
    for (let offset = 0; offset < chapters.length; offset += chapterJoinBatchSize) {
      const batch = chapters.slice(offset, offset + chapterJoinBatchSize);
      const joined = await Promise.all(
        batch.map((chapter) =>
          readChapter(db, chapter, environment, publicationsByChapter.get(chapter._id)),
        ),
      );
      for (const chapter of joined) {
        if (chapter === null) return null;
        if (chapter !== undefined) retained.push(chapter);
      }
    }
    cohort.push(retained);
  }
  return cohort;
}
