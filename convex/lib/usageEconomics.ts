import {
  summarizeTurnUsage,
  usageEconomicsPageSchema,
  type CompositionUsage,
  type UsageEconomicsPage,
} from "@storytime/validators";
import { ConvexError } from "convex/values";
import { z } from "zod";
import { compositionObservationSchema } from "../../packages/validators/src/chapterComposition";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { hasChapterDeletion } from "./chapterCredits";
import { optionalAdultSession, scopeAuthority } from "./chapterVault";
import { readProfileConsentAuthority } from "./consentGrants";
import { readEgressUsage } from "./egressUsage";
import { readParticipantUsage } from "./participantUsage";

type AdultSession = NonNullable<Awaited<ReturnType<typeof optionalAdultSession>>>;
type Chapter = Doc<"chapters">;
type ChapterUsage = UsageEconomicsPage["chapters"][number];
type ErrorCode =
  "usage_access_denied" | "usage_page_invalid" | "usage_limit_exceeded" | "usage_unavailable";

const pageSize = 8;
const maxJobsPerChapter = 64;
const maxCursorLength = 4096;
const maxCompositionAttempts = 3;
const computeHistorySchema = z
  .array(
    z
      .object({
        attemptId: z.string().min(1),
        claimedAt: z.number().int().safe().nonnegative(),
        observations: z.array(compositionObservationSchema).max(128),
        sealed: z.boolean(),
        terminalAt: z.number().int().safe().nonnegative().optional(),
        outcome: z.enum(["committed", "failed", "expired", "cancelled"]).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(maxCompositionAttempts);
const visibleStatuses = new Set<Chapter["status"]>([
  "FINALIZING",
  "RECOVERING",
  "STOPPED",
  "COMPOSING",
  "COMPOSITION_FAILED",
  "READY",
]);

function fail(code: ErrorCode): never {
  throw new ConvexError({ code });
}

async function readCompositionUsage(
  ctx: QueryCtx,
  chapter: Chapter,
  call: Doc<"callSessions">,
): Promise<CompositionUsage | undefined> {
  const jobs = await ctx.db
    .query("chapterCompositionOutbox")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  const job = jobs[0];
  if (
    jobs.length !== 1 ||
    job.schemaVersion !== 1 ||
    job.kind !== "COMPOSE_REPLAY" ||
    job.manifestVersion !== 1 ||
    job.chapterId !== chapter._id ||
    job.idempotencyKey !== `compose:${chapter._id}:1` ||
    !Number.isSafeInteger(job.attempt) ||
    job.attempt < 1 ||
    job.attempt > maxCompositionAttempts
  ) {
    return;
  }
  const history = computeHistorySchema.safeParse(job.computeAttempts);
  if (!history.success || history.data.length > job.attempt) return;

  const boundaries = await ctx.db
    .query("chapterReplayBoundaries")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  const boundary = boundaries[0];
  if (
    boundaries.length !== 1 ||
    boundary.schemaVersion !== 1 ||
    boundary._id !== job.boundaryId ||
    boundary.chapterId !== chapter._id ||
    boundary.familyId !== chapter.familyId ||
    boundary.profileId !== chapter.profileId ||
    boundary.callId !== call._id ||
    boundary.environment !== call.environment
  ) {
    return;
  }

  let sealedAttempts = 0;
  let measuredChildren = 0;
  let unmeasuredChildren = 0;
  let observedCpuMicros = 0;
  const seen = new Set<string>();
  for (const [index, entry] of history.data.entries()) {
    const terminal = entry.terminalAt !== undefined;
    if (
      seen.has(entry.attemptId) ||
      (entry.sealed && entry.observations.length === 0) ||
      terminal !== (entry.outcome !== undefined) ||
      (!terminal && index !== history.data.length - 1)
    ) {
      return;
    }
    seen.add(entry.attemptId);
    if (entry.sealed) sealedAttempts++;
    for (const { cpuMicros } of entry.observations) {
      if (cpuMicros === null) {
        unmeasuredChildren++;
      } else {
        measuredChildren++;
        observedCpuMicros += cpuMicros;
      }
    }
  }

  return {
    attempts: job.attempt,
    sealedAttempts,
    measuredChildren,
    unmeasuredChildren,
    observedCpuMicros: measuredChildren === 0 ? null : observedCpuMicros,
  };
}

async function readVisibleChapterUsage(
  ctx: QueryCtx,
  session: AdultSession,
  chapter: Chapter,
  now: number,
): Promise<ChapterUsage | null> {
  if (!visibleStatuses.has(chapter.status)) return null;
  const authority = await scopeAuthority(ctx, session, chapter, "vault:view");
  if (!authority || authority.member.role !== "owner") return null;

  const calls = await ctx.db
    .query("callSessions")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  const call = calls[0];
  if (
    calls.length !== 1 ||
    call.environment !== session.environment ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId ||
    (await hasChapterDeletion(ctx, call, authority.family.ownerUserId))
  ) {
    return null;
  }

  const consent = await readProfileConsentAuthority(ctx, chapter, ["private_replay"], now);
  if (!consent.allowed) return null;

  const jobs = await ctx.db
    .query("chapterTurnJobs")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(maxJobsPerChapter + 1);
  if (jobs.length > maxJobsPerChapter) fail("usage_limit_exceeded");

  const scopedJobs = jobs.filter(
    (job) => job.environment === session.environment && job.callId === call._id,
  );
  const summary = summarizeTurnUsage(scopedJobs);
  const compositionUsage = await readCompositionUsage(ctx, chapter, call);
  const egressUsage = await readEgressUsage(ctx, chapter, call);
  const participantUsage = await readParticipantUsage(ctx, chapter, call);
  const { deliveryUsage } = chapter;
  return {
    createdAt: chapter.createdAt,
    summary,
    ...(deliveryUsage === undefined ? {} : { deliveryUsage }),
    ...(compositionUsage === undefined ? {} : { compositionUsage }),
    ...(egressUsage === undefined ? {} : { egressUsage }),
    ...(participantUsage === undefined ? {} : { participantUsage }),
  };
}

export async function readUsageEconomicsPage(
  ctx: QueryCtx,
  familyId: Id<"families">,
  cursor: string | null,
  now: number,
): Promise<UsageEconomicsPage> {
  try {
    const session = await optionalAdultSession(ctx);
    if (!session) fail("usage_access_denied");
    const authority = await scopeAuthority(ctx, session, { familyId }, "vault:view");
    if (!authority || authority.member.role !== "owner") fail("usage_access_denied");
    if (cursor !== null && (cursor.length === 0 || cursor.length > maxCursorLength)) {
      fail("usage_page_invalid");
    }

    const result = await ctx.db
      .query("chapters")
      .withIndex("by_family_created", (q) => q.eq("familyId", familyId))
      .order("desc")
      .paginate({ cursor, numItems: pageSize, maximumRowsRead: pageSize });
    const entries = await Promise.all(
      result.page.map((chapter) => readVisibleChapterUsage(ctx, session, chapter, now)),
    );
    return usageEconomicsPageSchema.parse({
      chapters: entries.filter((entry) => entry !== null),
      nextCursor: result.isDone ? null : result.continueCursor,
    });
  } catch (error) {
    const data: unknown = error instanceof ConvexError ? error.data : null;
    if (
      cursor !== null &&
      ((error instanceof Error && error.message.includes("InvalidCursor")) ||
        (typeof data === "object" &&
          data !== null &&
          "paginationError" in data &&
          data.paginationError === "InvalidCursor"))
    ) {
      fail("usage_page_invalid");
    }
    if (
      error instanceof ConvexError &&
      typeof data === "object" &&
      data !== null &&
      "code" in data
    ) {
      if (
        data.code === "usage_access_denied" ||
        data.code === "usage_page_invalid" ||
        data.code === "usage_limit_exceeded"
      )
        throw error;
    }
    fail("usage_unavailable");
  }
}
