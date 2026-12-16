import { defineTable } from "convex/server";
import { v } from "convex/values";
import { chapterTurnTables } from "./chapterTurnTables";

export const workerClaimArgs = { jobId: v.id("chapterTurnJobs"), workerId: v.string() };
export const workerFenceArgs = { ...workerClaimArgs, leaseToken: v.string() };
export const workerFailureCode = v.union(
  v.literal("source_unavailable"),
  v.literal("invalid_output"),
  v.literal("provider_unavailable"),
  v.literal("blocked"),
  v.literal("timeout"),
  v.literal("interrupted"),
);
export const workerUsage = v.array(
  v.object({
    stage: v.union(
      v.literal("stt"),
      v.literal("transcript_safety"),
      v.literal("story"),
      v.literal("story_safety"),
      v.literal("image"),
      v.literal("image_safety"),
    ),
    status: v.union(v.literal("succeeded"), v.literal("failed"), v.literal("blocked")),
    provider: v.literal("fixture"),
    model: v.string(),
    units: v.number(),
    unit: v.union(v.literal("audio_ms"), v.literal("request")),
    costMicros: v.literal(0),
  }),
);
export const workerOutput = v.object({
  kind: v.literal("approved"),
  storyBeat: v.string(),
  caption: v.string(),
  nextTurnPrompt: v.string(),
  image: v.object({
    art: v.union(v.literal("garden"), v.literal("ocean"), v.literal("stars")),
    illustration: v.optional(v.object({ sha256: v.string(), version: v.string() })),
  }),
  usage: workerUsage,
});

// Use the existing job table so chapter quarantine and purge cover all persisted worker metadata.
export const chapterTurnProcessingJobs = defineTable({
  ...chapterTurnTables.chapterTurnJobs.validator.fields,
  processingMode: v.optional(v.literal("synthetic")),
  workerId: v.optional(v.string()),
  leaseToken: v.optional(v.string()),
  illustrationStoreGeneration: v.optional(v.string()),
  illustrationLocalStoreId: v.optional(v.string()),
  illustration: v.optional(
    v.object({
      key: v.string(),
      sha256: v.string(),
      byteLength: v.number(),
      width: v.number(),
      height: v.number(),
      contentType: v.literal("image/webp"),
      version: v.union(v.null(), v.string()),
    }),
  ),
  processorRetention: v.optional(
    v.array(
      v.object({
        attempt: v.number(),
        mode: v.union(v.literal("delete"), v.literal("expiry")),
        targetDigest: v.string(),
      }),
    ),
  ),
  settlements: v.optional(
    v.array(
      v.object({
        attempt: v.number(),
        workerId: v.string(),
        leaseDigest: v.string(),
        outcome: v.union(v.literal("finished"), workerFailureCode),
        sceneDigest: v.optional(v.string()),
        usage: workerUsage,
      }),
    ),
  ),
})
  .index("by_due", ["dueAt"])
  .index("by_chapter", ["chapterId"])
  .index("by_illustration_key", ["illustration.key"])
  .index("by_mode_due", ["environment", "processingMode", "dueAt"])
  .index("by_mode_status_fallback", ["environment", "processingMode", "status", "fallbackAt"]);
