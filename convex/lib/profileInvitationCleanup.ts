import { isInvitationExpired } from "@storytime/validators";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { parseInvitationRecord, writeInvitationAudit } from "./invitations";

type Invitation = Doc<"invitations">;
const batchSize = 16;

function readPendingHead(ctx: MutationCtx, profileId: Invitation["profileId"], limit: number) {
  return ctx.db
    .query("invitations")
    .withIndex("by_profile_status", (q) => q.eq("profileId", profileId).eq("status", "pending"))
    .take(limit);
}

export async function removeProfileInvitationPage(
  ctx: MutationCtx,
  job: Doc<"profileDeletionJobs">,
  timestamp: number,
): Promise<{ state: "pending" | "verified" | "blocked" }> {
  const { profileId, familyId, environment } = job;
  if (
    (environment !== "development" && environment !== "test") ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0
  ) {
    return { state: "blocked" };
  }

  // The caller revalidates the quarantine, lease and chapter pass in this mutation.
  // Read by profile so rows with uncertain family or environment bindings block verification.
  const rows = await readPendingHead(ctx, profileId, batchSize);
  const targets: Invitation[] = [];
  for (const row of rows) {
    const invitation = parseInvitationRecord(row);
    if (
      !invitation ||
      invitation.profileId !== profileId ||
      invitation.familyId !== familyId ||
      invitation.environment !== environment ||
      invitation.status !== "pending"
    ) {
      return { state: "blocked" };
    }
    const current = parseInvitationRecord(await ctx.db.get(invitation._id));
    if (
      !current ||
      current._id !== invitation._id ||
      current.profileId !== profileId ||
      current.familyId !== familyId ||
      current.environment !== environment ||
      current.status !== "pending" ||
      current.version !== invitation.version ||
      !Number.isSafeInteger(current.version + 1) ||
      current.invitedUserId !== invitation.invitedUserId ||
      current.invitedByUserId !== invitation.invitedByUserId ||
      current.expiresAt !== invitation.expiresAt
    ) {
      return { state: "blocked" };
    }
    targets.push(current);
  }

  if (targets.length === 0) return { state: "verified" };
  for (const invitation of targets) {
    const transition = isInvitationExpired(invitation.expiresAt, timestamp)
      ? ({ status: "expired", expiredAt: timestamp } as const)
      : ({ status: "revoked", revokedAt: timestamp } as const);
    await ctx.db.patch(invitation._id, {
      ...transition,
      updatedAt: timestamp,
      version: invitation.version + 1,
    });
    await writeInvitationAudit(
      ctx,
      invitation,
      `invitation.${transition.status}`,
      transition.status,
      timestamp,
    );
  }

  // Each terminal row leaves the index, making the current head safe to retry after commit.
  const remaining = await readPendingHead(ctx, profileId, 1);
  return { state: remaining.length ? "pending" : "verified" };
}
