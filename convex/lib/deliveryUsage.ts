import { ConvexError } from "convex/values";
import type { DeliveryUsage } from "../../packages/validators/src/deliveryUsage";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { hasChapterDeletion } from "./chapterCredits";

const emptyUsage: DeliveryUsage = {
  tickets: 0,
  providerAccepted: 0,
  providerRejected: 0,
  unregistered: 0,
  unavailable: 0,
  foregroundAcks: 0,
  videoBytes: 0,
  captionsBytes: 0,
  thumbnailBytes: 0,
};

/** Call in the mutation that records the underlying, deduplicated delivery event. */
export async function incrementDeliveryUsage(
  ctx: MutationCtx,
  call: Doc<"callSessions">,
  key: keyof DeliveryUsage,
  amount: number,
): Promise<boolean> {
  if (!Object.hasOwn(emptyUsage, key) || !Number.isSafeInteger(amount) || amount < 0) {
    throw new ConvexError({ code: "delivery_usage_invalid" });
  }
  if (amount === 0 || call.environment !== process.env.APP_ENV) return false;

  const calls = await ctx.db
    .query("callSessions")
    .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
    .take(2);
  const storedCall = calls[0];
  if (
    calls.length !== 1 ||
    storedCall._id !== call._id ||
    storedCall.environment !== call.environment ||
    storedCall.familyId !== call.familyId ||
    storedCall.profileId !== call.profileId
  ) {
    return false;
  }

  const chapter = await ctx.db.get(storedCall.chapterId);
  if (
    !chapter ||
    chapter.familyId !== storedCall.familyId ||
    chapter.profileId !== storedCall.profileId ||
    chapter.status === "DELETING" ||
    chapter.status === "DELETED"
  ) {
    return false;
  }

  const [family, profile] = await Promise.all([
    ctx.db.get(chapter.familyId),
    ctx.db.get(chapter.profileId),
  ]);
  if (
    family?.status !== "active" ||
    profile?.status !== "active" ||
    profile.familyId !== family._id ||
    (await hasChapterDeletion(ctx, storedCall, family.ownerUserId))
  ) {
    return false;
  }

  const usage = chapter.deliveryUsage ?? emptyUsage;
  const next = usage[key] + amount;
  if (!Number.isSafeInteger(next)) {
    throw new ConvexError({ code: "delivery_usage_overflow" });
  }
  await ctx.db.patch(chapter._id, { deliveryUsage: { ...usage, [key]: next } });
  return true;
}
