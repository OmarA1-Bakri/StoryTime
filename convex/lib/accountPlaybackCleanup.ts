import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

export const accountPlaybackBatchSize = 16;

type Scope = Pick<Doc<"accountDeletionJobs">, "userId" | "environment">;
type PlaybackRemoval =
  { state: "pending"; cursor: string } | { state: "verified" } | { state: "blocked" };

export async function removeAccountPlaybackPage(
  ctx: MutationCtx,
  job: Scope,
  _timestamp: number,
  cursor: string | null,
): Promise<PlaybackRemoval> {
  if (cursor !== null && cursor !== "") return { state: "blocked" };

  // Restart at the scoped head so concurrent expiry and earlier deletes cannot skip rows.
  const rows = await ctx.db
    .query("chapterPlaybackGrants")
    .withIndex("by_adult_environment", (q) =>
      q.eq("adultUserId", job.userId).eq("environment", job.environment),
    )
    .take(accountPlaybackBatchSize + 1);
  const page = rows.slice(0, accountPlaybackBatchSize);

  for (const grant of page) {
    if (
      grant.schemaVersion !== 1 ||
      grant.adultUserId !== job.userId ||
      grant.environment !== job.environment
    ) {
      return { state: "blocked" };
    }
    const [device, member] = await Promise.all([
      ctx.db.get(grant.deviceId),
      ctx.db.get(grant.memberId),
    ]);
    // Historical references may be absent. Existing references must agree on ownership.
    if (
      (device &&
        (device.adultUserId !== job.userId ||
          device.environment !== job.environment ||
          device.platform !== grant.audience)) ||
      (member && member.adultUserId !== job.userId)
    ) {
      return { state: "blocked" };
    }
  }

  for (const grant of page) await ctx.db.delete(grant._id);

  // The indexed read proves absence in this transaction when there is no lookahead row.
  return rows.length > page.length ? { state: "pending", cursor: "" } : { state: "verified" };
}
