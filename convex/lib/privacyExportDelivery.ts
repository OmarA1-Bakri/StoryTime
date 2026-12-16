import { ConvexError } from "convex/values";
import { privacyExportCommandSchema } from "../../packages/validators/src/privacyExport";
import { privacyExportSnapshotSchema } from "../../packages/validators/src/privacyExportDelivery";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { optionalAdultSession } from "./chapterVault";
import { DomainError } from "./errors";
import {
  exportOwnerMembership,
  findPrivacyExportArchive,
  privacyExportEnvironment,
} from "./privacyExportJobs";
import { requireRecentAuthentication } from "./recentAuth";

type DownloadCommand = {
  familyId: Id<"families">;
  requestId: string;
  recentAuthProof: string;
};
type ErrorCode =
  | "privacy_export_denied"
  | "privacy_export_request_invalid"
  | "privacy_export_unavailable"
  | "privacy_export_rate_limited"
  | "recent_authentication_required";

const targetType = "privacyExportArchive";
const downloadsPerArchive = 3;

function fail(code: ErrorCode): never {
  throw new ConvexError({ code });
}

export async function downloadPrivacyExport(ctx: MutationCtx, args: DownloadCommand, now: number) {
  const { familyId, requestId, recentAuthProof } = args;
  const payload = { familyId, requestId };
  if (!privacyExportCommandSchema.safeParse(payload).success) {
    fail("privacy_export_request_invalid");
  }
  const environment = privacyExportEnvironment();
  if (!environment) fail("privacy_export_unavailable");

  try {
    const session = await optionalAdultSession(ctx);
    if (!session || session.environment !== environment) fail("privacy_export_denied");
    const requesterId = session.adult._id;
    const membership = await exportOwnerMembership(ctx, familyId, requesterId);
    if (!membership) fail("privacy_export_denied");

    const requests = await ctx.db
      .query("privacyExportRequests")
      .withIndex("by_requester_request", (q) =>
        q.eq("requestedByUserId", requesterId).eq("requestKey", requestId.toLowerCase()),
      )
      .take(2);
    const request = requests[0];
    if (
      requests.length !== 1 ||
      request.familyId !== familyId ||
      request.environment !== environment ||
      request.ownerMembershipId !== membership._id
    ) {
      fail("privacy_export_denied");
    }

    // This action requires a proof even when the identity has a legacy recent-auth claim.
    if (typeof recentAuthProof !== "string" || recentAuthProof.length === 0) {
      fail("recent_authentication_required");
    }
    await requireRecentAuthentication(ctx, now, {
      action: "privacyExportDelivery:download",
      payload,
      proof: recentAuthProof,
    });

    if (request.status !== "ready" || request.expiresAt === undefined || now >= request.expiresAt) {
      fail("privacy_export_unavailable");
    }
    const archive = await findPrivacyExportArchive(ctx, request._id);
    if (!archive || archive.expiresAt !== request.expiresAt) fail("privacy_export_unavailable");
    const snapshot = privacyExportSnapshotSchema.safeParse(archive.snapshot);
    if (!snapshot.success) fail("privacy_export_unavailable");

    // A bounded index read and the access audit enforce the cap in the same transaction.
    const accesses = await ctx.db
      .query("auditLogs")
      .withIndex("by_target", (q) => q.eq("targetType", targetType).eq("targetId", archive._id))
      .take(downloadsPerArchive);
    if (accesses.length >= downloadsPerArchive) fail("privacy_export_rate_limited");
    await ctx.db.insert("auditLogs", {
      actorUserId: requesterId,
      action: "privacy.export.access_authorized",
      targetType,
      targetId: archive._id,
      createdAt: now,
    });
    return snapshot.data;
  } catch (error) {
    if (error instanceof ConvexError) throw error;
    if (error instanceof DomainError && error.code === "recent_authentication_required") {
      fail("recent_authentication_required");
    }
    fail("privacy_export_unavailable");
  }
}
