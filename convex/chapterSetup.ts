import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import {
  commandChapterSetup,
  readChapterSetup,
  type ChapterSetupCommandArgs,
  type ChapterSetupReadArgs,
} from "./lib/chapterSetup";

/**
 * Canonical five-choice story setup (development/test sandbox only).
 *
 * The caller supplies only its call, its own signed LiveKit participant SID and compare-and-set
 * versions. The adult, trusted device, chapter role, both connections, recording authority, room
 * binding and approved option catalogue are derived from the verified session and persisted
 * evidence. `read` returns `null` for any denial; `command` performs one exact choose/lock command
 * and returns the same projection or `null`.
 *
 * Neither function grants media, changes call authority, starts or stops recording, captures a
 * turn, or calls an AI provider. A successful lock durably advances the chapter through
 * `SEED_LOCKED` to `STORY_ACTIVE` and allocates the first OPEN baton at version 1.
 */
const category = v.union(
  v.literal("character"),
  v.literal("setting"),
  v.literal("problem"),
  v.literal("tone"),
  v.literal("visualFormat"),
);
const role = v.union(v.literal("remote"), v.literal("child"));
const option = v.object({ id: v.string(), label: v.string() });
const choice = v.object({
  category,
  optionId: v.string(),
  label: v.string(),
  role,
});
const chapterSetupView = v.object({
  callId: v.id("callSessions"),
  version: v.number(),
  authorityRevision: v.number(),
  chapterVersion: v.number(),
  role,
  phase: v.union(v.literal("choosing"), v.literal("confirming"), v.literal("locked")),
  actor: role,
  category: v.union(category, v.null()),
  options: v.array(option),
  choices: v.array(choice),
  batonVersion: v.number(),
  continuation: v.optional(
    v.object({ chapterNumber: v.number(), title: v.string(), summary: v.string() }),
  ),
});

export const read = query({
  args: {
    callId: v.id("callSessions"),
    participantSid: v.string(),
  },
  returns: v.union(chapterSetupView, v.null()),
  handler: readChapterSetup,
});

export const command = mutation({
  args: {
    callId: v.id("callSessions"),
    participantSid: v.string(),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    expectedChapterVersion: v.number(),
    requestId: v.string(),
    command: v.union(v.literal("choose"), v.literal("lock")),
    /** Present only for `choose`; `lock` must omit it. */
    optionId: v.optional(v.string()),
  },
  returns: v.union(chapterSetupView, v.null()),
  handler: commandChapterSetup,
});

export type { ChapterSetupCommandArgs, ChapterSetupReadArgs };
