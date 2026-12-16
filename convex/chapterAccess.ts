import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { action, internalMutation } from "./_generated/server";
import {
  chapterAccessBinding,
  chapterAccessDenied,
  chapterAccessResult,
  confirmChapterAccess,
  probeChapterAccess,
  sameChapterAccessCheck,
  type ChapterAccess,
  type ChapterAccessArgs,
  type ChapterAccessCheck,
  type ChapterAccessConfirmationArgs,
} from "./lib/chapterAccess";
import { requestChapterRoom } from "./lib/chapterProvision";
import { requestChapterRejoin } from "./lib/chapterRejoin";

/**
 * Chapter launch authorization (development/test only).
 *
 * The web server sends only the call and the versions it believes are current. The action performs
 * two independent fresh checks around one exact provider read: the first derives the persisted
 * chapter binding, the provider call confirms that exact room without creating, deleting or joining
 * anything, and the second re-derives the same binding after the provider read. Any difference,
 * provider disagreement or current-authority loss fails closed.
 *
 * A HANDOFF_CONFIRMED call keeps the original preparation `verify`. An ACTIVE recorded call reads
 * the same exact room without a provider mutation. A RECONNECTING call (one bound role lost its
 * signed connection) uses the read-only rejoin route with the persisted role, current signed peer
 * and persisted single-track egress ownership; it never extends the fixed window or restores
 * ACTIVE by itself.
 *
 * The action issues no token and writes no business state. It never accepts an identity, role,
 * device, room, SID or provider credential from the caller.
 */

const args = {
  callId: v.id("callSessions"),
  expectedCallVersion: v.number(),
  expectedAuthorityRevision: v.number(),
};

const probeRef = makeFunctionReference<"mutation", ChapterAccessArgs, ChapterAccessCheck>(
  "chapterAccess:probe",
);
const confirmRef = makeFunctionReference<
  "mutation",
  ChapterAccessConfirmationArgs,
  ChapterAccessCheck
>("chapterAccess:confirm");

export const probe = internalMutation({ args, handler: probeChapterAccess });
export const confirm = internalMutation({
  args: { ...args, verifiedRoomName: v.string(), verifiedRoomSid: v.string() },
  handler: confirmChapterAccess,
});

export const authorize = action({
  args,
  handler: async (ctx, request): Promise<ChapterAccess> => {
    const candidate = await ctx.runMutation(probeRef, request);

    if (candidate.mode === "rejoin") {
      if (candidate.rejoin === null) {
        chapterAccessDenied("chapter_access_denied");
      }
      const rejoined = await requestChapterRejoin(
        chapterAccessBinding(candidate),
        candidate.rejoin.role,
        candidate.rejoin.peerSid,
        candidate.rejoin.egressIds,
      );
      if (!rejoined.ok) {
        if (rejoined.reason === "invalid") chapterAccessDenied("chapter_access_denied");
        if (rejoined.reason === "conflict") {
          chapterAccessDenied("chapter_access_verification_conflict");
        }
        chapterAccessDenied("chapter_access_unavailable");
      }
      // The post-read check must derive the same call, room, roles, versions and rejoin evidence.
      const confirmed = await ctx.runMutation(confirmRef, {
        ...request,
        verifiedRoomName: rejoined.response.chapterRoomName,
        verifiedRoomSid: rejoined.response.roomSid,
      });
      if (!sameChapterAccessCheck(candidate, confirmed)) {
        chapterAccessDenied("chapter_access_verification_conflict");
      }
      return chapterAccessResult(confirmed);
    }

    const verified = await requestChapterRoom("verify", chapterAccessBinding(candidate));
    if (!verified.ok) {
      if (verified.reason === "conflict") {
        chapterAccessDenied("chapter_access_verification_conflict");
      }
      if (verified.reason === "invalid") chapterAccessDenied("chapter_access_denied");
      chapterAccessDenied("chapter_access_unavailable");
    }

    const confirmed = await ctx.runMutation(confirmRef, {
      ...request,
      verifiedRoomName: verified.response.chapterRoomName,
      verifiedRoomSid: verified.response.roomSid,
    });
    if (!sameChapterAccessCheck(candidate, confirmed)) {
      chapterAccessDenied("chapter_access_verification_conflict");
    }
    return chapterAccessResult(confirmed);
  },
});
