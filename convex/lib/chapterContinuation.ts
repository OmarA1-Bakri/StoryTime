import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  actingDevice,
  callEnvironment,
  createCall,
  nextAdventureChapterNumber,
  requireCallRecipientDevice,
  requireRequestId,
  resolveAuthority,
} from "./calls";
import { buildContinuity } from "./chapterContinuity";
import { readVaultChapter } from "./chapterVault";

type StartArgs = {
  chapterId: Id<"chapters">;
  requestId: string;
  expectedChapterNumber: number;
};

type Chapter = Doc<"chapters">;
type Call = Doc<"callSessions">;

async function digest(parts: readonly (string | number)[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function lockedContinuity(ctx: QueryCtx, chapter: Chapter, call: Call) {
  const setups = await ctx.db
    .query("chapterSetupStates")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  const setup = setups[0];
  if (
    setups.length !== 1 ||
    setup.schemaVersion !== 1 ||
    setup.phase !== "locked" ||
    setup.callId !== call._id ||
    setup.environment !== call.environment ||
    setup.familyId !== chapter.familyId ||
    setup.profileId !== chapter.profileId ||
    setup.binding.callId !== call._id ||
    setup.binding.chapterId !== chapter._id ||
    setup.binding.environment !== call.environment ||
    setup.lockedByAdultId !== call.callerAdultId ||
    setup.lockedByDeviceId !== call.callerDeviceId ||
    setup.actor !== "remote" ||
    setup.category !== undefined ||
    setup.batonVersion !== 1 ||
    !setup.seed ||
    setup.lockedAt === undefined ||
    !Number.isSafeInteger(setup.lockedAt) ||
    setup.lockedAt < setup.createdAt ||
    setup.lockedAt > setup.updatedAt ||
    setup.lockedFromVersion === undefined ||
    !Number.isSafeInteger(setup.lockedFromVersion) ||
    setup.lockedFromVersion < 1 ||
    setup.chapterVersion !== setup.lockedFromVersion + 2 ||
    setup.chapterVersion > chapter.version
  ) {
    return null;
  }
  const { seed, lockedAt } = setup;
  if (
    !setup.choices.every(
      (choice) =>
        seed[choice.category] === choice.label &&
        choice.decidedAt >= setup.createdAt &&
        choice.decidedAt <= lockedAt,
    )
  ) {
    return null;
  }
  const details = buildContinuity(setup.choices);
  if (!details) return null;
  // buildContinuity validates all five category IDs and their canonical order as one catalogue.
  const [character, setting, problem, tone, visualFormat] = setup.choices;
  return {
    ...details,
    seedOptionIds: {
      character: character.optionId,
      setting: setting.optionId,
      problem: problem.optionId,
      tone: tone.optionId,
      visualFormat: visualFormat.optionId,
    },
  };
}

async function requireSource(ctx: QueryCtx, chapterId: Id<"chapters">, now: number) {
  const environment = callEnvironment();
  const device = await actingDevice(ctx, environment);
  // The existing Vault path checks the verified publication, replay consent, profile, deletion
  // and adult session. It also blocks devices in handoff and accounts pending removal.
  const entry = await readVaultChapter(ctx, chapterId, now);
  if (entry?.status !== "READY" || !entry.replay.canPlay) {
    throw new ConvexError({ code: "call_chapter_unavailable" });
  }

  const [chapter, calls] = await Promise.all([
    ctx.db.get(chapterId),
    ctx.db
      .query("callSessions")
      .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
      .take(2),
  ]);
  const call = calls[0];
  if (!chapter || calls.length !== 1) {
    throw new ConvexError({ code: "call_chapter_unavailable" });
  }
  if (call.callerAdultId !== device.adultUserId) {
    throw new ConvexError({ code: "call_access_denied" });
  }

  const details = await lockedContinuity(ctx, chapter, call);
  const chapterNumber = chapter.continuation?.chapterNumber ?? 1;
  if (
    !details ||
    (chapter.continuation &&
      (!Number.isSafeInteger(chapterNumber) ||
        chapterNumber < 2 ||
        !/^[0-9a-f]{64}$/.test(chapter.continuation.lineageKey)))
  ) {
    throw new ConvexError({ code: "call_chapter_unavailable" });
  }

  // A legacy or ordinary chapter is the root of its own lineage. Deriving the key leaves its
  // saved row immutable and avoids storing a reference to source content in a later chapter.
  const lineageKey =
    chapter.continuation?.lineageKey ?? (await digest(["chapter-adventure-v1", chapterId]));
  return { call, chapterNumber, lineageKey, ...details };
}

export async function previewChapterContinuation(ctx: QueryCtx, chapterId: Id<"chapters">) {
  try {
    const now = Date.now();
    const { call, chapterNumber, lineageKey, title, summary } = await requireSource(
      ctx,
      chapterId,
      now,
    );
    await resolveAuthority(ctx, call, now);
    await requireCallRecipientDevice(ctx, call.recipientAdultId, call.environment);
    const nextChapterNumber = await nextAdventureChapterNumber(ctx, call, lineageKey);
    return { chapterNumber, nextChapterNumber, title, summary };
  } catch (error) {
    if (error instanceof ConvexError) return null;
    throw error;
  }
}

export async function startChapterContinuation(
  ctx: MutationCtx,
  { chapterId, requestId, expectedChapterNumber }: StartArgs,
) {
  requireRequestId(requestId);
  if (!Number.isSafeInteger(expectedChapterNumber) || expectedChapterNumber < 2) {
    throw new ConvexError({ code: "call_version_invalid" });
  }
  const { call, lineageKey, seedOptionIds } = await requireSource(ctx, chapterId, Date.now());
  const requestFingerprint = await digest([
    "chapter-continuation-create-v1",
    chapterId,
    expectedChapterNumber,
  ]);
  // Source authority and number allocation share the same transaction as normal call creation.
  const result = await createCall(
    ctx,
    {
      familyId: call.familyId,
      profileId: call.profileId,
      recipientAdultId: call.recipientAdultId,
      requestId,
    },
    { lineageKey, chapterNumber: expectedChapterNumber, requestFingerprint, seedOptionIds },
  );
  return {
    callId: result.callId,
    chapterId: result.chapterId,
    chapterNumber: expectedChapterNumber,
  };
}
