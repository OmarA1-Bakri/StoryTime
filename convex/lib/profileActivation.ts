import { FAMILY_TENANT_MIGRATION_VERSION } from "@storytime/validators";
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAuthenticatedUser, requireFamilyCapability } from "../guards";
import { activeSlot, requireVerifiedSlotConsent } from "./consentGrants";
import { assert, DomainError } from "./errors";
import { requireRecentAuthentication } from "./recentAuth";

/** The first named profile only needs the baseline child-session scope; evidence is not widened. */
const activationScopes = ["child_session"] as const;
const commandVersion = 1;
const displayNameMaxLength = 40;
const requestIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const activationCommand = "profiles.activateFirst";

export const activationStatusArgs = {
  familyId: v.id("families"),
  grantId: v.id("consentGrants"),
  expectedVersion: v.number(),
  requestId: v.string(),
};

export const activationArgs = { ...activationStatusArgs, displayName: v.string() };

type ActivationStatus = {
  familyId: Id<"families">;
  grantId: Id<"consentGrants">;
  expectedVersion: number;
  requestId: string;
};

type FirstProfileActivation = ActivationStatus & {
  displayName: string;
  recentAuthProof?: string;
};

function validActivationKey(args: ActivationStatus) {
  return (
    requestIdPattern.test(args.requestId) &&
    Number.isSafeInteger(args.expectedVersion) &&
    args.expectedVersion > 0 &&
    Number.isSafeInteger(args.expectedVersion + 1)
  );
}

function hasControlCharacter(value: string) {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

function normalizeDisplayName(value: string) {
  const displayName = value.trim();
  assert(
    displayName.length >= 1 &&
      displayName.length <= displayNameMaxLength &&
      !hasControlCharacter(displayName),
    "profile_display_name_invalid",
    "Profile display name is invalid",
  );
  return displayName;
}

async function activationFingerprint(command: object) {
  const bytes = new TextEncoder().encode(JSON.stringify(command));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function findReceipt(ctx: QueryCtx, { familyId, requestId }: ActivationStatus) {
  return ctx.db
    .query("profileActivationReceipts")
    .withIndex("by_family_request", (q) => q.eq("familyId", familyId).eq("requestId", requestId))
    .unique();
}

async function accessibleReceiptProfile(
  ctx: QueryCtx,
  receipt: NonNullable<Awaited<ReturnType<typeof findReceipt>>>,
  args: ActivationStatus,
  ownerId: Id<"users">,
) {
  if (
    receipt.actorUserId !== ownerId ||
    receipt.grantId !== args.grantId ||
    receipt.grantVersion !== args.expectedVersion + 1
  ) {
    return null;
  }

  const profile = await ctx.db.get(receipt.profileId);
  return profile?.familyId === args.familyId &&
    profile.ownerUserId === ownerId &&
    profile.status === "active" &&
    profile.tenantMigrationVersion === FAMILY_TENANT_MIGRATION_VERSION
    ? { profileId: profile._id }
    : null;
}

export async function readActivationStatus(ctx: QueryCtx, args: ActivationStatus) {
  if (!validActivationKey(args)) return null;

  try {
    const owner = await requireAuthenticatedUser(ctx);
    await requireFamilyCapability(ctx, args.familyId, "profiles:view", {
      authenticatedUser: owner,
      profileOwnerUserId: owner._id,
    });

    const receipt = await findReceipt(ctx, args);
    return receipt ? accessibleReceiptProfile(ctx, receipt, args, owner._id) : null;
  } catch (error) {
    if (error instanceof DomainError) return null;
    throw error;
  }
}

async function requireFirstFamilyProfile(ctx: MutationCtx, familyId: Id<"families">) {
  const activeProfiles = await ctx.db
    .query("profiles")
    .withIndex("by_family_status", (q) => q.eq("familyId", familyId).eq("status", "active"))
    .take(1);
  assert(
    activeProfiles.length === 0,
    "profile_activation_already_completed",
    "A family profile is already active",
  );
}

/**
 * Converts a verified provisional-slot consent into the first named profile in one transaction:
 * the slot is consumed, the existing evidence is rebound to the profile, and an idempotency receipt
 * plus a content-free audit event are persisted. Denials occur before any candidate write.
 */
export async function activateFirstProfile(
  ctx: MutationCtx,
  args: FirstProfileActivation,
  timestamp: number,
) {
  const user = await requireAuthenticatedUser(ctx);
  await requireRecentAuthentication(ctx, timestamp, {
    action: "profiles:activateFirst",
    payload: {
      familyId: args.familyId,
      requestId: args.requestId,
      grantId: args.grantId,
      expectedVersion: args.expectedVersion,
      displayName: args.displayName,
    },
    proof: args.recentAuthProof,
  });
  assert(
    validActivationKey(args),
    "profile_activation_request_invalid",
    "Invalid profile activation request",
  );
  const { family } = await requireFamilyCapability(ctx, args.familyId, "profiles:create", {
    authenticatedUser: user,
    recentAuthenticationVerified: true,
  });
  assert(
    family.ownerUserId === user._id,
    "profile_activation_owner_required",
    "Only the family owner can activate the first profile",
  );
  const displayName = normalizeDisplayName(args.displayName);
  const fingerprint = await activationFingerprint({
    command: activationCommand,
    commandVersion,
    familyId: args.familyId,
    grantId: args.grantId,
    expectedVersion: args.expectedVersion,
    displayName,
  });

  const receipt = await findReceipt(ctx, args);
  if (receipt) {
    assert(
      receipt.actorUserId === user._id && receipt.fingerprint === fingerprint,
      "profile_activation_request_conflict",
      "Profile activation request was already used",
    );
    const result = await accessibleReceiptProfile(ctx, receipt, args, user._id);
    assert(
      result,
      "profile_unavailable",
      "Profile is unavailable or has not completed tenant migration",
    );
    return result;
  }

  const slot = await activeSlot(ctx, family, timestamp);
  assert(
    slot && slot.ownerUserId === family.ownerUserId,
    "provisional_slot_unavailable",
    "An unexpired provisional eligibility slot is required",
  );

  const grant = await requireVerifiedSlotConsent(
    ctx,
    {
      familyId: family._id,
      slotId: slot._id,
      grantId: args.grantId,
      expectedVersion: args.expectedVersion,
    },
    [...activationScopes],
    timestamp,
  );
  assert(
    grant.guardianAdultId === user._id,
    "consent_guardian_mismatch",
    "Consent guardian is unavailable",
  );
  await requireFirstFamilyProfile(ctx, family._id);

  const profileId = await ctx.db.insert("profiles", {
    familyId: family._id,
    tenantMigrationVersion: FAMILY_TENANT_MIGRATION_VERSION,
    ownerUserId: family.ownerUserId,
    displayName,
    ageBand: slot.ageBand,
    // Replay needs a separate recording acceptance; profile creation must not imply it.
    replayAllowedForProfile: false,
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp,
  });

  const { _id, _creationTime, slotId: _consumedSlotId, ...evidence } = grant;
  const grantVersion = grant.version + 1;
  await ctx.db.replace(_id, {
    ...evidence,
    familyId: family._id,
    profileId,
    version: grantVersion,
    updatedAt: timestamp,
  });

  await ctx.db.delete(slot._id);
  await ctx.db.insert("auditLogs", {
    actorUserId: user._id,
    action: "profiles.activate_first",
    targetType: "profile",
    targetId: profileId,
    metadata: { familyId: family._id, grantId: _id, grantVersion },
    createdAt: timestamp,
  });
  await ctx.db.insert("profileActivationReceipts", {
    familyId: family._id,
    actorUserId: user._id,
    slotId: slot._id,
    grantId: _id,
    requestId: args.requestId,
    fingerprint,
    profileId,
    grantVersion,
    createdAt: timestamp,
  });

  return { profileId };
}
