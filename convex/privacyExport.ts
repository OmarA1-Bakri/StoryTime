import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import {
  queuePrivacyExport,
  readLatestPrivacyExport,
  readPrivacyExportStatus,
} from "./lib/privacyExport";
import { privacyExportReceipt } from "./lib/privacyExportTables";

const target = { familyId: v.id("families"), requestId: v.string() };
const receiptOrNull = v.union(privacyExportReceipt, v.null());

export const request = mutation({
  args: { ...target, recentAuthProof: v.string() },
  returns: privacyExportReceipt,
  handler: (ctx, args) => queuePrivacyExport(ctx, args, Date.now()),
});

export const status = query({
  args: target,
  returns: receiptOrNull,
  handler: (ctx, args) => readPrivacyExportStatus(ctx, args, Date.now()),
});

export const latest = query({
  args: { familyId: v.id("families") },
  returns: receiptOrNull,
  handler: (ctx, { familyId }) => readLatestPrivacyExport(ctx, familyId, Date.now()),
});
