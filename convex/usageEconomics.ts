import { v } from "convex/values";
import { query } from "./_generated/server";
import { readUsageEconomicsPage } from "./lib/usageEconomics";

export const page = query({
  args: { familyId: v.id("families"), cursor: v.union(v.string(), v.null()) },
  handler: (ctx, { familyId, cursor }) => readUsageEconomicsPage(ctx, familyId, cursor, Date.now()),
});
