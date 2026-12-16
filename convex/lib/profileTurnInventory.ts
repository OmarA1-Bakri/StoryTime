import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import {
  inspectProfileTurnRow,
  isHistoricalTurnSession,
  isOwnedHistoricalTurnCampaign,
  verifiedProfileTurnQuarantine,
  type ProfileTurnHoldReason,
  type ProfileTurnReviewClaim,
} from "./profileTurnDependencies";
import { sha256 } from "./turnProcessorRetention";

type ReadCtx = Pick<QueryCtx, "db">;
type Scope =
  | { kind: "campaign"; campaignId: Id<"campaigns"> }
  | { kind: "session"; sessionId: Id<"sessions"> };
type Request = ProfileTurnReviewClaim & { scope: Scope; cursor: string | null };
type InventoryPage =
  | {
      state: "hold";
      reason: "profile_job_unverified" | "inventory_scope_unverified" | "inventory_cursor_invalid";
    }
  | {
      state: "page";
      scanned: number;
      provenanceReview: number;
      holds: Partial<Record<ProfileTurnHoldReason, number>>;
      cursor: string | null;
    };

const pageSize = 4;

async function readScope(ctx: ReadCtx, input: Request, quarantinedAt: number) {
  const { scope } = input;
  if (!scope || Object.keys(scope).length !== 2) return null;

  switch (scope.kind) {
    case "campaign": {
      if (
        typeof scope.campaignId !== "string" ||
        !ctx.db.normalizeId("campaigns", scope.campaignId)
      ) {
        return null;
      }
      const campaign = await ctx.db.get(scope.campaignId);
      if (!isOwnedHistoricalTurnCampaign(campaign, scope.campaignId, input, quarantinedAt))
        return null;
      return { campaign, session: null };
    }
    case "session": {
      if (typeof scope.sessionId !== "string" || !ctx.db.normalizeId("sessions", scope.sessionId))
        return null;
      const session = await ctx.db.get(scope.sessionId);
      if (session?._id !== scope.sessionId || session.profileId !== input.profileId) return null;
      const campaign = await ctx.db.get(session.campaignId);
      if (
        !isOwnedHistoricalTurnCampaign(campaign, session.campaignId, input, quarantinedAt) ||
        !isHistoricalTurnSession(session, campaign, quarantinedAt)
      ) {
        return null;
      }
      return { campaign, session };
    }
    default:
      return null;
  }
}

function isNativeCursor(cursor: unknown): cursor is string {
  return typeof cursor === "string" && cursor.length > 0 && cursor.trim() === cursor;
}

function isInvalidCursorError(error: unknown) {
  const data: unknown = error instanceof ConvexError ? error.data : null;
  return (
    (error instanceof Error && /\bInvalidCursor\b/.test(error.message)) ||
    (typeof data === "object" &&
      data !== null &&
      "paginationError" in data &&
      data.paginationError === "InvalidCursor")
  );
}

/** Inspect one index page per Convex snapshot. Scope counts may overlap. */
export async function inspectProfileTurnInventoryPage(
  ctx: ReadCtx,
  input: Request,
): Promise<InventoryPage> {
  const invalidCursor = { state: "hold", reason: "inventory_cursor_invalid" } as const;
  if (typeof input.jobId !== "string" || !ctx.db.normalizeId("profileDeletionJobs", input.jobId))
    return { state: "hold", reason: "profile_job_unverified" };
  const quarantinedAt = await verifiedProfileTurnQuarantine(ctx, input);
  if (quarantinedAt === null) return { state: "hold", reason: "profile_job_unverified" };
  const scope = await readScope(ctx, input, quarantinedAt);
  if (!scope) return { state: "hold", reason: "inventory_scope_unverified" };

  const { campaign, session } = scope;
  const sessionId = session?._id;
  const campaignId = campaign._id;
  // The binding detects stale or mismatched progress. Authority is checked again on every call.
  const binding = await sha256(
    JSON.stringify([
      "storytime:profile-turn-inventory:v1",
      process.env.APP_ENV,
      input.jobId,
      input.version,
      input.legacyCleanupVersion,
      input.familyId,
      input.profileId,
      input.ownerUserId,
      quarantinedAt,
      campaignId,
      campaign.updatedAt,
      sessionId ?? null,
      session?.updatedAt ?? null,
    ]),
  );
  const prefix = binding + ":";
  let cursor = null;
  if (input.cursor !== null) {
    if (typeof input.cursor !== "string" || !input.cursor.startsWith(prefix)) return invalidCursor;
    cursor = input.cursor.slice(prefix.length);
    if (!isNativeCursor(cursor)) return invalidCursor;
  }

  const turns = ctx.db.query("turns");
  const query = sessionId
    ? turns.withIndex("by_session", (q) => q.eq("sessionId", sessionId))
    : turns.withIndex("by_campaign", (q) => q.eq("campaignId", campaignId));
  const result = await query
    .paginate({ cursor, numItems: pageSize, maximumRowsRead: pageSize })
    .catch((error: unknown) => {
      if (isInvalidCursorError(error)) return null;
      throw error;
    });
  if (
    !result ||
    result.pageStatus === "SplitRequired" ||
    typeof result.isDone !== "boolean" ||
    result.page.length > pageSize ||
    new Set(result.page.map((turn) => turn._id)).size !== result.page.length ||
    result.page.some((turn) =>
      sessionId ? turn.sessionId !== sessionId : turn.campaignId !== campaignId,
    ) ||
    (!result.isDone &&
      (result.page.length === 0 ||
        !isNativeCursor(result.continueCursor) ||
        result.continueCursor === cursor))
  ) {
    return invalidCursor;
  }

  let provenanceReview = 0;
  const holds: Partial<Record<ProfileTurnHoldReason, number>> = {};
  for (const turn of result.page) {
    const inspection = await inspectProfileTurnRow(ctx, input, turn, quarantinedAt);
    if (inspection.state === "provenance_review") {
      provenanceReview += 1;
    } else {
      holds[inspection.reason] = (holds[inspection.reason] ?? 0) + 1;
    }
  }
  return {
    state: "page",
    scanned: result.page.length,
    provenanceReview,
    holds,
    cursor: result.isDone ? null : prefix + result.continueCursor,
  };
}
