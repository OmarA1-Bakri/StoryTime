import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { DomainError } from "./lib/errors";

// Legacy sessions bypass chapter credit reservation. Reject even stale internal calls.
export const startAdventure = internalMutation({
  args: { profileId: v.id("profiles"), campaignTitle: v.string() },
  handler: async () => {
    throw new DomainError("legacy_adventure_disabled", "Legacy adventure creation is disabled");
  },
});
