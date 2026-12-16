import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import { requireAuthenticatedUser } from "./guards";
import {
  applyConsentProviderOutcome,
  beginConsent,
  currentConsent,
  currentNoticeVersions,
  reconcileConsent,
  renewConsent,
  requireCurrentNoticeVersions,
  withdrawConsent,
} from "./lib/consentGrants";
import { assert, DomainError } from "./lib/errors";
import { now } from "./lib/time";
import { consentScope } from "./schema";

const target = { familyId: v.id("families"), profileId: v.optional(v.id("profiles")) };
const versionedRequest = {
  grantId: v.id("consentGrants"),
  expectedVersion: v.number(),
  requestId: v.string(),
};
const requestedConsent = {
  noticeVersion: v.string(),
  privacyPolicyVersion: v.string(),
  termsVersion: v.string(),
  scopes: v.array(consentScope),
};
/** Optional ADR-031 proof; absent preserves the trusted-claim path, supplied always verifies. */
const recentAuthProof = { recentAuthProof: v.optional(v.string()) };

/**
 * Hosted Convex clients see ordinary thrown errors as a generic redacted failure, so only these
 * allowlisted recovery decisions cross the public consent boundary as safe ConvexError
 * data. Every other decision keeps its existing propagation and transaction rollback.
 */
const consentRecoveryMessages = {
  recent_authentication_required: "Recent adult verification is required.",
  consent_provider_unavailable: "Parental verification is unavailable right now.",
  consent_notice_stale: "The consent notices have changed. Review and accept the current notices.",
  consent_supersession_confirmation_required:
    "Confirm that current permission ends immediately and new permissions stay off until verified.",
} as const;

type ConsentRecoveryCode = keyof typeof consentRecoveryMessages;

function isConsentRecoveryCode(code: string): code is ConsentRecoveryCode {
  return Object.prototype.hasOwnProperty.call(consentRecoveryMessages, code);
}

async function atPublicConsentBoundary<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DomainError && isConsentRecoveryCode(error.code)) {
      const { code } = error;
      const failure = new ConvexError({ code });
      failure.message = consentRecoveryMessages[code];
      // Direct handler callers still observe the stable code, while the non-enumerable property
      // keeps the serialized failure payload limited to the allowlisted code.
      Object.defineProperty(failure, "code", { value: code, enumerable: false });
      throw failure;
    }
    throw error;
  }
}

export const current = query({
  args: target,
  handler: (ctx, args) => currentConsent(ctx, args, now()),
});

export const begin = mutation({
  args: {
    ...target,
    ...requestedConsent,
    requestId: v.string(),
    ...recentAuthProof,
  },
  handler: (ctx, args) => atPublicConsentBoundary(() => beginConsent(ctx, args, now())),
});

export const renew = mutation({
  args: {
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    ...versionedRequest,
    ...requestedConsent,
    confirmSupersession: v.boolean(),
    ...recentAuthProof,
  },
  handler: (ctx, args) => atPublicConsentBoundary(() => renewConsent(ctx, args, now())),
});

export const withdraw = mutation({
  args: { ...target, ...versionedRequest, ...recentAuthProof },
  handler: (ctx, args) => atPublicConsentBoundary(() => withdrawConsent(ctx, args, now())),
});

export const applyProviderOutcome = internalMutation({
  args: {
    ...versionedRequest,
    attemptId: v.string(),
    providerId: v.string(),
    outcome: v.union(
      v.object({
        status: v.literal("verified"),
        evidenceRef: v.string(),
        expiresAt: v.union(v.number(), v.null()),
      }),
      v.object({ status: v.literal("rejected") }),
    ),
  },
  handler: (ctx, args) => applyConsentProviderOutcome(ctx, args, now()),
});

export const reconcile = internalMutation({
  args: versionedRequest,
  handler: (ctx, args) => reconcileConsent(ctx, args, now()),
});

async function findNoticeAcceptance(
  ctx: Parameters<typeof currentConsent>[0],
  userId: Awaited<ReturnType<typeof requireAuthenticatedUser>>["_id"],
  versions: ReturnType<typeof currentNoticeVersions>,
) {
  return ctx.db
    .query("noticeAcceptances")
    .withIndex("by_user_versions", (q) =>
      q
        .eq("userId", userId)
        .eq("noticeVersion", versions.noticeVersion)
        .eq("privacyPolicyVersion", versions.privacyPolicyVersion)
        .eq("termsVersion", versions.termsVersion),
    )
    .unique();
}

export const noticeVersions = query({
  args: {},
  returns: v.object({
    noticeVersion: v.string(),
    termsVersion: v.string(),
    privacyPolicyVersion: v.string(),
  }),
  handler: async (ctx) => {
    await requireAuthenticatedUser(ctx);
    const versions = currentNoticeVersions();
    requireCurrentNoticeVersions(versions);
    return versions;
  },
});

/** Compatibility projection for the mobile notice screen. */
export const getCurrent = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireAuthenticatedUser(ctx);
    const receipt = await findNoticeAcceptance(ctx, user._id, currentNoticeVersions());
    return receipt ? { status: "pending" as const, acceptedAt: receipt.acceptedAt } : null;
  },
});

export const acceptCurrentNotices = mutation({
  args: {
    noticeVersion: v.string(),
    privacyPolicyVersion: v.string(),
    termsVersion: v.string(),
    acceptedRecordingNotice: v.boolean(),
    acceptedAiProcessingNotice: v.boolean(),
    acceptedDeletionNotice: v.boolean(),
  },
  handler: async (ctx, args) => {
    const user = await requireAuthenticatedUser(ctx);
    assert(
      args.acceptedRecordingNotice &&
        args.acceptedAiProcessingNotice &&
        args.acceptedDeletionNotice,
      "all_notices_required",
      "All notices must be accepted",
    );
    requireCurrentNoticeVersions(args);
    const versions = currentNoticeVersions();
    const receipt = await findNoticeAcceptance(ctx, user._id, versions);
    if (receipt) return receipt._id;
    return ctx.db.insert("noticeAcceptances", {
      userId: user._id,
      ...versions,
      acceptedAt: now(),
    });
  },
});
