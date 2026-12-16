import { v } from "convex/values";
import { query } from "./_generated/server";
import { readDelegatedProfiles } from "./lib/invitationManagers";

export const delegatedProfiles = query({
  args: {},
  returns: v.object({
    profiles: v.array(
      v.object({
        familyId: v.id("families"),
        profileId: v.id("profiles"),
        displayName: v.string(),
      }),
    ),
    truncated: v.boolean(),
  }),
  handler: readDelegatedProfiles,
});
