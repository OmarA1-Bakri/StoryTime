import { internalMutation } from "./_generated/server";
import { deleteExpiredRecentAuthReceipts } from "./lib/recentAuth";
import { now } from "./lib/time";

export const purgeExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const environment = process.env.APP_ENV;
    if (environment !== "development" && environment !== "test") return;
    await deleteExpiredRecentAuthReceipts(ctx, now());
  },
});
