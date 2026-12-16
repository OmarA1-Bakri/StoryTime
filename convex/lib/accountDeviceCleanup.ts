import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

export const accountDeviceBatchSize = 16;

const enqueueDeviceLoss = makeFunctionReference<"mutation", { deviceId: Id<"trustedDevices"> }>(
  "chapterShutdown:enqueueDeviceLoss",
);

type Scope = Pick<Doc<"accountDeletionJobs">, "userId" | "environment" | "deviceCleanupProgress">;

export async function revokeAccountDevicePage(ctx: MutationCtx, job: Scope, timestamp: number) {
  // This index order is stable across revocation and push-reference updates. Account quarantine
  // blocks device registration and adding push registration data while the scan is in progress.
  const result = await ctx.db
    .query("trustedDevices")
    .withIndex("by_adult_environment", (q) =>
      q.eq("adultUserId", job.userId).eq("environment", job.environment),
    )
    .paginate({
      cursor: job.deviceCleanupProgress?.cursor ?? null,
      numItems: accountDeviceBatchSize,
    });

  let teardownsScheduled = job.deviceCleanupProgress?.teardownsScheduled ?? 0;
  for (const device of result.page) {
    const active = device.status === "active";
    if (
      !active &&
      device.pushTokenRef === undefined &&
      device.callPushDestination === undefined &&
      device.lastCallPushRegistrationVersion === undefined
    ) {
      continue;
    }

    const changedAt = active ? Math.max(timestamp, device.lastSeenAt) : timestamp;
    await ctx.db.patch(device._id, {
      ...(active ? { status: "revoked", revokedAt: changedAt } : {}),
      pushTokenRef: undefined,
      callPushDestination: undefined,
      lastCallPushRegistrationVersion: undefined,
      version: device.version + 1,
    });
    await ctx.db.insert("auditLogs", {
      actorUserId: job.userId,
      action: active ? "device.revoked" : "device.push_reference_changed",
      targetType: "trusted_device",
      targetId: device._id,
      createdAt: changedAt,
    });
    if (active) {
      // Match ordinary revocation: schedule exact device-loss discovery in this transaction.
      // The account job records scheduling only. Room teardown has its own durable workflow.
      await ctx.scheduler.runAt(timestamp, enqueueDeviceLoss, { deviceId: device._id });
      teardownsScheduled++;
    }
  }

  if (!result.isDone) {
    return { state: "pending", cursor: result.continueCursor, teardownsScheduled } as const;
  }

  const active = await ctx.db
    .query("trustedDevices")
    .withIndex("by_adult_environment_status", (q) =>
      q.eq("adultUserId", job.userId).eq("environment", job.environment).eq("status", "active"),
    )
    .first();
  if (active) return { state: "pending", cursor: null, teardownsScheduled } as const;

  return { state: "verified", teardownsScheduled } as const;
}
