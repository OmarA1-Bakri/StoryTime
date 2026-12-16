import { v } from "convex/values";
import { query } from "./_generated/server";
import { readProfileDeletionOptions } from "./lib/profileDeletionOptions";

export const list = query({
  args: {},
  returns: v.union(
    v.null(),
    v.object({
      profiles: v.array(
        v.object({
          profileId: v.id("profiles"),
          familyId: v.id("families"),
          displayName: v.string(),
          role: v.union(v.literal("owner"), v.literal("guardian")),
        }),
      ),
      receipts: v.array(
        v.object({
          profileId: v.id("profiles"),
          familyId: v.id("families"),
          status: v.union(v.literal("quarantined"), v.literal("partial")),
          updatedAt: v.number(),
        }),
      ),
    }),
  ),
  handler: readProfileDeletionOptions,
});
