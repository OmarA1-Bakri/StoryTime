import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  requireAuthenticatedUser,
  requireFamilyCapability,
  requireProfileCapability,
} from "../guards";
import { readProfileConsentAuthority } from "./consentGrants";
import { DomainError } from "./errors";

type StoryResource = { sessionId: Id<"sessions"> } | { choiceId: Id<"storyChoices"> };

function unavailable(): never {
  throw new ConvexError({ code: "story_access_unavailable" });
}

export async function requireLegacyStoryAccess(
  ctx: QueryCtx | MutationCtx,
  resource: StoryResource,
): Promise<never> {
  try {
    const adult = await requireAuthenticatedUser(ctx);
    const choice = "choiceId" in resource ? await ctx.db.get(resource.choiceId) : null;
    const sessionId = "sessionId" in resource ? resource.sessionId : choice?.sessionId;
    const session = sessionId ? await ctx.db.get(sessionId) : null;
    if (
      !session ||
      (adult._id !== session.startedByUserId && adult._id !== session.nearbyAdultUserId) ||
      (choice &&
        (choice.profileId !== session.profileId || choice.campaignId !== session.campaignId))
    ) {
      unavailable();
    }

    const { profile, family } = await requireProfileCapability(
      ctx,
      session.profileId,
      "profiles:view",
    );
    const campaign = await ctx.db.get(session.campaignId);
    if (
      !campaign ||
      campaign.status !== "active" ||
      campaign.profileId !== profile._id ||
      campaign.ownerUserId !== family.ownerUserId
    ) {
      unavailable();
    }

    const consent = await readProfileConsentAuthority(
      ctx,
      { familyId: family._id, profileId: profile._id },
      ["child_session"],
      Date.now(),
    );
    await requireFamilyCapability(
      ctx,
      family._id,
      adult._id === session.nearbyAdultUserId ? "chapters:supervise" : "chapters:start",
      {
        authenticatedUser: adult,
        profileId: profile._id,
        profileOwnerUserId: profile.ownerUserId,
        consentVerified: consent.allowed,
      },
    );
  } catch (error) {
    if (error instanceof DomainError) unavailable();
    throw error;
  }

  // Legacy sessions have no binding to a canonical chapter, recording acceptance, or handoff.
  unavailable();
}
