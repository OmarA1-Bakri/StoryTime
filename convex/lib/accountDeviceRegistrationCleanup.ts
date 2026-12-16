import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type Scope = Pick<Doc<"accountDeletionJobs">, "userId" | "environment">;
type Removal = { state: "pending"; cursor: string } | { state: "verified" } | { state: "blocked" };

export async function removeAccountDeviceRegistrationPage(
  ctx: MutationCtx,
  job: Scope,
  timestamp: number,
  cursor: string | null,
): Promise<Removal> {
  // Quarantine fences device registration, and clearing metadata leaves this index order intact.
  const result = await ctx.db
    .query("trustedDevices")
    .withIndex("by_adult_environment", (q) =>
      q.eq("adultUserId", job.userId).eq("environment", job.environment),
    )
    .paginate({ cursor, numItems: 16 });

  const targets: Doc<"trustedDevices">[] = [];
  for (const device of result.page) {
    if (
      device.adultUserId !== job.userId ||
      device.environment !== job.environment ||
      device.schemaVersion !== 1 ||
      device.status !== "revoked" ||
      !Number.isSafeInteger(device.version) ||
      device.version < 1
    ) {
      return { state: "blocked" };
    }
    if (
      device.pushTokenRef === undefined &&
      device.callPushDestination === undefined &&
      device.lastCallPushRegistrationVersion === undefined
    ) {
      continue;
    }
    if (!Number.isSafeInteger(device.version + 1)) return { state: "blocked" };
    targets.push(device);
  }

  for (const device of targets) {
    await ctx.db.patch(device._id, {
      pushTokenRef: undefined,
      callPushDestination: undefined,
      lastCallPushRegistrationVersion: undefined,
      version: device.version + 1,
    });
    await ctx.db.insert("auditLogs", {
      actorUserId: job.userId,
      action: "device.push_reference_changed",
      targetType: "trusted_device",
      targetId: device._id,
      createdAt: timestamp,
    });
  }

  return result.isDone
    ? { state: "verified" }
    : { state: "pending", cursor: result.continueCursor };
}
