import { makeFunctionReference } from "convex/server";
import type {
  DeliveryUsage,
  ReplayUsageCommand,
} from "../../packages/validators/src/deliveryUsage";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { actingAdultDevice } from "./calls";
import { hasChapterDeletion } from "./chapterCredits";
import { readVaultPlaybackObject } from "./chapterVault";
import { incrementDeliveryUsage } from "./deliveryUsage";
import { DomainError } from "./errors";
import { publicationObjects } from "./vaultInventory";

type Transfer = Doc<"replayUsageTransfers">;
type Open = Extract<ReplayUsageCommand, { kind: "open" }>;
type Checkpoint = Extract<ReplayUsageCommand, { kind: "checkpoint" }>;

const expireTransfer = makeFunctionReference<
  "mutation",
  { transferId: Id<"replayUsageTransfers"> }
>("replayUsage:expire");
const settlementGraceMs = 60_000;
const usageKeys = {
  video: "videoBytes",
  captions: "captionsBytes",
  thumbnail: "thumbnailBytes",
} as const satisfies Record<Transfer["resource"], keyof DeliveryUsage>;

async function openTransfer(
  ctx: MutationCtx,
  args: Open,
  transfer: Transfer | undefined,
  now: number,
) {
  const object = await readVaultPlaybackObject(ctx, args, now);
  if (!object) return false;

  // The Vault check already established the current adult, device and publication for this grant.
  const grantId = ctx.db.normalizeId("chapterPlaybackGrants", args.grantId);
  const grant = grantId && (await ctx.db.get(grantId));
  if (!grant) return false;
  const publication = await ctx.db.get(grant.publicationId);
  if (!publication) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(grant._id));
  const grantDigest = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

  if (transfer) {
    return (
      transfer.grantDigest === grantDigest &&
      transfer.deviceId === grant.deviceId &&
      transfer.publicationId === publication._id &&
      transfer.maxBytes === object.byteLength
    );
  }

  // Keep deduplication at least as long as the issuing grant can authorize another open.
  const expiresAt = grant.expiresAt + settlementGraceMs;
  const transferId = await ctx.db.insert("replayUsageTransfers", {
    responseId: args.responseId,
    grantDigest,
    chapterId: grant.chapterId,
    familyId: publication.familyId,
    environment: grant.environment,
    deviceId: grant.deviceId,
    publicationId: publication._id,
    resource: args.resource,
    maxBytes: object.byteLength,
    bytes: 0,
    final: false,
    expiresAt,
  });
  await ctx.scheduler.runAt(expiresAt, expireTransfer, { transferId });
  return true;
}

async function settlementCall(ctx: MutationCtx, transfer: Transfer) {
  // Settlement can finish after consent or membership is withdrawn. It only acknowledges
  // enqueues already observed by the gateway and cannot read media or renew a grant.
  const actor = await actingAdultDevice(ctx, transfer.environment).catch((error: unknown) => {
    if (error instanceof DomainError) return null;
    throw error;
  });
  if (actor?.device._id !== transfer.deviceId) return null;

  const [chapter, family, publications, accountRemoval] = await Promise.all([
    ctx.db.get(transfer.chapterId),
    ctx.db.get(transfer.familyId),
    ctx.db
      .query("chapterReplayPublications")
      .withIndex("by_chapter", (q) => q.eq("chapterId", transfer.chapterId))
      .take(2),
    ctx.db
      .query("dataRemovalRequests")
      .withIndex("by_requester_scope", (q) =>
        q.eq("requestedByUserId", actor.adult._id).eq("scope", "account"),
      )
      .first(),
  ]);
  const [publication] = publications;
  if (
    chapter?.status !== "READY" ||
    chapter.familyId !== transfer.familyId ||
    family?.status !== "active" ||
    accountRemoval ||
    publications.length !== 1 ||
    publication._id !== transfer.publicationId ||
    publication.familyId !== transfer.familyId ||
    publication.environment !== transfer.environment ||
    publication.profileId !== chapter.profileId ||
    publication.chapterVersion !== chapter.version ||
    publicationObjects(publication)?.[transfer.resource]?.byteLength !== transfer.maxBytes
  ) {
    return null;
  }

  const [call, profile] = await Promise.all([
    ctx.db.get(publication.callId),
    ctx.db.get(chapter.profileId),
  ]);
  if (
    !call ||
    call.chapterId !== chapter._id ||
    call.familyId !== transfer.familyId ||
    call.environment !== transfer.environment ||
    call.profileId !== chapter.profileId ||
    call.open ||
    call.status !== "ENDED" ||
    profile?.status !== "active" ||
    profile.familyId !== transfer.familyId ||
    (await hasChapterDeletion(ctx, call, family.ownerUserId))
  ) {
    return null;
  }
  return call;
}

async function checkpointTransfer(ctx: MutationCtx, args: Checkpoint, transfer: Transfer) {
  if (args.bytes > transfer.maxBytes || (transfer.final && args.bytes > transfer.bytes)) {
    return false;
  }
  const call = await settlementCall(ctx, transfer);
  if (!call) return false;

  // A lower cumulative total is stale, even when it claims to be terminal.
  if (args.bytes < transfer.bytes || transfer.final) return true;
  const delta = args.bytes - transfer.bytes;
  if (delta > 0) {
    const counted = await incrementDeliveryUsage(ctx, call, usageKeys[transfer.resource], delta);
    if (!counted) return false;
  }
  if (delta > 0 || args.final) {
    await ctx.db.patch(transfer._id, { bytes: args.bytes, final: args.final });
  }
  return true;
}

export async function applyReplayUsage(ctx: MutationCtx, args: ReplayUsageCommand, now: number) {
  const responseId = args.responseId.toLowerCase();
  const rows = await ctx.db
    .query("replayUsageTransfers")
    .withIndex("by_response", (q) => q.eq("responseId", responseId))
    .take(2);
  const [transfer] = rows;
  if (
    rows.length > 1 ||
    (transfer &&
      (transfer.expiresAt <= now ||
        transfer.chapterId !== args.chapterId ||
        transfer.resource !== args.resource ||
        transfer.environment !== process.env.APP_ENV))
  ) {
    return false;
  }

  if (args.kind === "open") return openTransfer(ctx, { ...args, responseId }, transfer, now);
  return transfer ? checkpointTransfer(ctx, args, transfer) : false;
}
