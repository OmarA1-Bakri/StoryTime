import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation } from "./_generated/server";
import {
  blockCallForChapterAuthorityLoss,
  claimShutdown,
  enqueueResolvedChapterShutdown,
  heartbeatShutdown,
  recoverChapterShutdowns,
  requestChapterShutdown,
  resolveChapterRoomShutdownBinding,
  retryShutdown,
  settleShutdown,
  type ChapterRoomShutdownBinding,
  type ChapterShutdownActor,
  type ChapterShutdownArgs,
  type ChapterShutdownLease,
  type ShutdownOutcome,
} from "./lib/chapterShutdown";
import { stopRecordingForDeviceLoss } from "./lib/chapterRecording";

const intentArgs = { intentId: v.id("chapterShutdownIntents") };
const leaseArgs = { ...intentArgs, attempt: v.number() };
const failureReason = v.union(
  v.literal("invalid"),
  v.literal("conflict"),
  v.literal("unavailable"),
);

const claimRef = makeFunctionReference<
  "mutation",
  ChapterShutdownArgs,
  ChapterShutdownLease | null
>("chapterShutdown:claim");
const heartbeatRef = makeFunctionReference<
  "mutation",
  ChapterShutdownLease,
  { binding: ChapterRoomShutdownBinding } | null
>("chapterShutdown:heartbeat");
const settleRef = makeFunctionReference<"mutation", ChapterShutdownLease & ShutdownOutcome, null>(
  "chapterShutdown:settle",
);

export const claim = internalMutation({ args: intentArgs, handler: claimShutdown });
export const heartbeat = internalMutation({ args: leaseArgs, handler: heartbeatShutdown });
export const settle = internalMutation({
  args: v.union(
    v.object({ ...leaseArgs, roomAbsent: v.literal(true) }),
    v.object({ ...leaseArgs, roomAbsent: v.literal(false), reason: failureReason }),
  ),
  handler: settleShutdown,
});
export const retry = internalMutation({
  args: { ...intentArgs, expectedAttempt: v.number() },
  handler: retryShutdown,
});
export const recoverDue = internalMutation({ args: {}, handler: recoverChapterShutdowns });

/**
 * Device loss is scheduled inside the revocation transaction. The scheduled mutation discovers
 * only open calls bound to the revoked device, blocks chapter access, and enqueues the durable exact
 * room teardown. Scheduling the work transactionally makes the revocation and its teardown intent
 * durable together; the recovery cron repairs a missed invocation.
 */
export const enqueueDeviceLoss = internalMutation({
  args: { deviceId: v.id("trustedDevices") },
  handler: async (ctx, { deviceId }: { deviceId: Id<"trustedDevices"> }) => {
    const device: Doc<"trustedDevices"> | null = await ctx.db.get(deviceId);
    if (!device || device.status !== "revoked") return;
    const now = Date.now();
    const [asCaller, asRecipient] = await Promise.all([
      ctx.db
        .query("callSessions")
        .withIndex("by_caller_device_open", (q) =>
          q.eq("callerDeviceId", deviceId).eq("open", true),
        )
        .take(2),
      ctx.db
        .query("callSessions")
        .withIndex("by_recipient_device_open", (q) =>
          q.eq("recipientDeviceId", deviceId).eq("open", true),
        )
        .take(2),
    ]);
    const calls = new Map([...asCaller, ...asRecipient].map((call) => [call._id, call]));
    for (const call of calls.values()) {
      if (
        call.environment !== device.environment ||
        (call.callerAdultId !== device.adultUserId &&
          call.recipientAdultId !== device.adultUserId) ||
        (call.callerDeviceId !== device._id && call.recipientDeviceId !== device._id)
      ) {
        continue;
      }
      const actor: ChapterShutdownActor = {
        adultId: device.adultUserId,
        deviceId: device._id,
        revokedDeviceId: device._id,
      };

      // A revocation during a fully active recording is authoritative immediately. Stop the live
      // recording inside this durable mutation instead of waiting for a provider webhook or the
      // connection grace deadline. The canonical stop path queues the same exact room teardown.
      if (call.open && (call.status === "ACTIVE" || call.status === "RECONNECTING")) {
        const chapter = await ctx.db.get(call.chapterId);
        const recordings = await ctx.db
          .query("chapterRecordings")
          .withIndex("by_call", (q) => q.eq("callId", call._id))
          .take(2);
        if (
          chapter &&
          recordings.length === 1 &&
          (await stopRecordingForDeviceLoss(ctx, call, chapter, recordings[0], now, actor))
        ) {
          continue;
        }

        // No usable recording to compensate (missing/ambiguous/terminal): fail closed on the call
        // and still enqueue the exact completed room teardown when one can be derived.
        const version = call.version + 1;
        const authorityRevision = call.authorityRevision + 1;
        await ctx.db.patch(call._id, {
          status: "ENDING",
          open: true,
          version,
          authorityRevision,
          reconnect: undefined,
          updatedAt: now,
        });
        const resolved = await resolveChapterRoomShutdownBinding(ctx, {
          ...call,
          status: "ENDING",
          version,
          authorityRevision,
        });
        if (resolved) {
          await enqueueResolvedChapterShutdown(
            ctx,
            resolved,
            "device",
            actor,
            version,
            authorityRevision,
            now,
          );
        }
        continue;
      }

      const resolved = await resolveChapterRoomShutdownBinding(ctx, call);
      if (!resolved) continue;
      if (call.open && call.status === "HANDOFF_CONFIRMED") {
        const loss = await blockCallForChapterAuthorityLoss(ctx, call, actor, now);
        await enqueueResolvedChapterShutdown(
          ctx,
          resolved,
          "device",
          actor,
          loss.version,
          loss.authorityRevision,
          now,
        );
      } else {
        await enqueueResolvedChapterShutdown(
          ctx,
          resolved,
          "device",
          actor,
          call.version,
          call.authorityRevision,
          now,
        );
      }
    }
  },
});

/**
 * Leased chapter-room teardown action. It reads nothing from the provider response beyond exact
 * absence confirmation and never signs a token, changes grants, starts egress, or records a
 * recording stop.
 */
export const process = internalAction({
  args: intentArgs,
  handler: async (ctx, args) => {
    const lease = await ctx.runMutation(claimRef, args);
    if (!lease) return;
    const held = await ctx.runMutation(heartbeatRef, lease);
    if (!held) return;
    const result = await requestChapterShutdown(held.binding);
    await ctx.runMutation(
      settleRef,
      result.ok
        ? { ...lease, roomAbsent: true }
        : { ...lease, roomAbsent: false, reason: result.reason },
    );
  },
});
