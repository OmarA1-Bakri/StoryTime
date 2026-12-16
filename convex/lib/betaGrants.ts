import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { betaEnvironment, betaGrantResult } from "./betaGrantTables";

type ReadContext = QueryCtx | MutationCtx;
type Grant = Doc<"betaGrants">;
type Result = Infer<typeof betaGrantResult>;
type Scope = Pick<Grant, "familyId" | "ownerUserId" | "environment">;
type Issue = Scope & {
  kind: "issue";
  credits: number;
  storageLimitBytes: number;
  expiresAt: number;
};
type Existing = Scope & { grantId: Grant["_id"]; expectedVersion: number };
type Command =
  | Issue
  | (Existing & { kind: "extend" | "expire"; expiresAt: number })
  | (Existing & { kind: "revoke" });

const manualOperationId = /^[A-Za-z0-9][A-Za-z0-9_.-]{7,127}$/;
const expiryRef = makeFunctionReference<"mutation", Existing & { expiresAt: number }>(
  "betaGrants:expire",
);

export function betaEnvironmentMatches(
  environment: string,
): environment is Infer<typeof betaEnvironment> {
  return (
    (environment === "development" || environment === "test") && process.env.APP_ENV === environment
  );
}

export function grantMatches(grant: Grant | null, scope: Scope): grant is Grant {
  return (
    grant !== null &&
    grant.familyId === scope.familyId &&
    grant.ownerUserId === scope.ownerUserId &&
    grant.environment === scope.environment
  );
}

export function validGrantBalance(grant: Grant) {
  return (
    [
      grant.credits,
      grant.remainingAdventureCredits,
      grant.reserved,
      grant.consumed,
      grant.released,
      grant.refunded,
    ].every((value) => Number.isSafeInteger(value) && value >= 0) &&
    grant.remainingAdventureCredits === grant.credits - grant.consumed &&
    grant.reserved <= grant.remainingAdventureCredits
  );
}

export async function activeGrantRows(ctx: ReadContext, scope: Scope) {
  return ctx.db
    .query("betaGrants")
    .withIndex("by_scope_status", (q) =>
      q
        .eq("familyId", scope.familyId)
        .eq("environment", scope.environment)
        .eq("ownerUserId", scope.ownerUserId)
        .eq("status", "active"),
    )
    .take(2);
}

export async function hasOwnerBetaGrants(ctx: ReadContext, ownerUserId: Id<"users">) {
  return (
    (await ctx.db
      .query("betaGrants")
      .withIndex("by_owner", (q) => q.eq("ownerUserId", ownerUserId))
      .first()) !== null
  );
}

export async function hasFamilyBetaGrants(ctx: ReadContext, scope: Scope) {
  return (
    (await ctx.db
      .query("betaGrants")
      .withIndex("by_family_environment", (q) =>
        q.eq("familyId", scope.familyId).eq("environment", scope.environment),
      )
      .first()) !== null
  );
}

async function recordOperation(
  ctx: MutationCtx,
  scope: Scope,
  kind: Command["kind"],
  operationKey: string,
  payload: string,
  result: Result,
  now: number,
) {
  await ctx.db.insert("betaGrantOperations", {
    ...scope,
    operationKey,
    payload,
    result,
    createdAt: now,
  });
  await ctx.db.insert("auditLogs", {
    action: `beta_grant.${kind}`,
    targetType: "beta_grant",
    targetId: result.grantId,
    metadata: { ...scope, version: result.version, status: result.status },
    createdAt: now,
  });
}

// Keep the operation identity distinct from the audit log and compare every semantic input.
function operationPayload(command: Command) {
  const scope = [command.environment, command.familyId, command.ownerUserId, command.kind];
  if (command.kind === "issue") {
    return JSON.stringify([
      ...scope,
      command.credits,
      command.storageLimitBytes,
      command.expiresAt,
    ]);
  }
  return JSON.stringify([
    ...scope,
    command.grantId,
    command.expectedVersion,
    "expiresAt" in command ? command.expiresAt : null,
  ]);
}

async function scheduleExpiry(ctx: MutationCtx, scope: Scope, result: Result, expiresAt: number) {
  await ctx.scheduler.runAt(expiresAt, expiryRef, {
    ...scope,
    grantId: result.grantId,
    expectedVersion: result.version,
    expiresAt,
  });
}

export async function applyBetaGrantCommand(
  ctx: MutationCtx,
  command: Command,
  operationId: string | null,
  now: number,
): Promise<Result | null> {
  const { environment, familyId, ownerUserId, kind } = command;
  if (!betaEnvironmentMatches(environment)) return null;
  if (kind !== "expire" && (operationId === null || !manualOperationId.test(operationId))) {
    return null;
  }
  const scope = { environment, familyId, ownerUserId };
  // Scheduled expiry only updates an exact existing record, even if the household has since closed.
  if (kind !== "expire") {
    const [family, owner] = await Promise.all([ctx.db.get(familyId), ctx.db.get(ownerUserId)]);
    if (
      family?.status !== "active" ||
      family.ownerUserId !== ownerUserId ||
      owner?.status !== "active" ||
      owner.role !== "adult"
    )
      return null;
  }
  const operationKey =
    kind === "expire"
      ? `expiry:${command.grantId}:${command.expectedVersion}`
      : `manual:${operationId}`;
  const payload = operationPayload(command);
  const receipts = await ctx.db
    .query("betaGrantOperations")
    .withIndex("by_operation", (q) => q.eq("operationKey", operationKey))
    .take(2);
  if (receipts.length > 0) {
    return receipts.length === 1 && receipts[0].payload === payload ? receipts[0].result : null;
  }

  let result: Result;
  if (kind === "issue") {
    if (
      !Number.isSafeInteger(command.credits) ||
      command.credits < 1 ||
      !Number.isSafeInteger(command.storageLimitBytes) ||
      command.storageLimitBytes < 1 ||
      !Number.isSafeInteger(command.expiresAt) ||
      command.expiresAt <= now
    )
      return null;
    const rows = await activeGrantRows(ctx, scope);
    if (rows.length > 1 || (rows[0] && now < rows[0].expiresAt)) return null;
    if (rows[0]) {
      const grant = rows[0];
      const expired = await applyBetaGrantCommand(
        ctx,
        {
          ...scope,
          kind: "expire",
          grantId: grant._id,
          expectedVersion: grant.version,
          expiresAt: grant.expiresAt,
        },
        null,
        now,
      );
      if (!expired) return null;
    }
    const grantId = await ctx.db.insert("betaGrants", {
      ...scope,
      status: "active",
      version: 1,
      expiresAt: command.expiresAt,
      credits: command.credits,
      storageLimitBytes: command.storageLimitBytes,
      remainingAdventureCredits: command.credits,
      reserved: 0,
      consumed: 0,
      released: 0,
      refunded: 0,
      createdAt: now,
      updatedAt: now,
    });
    result = { grantId, version: 1, status: "active" };
    await scheduleExpiry(ctx, scope, result, command.expiresAt);
  } else {
    const grant = await ctx.db.get(command.grantId);
    if (
      !grantMatches(grant, scope) ||
      grant.status !== "active" ||
      grant.version !== command.expectedVersion
    )
      return null;
    const version = grant.version + 1;
    if (kind === "extend") {
      if (
        now >= grant.expiresAt ||
        !Number.isSafeInteger(command.expiresAt) ||
        command.expiresAt <= grant.expiresAt
      )
        return null;
      result = { grantId: grant._id, version, status: "active" };
      await ctx.db.patch(grant._id, { version, expiresAt: command.expiresAt, updatedAt: now });
      await scheduleExpiry(ctx, scope, result, command.expiresAt);
    } else {
      if (kind === "expire" && (command.expiresAt !== grant.expiresAt || now < grant.expiresAt))
        return null;
      if (kind === "revoke" && now >= grant.expiresAt) return null;
      const status = kind === "expire" ? "expired" : "revoked";
      result = { grantId: grant._id, version, status };
      await ctx.db.patch(grant._id, { version, status, updatedAt: now });
    }
  }
  await recordOperation(ctx, scope, kind, operationKey, payload, result, now);
  return result;
}
