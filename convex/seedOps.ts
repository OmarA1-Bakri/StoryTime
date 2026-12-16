import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { DomainError } from "./lib/errors";

const seed = v.object({
  character: v.string(),
  setting: v.string(),
  problem: v.string(),
  tone: v.string(),
  visualFormat: v.string(),
});

// A stale legacy command must never recreate seed data cleared by campaign cleanup.
export const lockSeed = internalMutation({
  args: { campaignId: v.id("campaigns"), storySeed: seed },
  handler: async () => {
    throw new DomainError("legacy_seed_disabled", "Legacy campaign seed locking is disabled");
  },
});
