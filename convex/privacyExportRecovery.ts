import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { recoverUnscheduledPrivacyExports } from "./lib/privacyExportRecovery";

export const recoverDue = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await recoverUnscheduledPrivacyExports(ctx, Date.now());
    return null;
  },
});
