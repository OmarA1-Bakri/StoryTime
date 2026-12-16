import { z } from "zod";
import { resolveChapterSetupSeed } from "./chapterSetup";

const artSchema = z.enum(["garden", "ocean", "stars"]);
const candidateSchema = z
  .object({
    art: artSchema,
    caption: z.string().min(1).max(160),
    review: z.enum(["approved", "blocked"]),
  })
  .strict();

export type ChapterSampleScene = {
  art: z.infer<typeof artSchema>;
  caption: string;
  fallback: boolean;
};

const selectionSchema = z
  .object({
    sequence: z.number().int().positive().safe(),
    ageBand: z.enum(["6-8", "9-10", "11-12"]),
    seed: z.unknown(),
    forceFallback: z.boolean().optional(),
  })
  .strict();

const artBySetting = new Map<string, ChapterSampleScene["art"]>([
  ["setting-cloud-garden", "garden"],
  ["setting-crystal-cave", "stars"],
  ["setting-candy-planet", "stars"],
  ["setting-sunken-library", "ocean"],
  ["setting-floating-market", "ocean"],
  ["setting-clockwork-forest", "garden"],
  ["setting-aurora-train", "stars"],
  ["setting-volcano-lab", "stars"],
  ["setting-drowned-city", "ocean"],
  ["setting-orbit-station", "stars"],
  ["setting-midnight-archive", "stars"],
  ["setting-glass-desert", "stars"],
]);

// Each arc is reviewed as a unit. Captions come only from this catalogue.
const arcs = new Map<string, readonly [string, string, string]>([
  [
    "problem-lost-stars",
    [
      "The stars are gone, but one little sparkle is waiting by the path.",
      "The sparkle lights up a trail of tiny stars hiding in the clouds.",
      "The last star finds its place, and the sky shines again.",
    ],
  ],
  [
    "problem-giggling-fog",
    [
      "A little puff of fog giggles every time it bumps into a cloud.",
      "The clouds make room, and the fog giggles in a gentle rhythm.",
      "The fog drifts home humming, and the path is clear again.",
    ],
  ],
  [
    "problem-broken-bridge",
    [
      "The moon bridge has a gap, so everyone waits at the gate.",
      "The bridge keepers fit a new piece of moonlight into the gap.",
      "The keepers open the gate, and the bridge glows from end to end.",
    ],
  ],
  [
    "problem-sleepy-sun",
    [
      "The sun is still asleep, so the morning flowers keep their petals closed.",
      "The birds sing a gentle tune, and a golden ray peeks out.",
      "The sun wakes up, and the flowers open one by one.",
    ],
  ],
  [
    "problem-stolen-moonlight",
    [
      "The moonlight has disappeared, leaving a silver trail across the rooftops.",
      "The trail ends at a lantern where a curious moth caught the moonlight.",
      "The lantern opens, the moth flies free, and the moonlight returns.",
    ],
  ],
  [
    "problem-time-loop",
    [
      "The town clock chimes three, and the same paper kite passes again.",
      "A loose gear clicks with each chime. The clock keeper spots where it belongs.",
      "The gear fits, the clock strikes four, and the kite sails into a new afternoon.",
    ],
  ],
  [
    "problem-silent-orchestra",
    [
      "The orchestra lifts its bows, but the hall stays quiet.",
      "A misplaced tuning bell rings softly, and the players find their notes again.",
      "The orchestra begins together, and a bright chord fills the hall.",
    ],
  ],
  [
    "problem-rogue-comet",
    [
      "An unexpected comet leaves a bright streak on the observatory's star chart.",
      "The observers compare their charts and trace the comet's path past the moon.",
      "The comet sails by at a distance, leaving a ribbon of light in the sky.",
    ],
  ],
  [
    "problem-lost-compass",
    [
      "The compass points toward a forgotten bell instead of north.",
      "The bell's inscription leads to a square that has vanished from the town maps.",
      "The townspeople put the square back on the map, and the compass turns north.",
    ],
  ],
  [
    "problem-countdown",
    [
      "A forgotten clock begins counting down above a door marked with a silver leaf.",
      "An old festival poster matches the mark and explains the clock's timing.",
      "At zero, the door opens and the festival lanterns rise in a slow spiral.",
    ],
  ],
  [
    "problem-rival-crew",
    [
      "Two crews arrive at the same landmark, each holding a claim to the map.",
      "The crews compare their copies and discover that each shows half the route.",
      "They join the maps and agree to mark the trail together.",
    ],
  ],
  [
    "problem-vanishing-constellation",
    [
      "One star disappears from the constellation chart each time the dome turns.",
      "The archivists find a slipped lens, and a familiar point of light returns.",
      "They realign the lens, restoring the constellation across the dome.",
    ],
  ],
]);

const approvedCaptions = new Set([...arcs.values()].flat());
const fallbackScene: Readonly<ChapterSampleScene> = {
  art: "stars",
  caption: "A soft light glows while the story takes a breath.",
  fallback: true,
};

function sampleScenesEnabled(): boolean {
  return process.env.APP_ENV === "development" || process.env.APP_ENV === "test";
}

/** Review fixture shape and check the caption against the authored allowlist before publication. */
export function reviewSampleScene(candidate: unknown): ChapterSampleScene | null {
  if (!sampleScenesEnabled()) return null;
  const parsed = candidateSchema.safeParse(candidate);
  if (
    !parsed.success ||
    parsed.data.review !== "approved" ||
    !approvedCaptions.has(parsed.data.caption)
  ) {
    return { ...fallbackScene };
  }

  return { art: parsed.data.art, caption: parsed.data.caption, fallback: false };
}

/** Select from local fixtures using the locked setup and the one-based submitted scene sequence. */
export function selectSampleScene(input: unknown): ChapterSampleScene | null {
  if (!sampleScenesEnabled()) return null;

  const parsed = selectionSchema.safeParse(input);
  if (!parsed.success) return null;

  const { sequence, ageBand, seed, forceFallback } = parsed.data;
  const options = resolveChapterSetupSeed(ageBand, seed);
  if (!options) return null;

  const art = artBySetting.get(options.setting.id);
  const arc = arcs.get(options.problem.id);
  // Hold the closing beat when the sandbox continues beyond the authored arc.
  return reviewSampleScene({
    art,
    caption: arc?.[Math.min(sequence, 3) - 1],
    review: forceFallback ? "blocked" : "approved",
  });
}
