import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { auditPrivacyExport, queryExportJobs, type PrivacyExportJob } from "./privacyExportJobs";

type Scope = Pick<Doc<"accountDeletionJobs">, "userId" | "environment">;
type ExportRequest = Doc<"privacyExportRequests">;
type CleanupResult =
  { state: "pending"; cursor: string } | { state: "verified" } | { state: "blocked" };

export const accountExportBatchSize = 16;
const archiveBatchSize = 8;

function canAdvance(version: number) {
  return Number.isSafeInteger(version) && version >= 1 && Number.isSafeInteger(version + 1);
}

function archivesFor(ctx: MutationCtx, request: ExportRequest) {
  return ctx.db
    .query("privacyExportArchives")
    .withIndex("by_request", (q) => q.eq("exportRequestId", request._id));
}

async function inspectRequest(ctx: MutationCtx, request: ExportRequest) {
  const [keyMatches, payloadMatches] = await Promise.all([
    queryExportJobs(ctx, request._id).take(2),
    ctx.db
      .query("jobs")
      .withIndex("by_kind_export_request", (q) =>
        q.eq("kind", "PRIVACY_EXPORT").eq("payload.requestId", request._id),
      )
      .take(2),
  ]);
  const job = keyMatches[0];
  if (
    keyMatches.length > 1 ||
    payloadMatches.length !== keyMatches.length ||
    (job &&
      (job.kind !== "PRIVACY_EXPORT" ||
        job.environment !== request.environment ||
        job._id !== payloadMatches[0]?._id))
  ) {
    return null;
  }

  const expire = request.status !== "expired" && request.status !== "failed";
  const cancel: PrivacyExportJob | undefined =
    job?.kind === "PRIVACY_EXPORT" &&
    (job.status === "QUEUED" || job.status === "CLAIMED" || job.status === "RETRY_WAIT")
      ? job
      : undefined;
  if ((expire && !canAdvance(request.version)) || (cancel && !canAdvance(cancel.version)))
    return null;
  return { request, expire, cancel };
}

export async function removeAccountExportPage(
  ctx: MutationCtx,
  job: Scope,
  timestamp: number,
  cursor: string | null,
): Promise<CleanupResult> {
  // Keep the index keys and requests intact. Quarantine fences new requests and archive publication.
  const page = await ctx.db
    .query("privacyExportRequests")
    .withIndex("by_requester_environment_created", (q) =>
      q.eq("requestedByUserId", job.userId).eq("environment", job.environment),
    )
    .paginate({ cursor: cursor || null, numItems: accountExportBatchSize });

  // Validate the entire page before writing so an ambiguous binding cannot partially clean the page.
  const work = await Promise.all(page.page.map((request) => inspectRequest(ctx, request)));
  if (!work.every((item) => item !== null)) return { state: "blocked" };
  let archivesRemain = false;
  for (const item of work) {
    const { request, expire, cancel } = item;
    if (expire) {
      await ctx.db.patch(request._id, {
        status: "expired",
        version: request.version + 1,
        updatedAt: timestamp,
      });
      await auditPrivacyExport(ctx, request, "expired", timestamp);
    }
    if (cancel) {
      await ctx.db.patch(cancel._id, {
        status: "CANCELLED",
        lease: undefined,
        version: cancel.version + 1,
        completedAt: timestamp,
        updatedAt: timestamp,
      });
    }
    const archives = await archivesFor(ctx, request).take(archiveBatchSize);
    for (const archive of archives) await ctx.db.delete(archive._id);
    if (await archivesFor(ctx, request).first()) archivesRemain = true;
  }

  // Drain surplus snapshots before advancing the stable request cursor.
  if (archivesRemain) return { state: "pending", cursor: cursor ?? "" };
  if (!page.isDone) return { state: "pending", cursor: page.continueCursor };
  return { state: "verified" };
}
