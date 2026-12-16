import { isInvitationExpired } from "@storytime/validators";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { parseInvitationRecord, writeInvitationAudit } from "./invitations";

type Scope = Pick<Doc<"accountDeletionJobs">, "userId" | "environment">;
type Invitation = Doc<"invitations">;
type Removal = { state: "pending"; cursor: "" } | { state: "verified" } | { state: "blocked" };

const roleBatchSize = 16;

function readRoleHeads(ctx: MutationCtx, job: Scope, limit: number) {
  return Promise.all([
    ctx.db
      .query("invitations")
      .withIndex("by_environment_invited_user_status", (q) =>
        q
          .eq("environment", job.environment)
          .eq("invitedUserId", job.userId)
          .eq("status", "pending"),
      )
      .take(limit),
    ctx.db
      .query("invitations")
      .withIndex("by_environment_invited_by_user_status", (q) =>
        q
          .eq("environment", job.environment)
          .eq("invitedByUserId", job.userId)
          .eq("status", "pending"),
      )
      .take(limit),
  ]);
}

export async function removeAccountInvitationPage(
  ctx: MutationCtx,
  job: Scope,
  timestamp: number,
  cursor: string | null,
): Promise<Removal> {
  if (
    (cursor !== null && cursor !== "") ||
    (job.environment !== "development" && job.environment !== "test") ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0
  ) {
    return { state: "blocked" };
  }

  const [received, issued] = await readRoleHeads(ctx, job, roleBatchSize);
  const batches = [
    { rows: received, adult: "invitedUserId" },
    { rows: issued, adult: "invitedByUserId" },
  ] as const;
  const targets = new Map<Invitation["_id"], Invitation>();

  // The caller has quarantined the account. Validate both pages before applying any transitions.
  for (const { rows, adult } of batches) {
    for (const row of rows) {
      const invitation = parseInvitationRecord(row);
      const current = targets.get(row._id) ?? parseInvitationRecord(await ctx.db.get(row._id));
      if (
        !invitation ||
        invitation[adult] !== job.userId ||
        invitation.environment !== job.environment ||
        invitation.status !== "pending" ||
        !current ||
        current._id !== invitation._id ||
        current.invitedUserId !== invitation.invitedUserId ||
        current.invitedByUserId !== invitation.invitedByUserId ||
        current.environment !== job.environment ||
        current.status !== "pending" ||
        current.version !== invitation.version ||
        !Number.isSafeInteger(current.version + 1)
      ) {
        return { state: "blocked" };
      }
      targets.set(invitation._id, current);
    }
  }

  if (targets.size === 0) return { state: "verified" };
  for (const [id, invitation] of targets) {
    const transition = isInvitationExpired(invitation.expiresAt, timestamp)
      ? ({ status: "expired", expiredAt: timestamp } as const)
      : ({ status: "revoked", revokedAt: timestamp } as const);
    await ctx.db.patch(id, {
      ...transition,
      updatedAt: timestamp,
      version: invitation.version + 1,
    });
    await writeInvitationAudit(
      ctx,
      invitation,
      transition.status === "expired" ? "invitation.expired" : "invitation.revoked",
      transition.status,
      timestamp,
    );
  }

  // Terminal transitions remove rows from both pending indexes. Retrying from either cursor
  // starts at the current heads, so committed rows cannot be skipped or audited again.
  const [remainingReceived, remainingIssued] = await readRoleHeads(ctx, job, 1);
  return remainingReceived.length || remainingIssued.length
    ? { state: "pending", cursor: "" }
    : { state: "verified" };
}
