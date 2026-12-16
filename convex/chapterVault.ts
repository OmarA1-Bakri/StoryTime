import { isStrongServiceSecret } from "@storytime/validators";
import { makeFunctionReference, paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import {
  chapterPlaybackRequestSchema,
  type ChapterPlaybackObject,
  type ChapterPlaybackRequest,
} from "../packages/validators/src/chapterVault";
import { internalMutation, mutation, query, type ActionCtx } from "./_generated/server";
import {
  issueVaultPlaybackGrant,
  listVaultChapters,
  listVaultScopes,
  readVaultChapter,
  readVaultPlaybackObject,
  readVaultStorage,
  recordVaultPlayback,
} from "./lib/chapterVault";
import { chapterPlaybackResource } from "./lib/chapterVaultTables";

export const scopes = query({
  args: {},
  handler: (ctx) => listVaultScopes(ctx),
});

export const list = query({
  args: {
    familyId: v.id("families"),
    profileId: v.optional(v.id("profiles")),
    paginationOpts: paginationOptsValidator,
  },
  handler: (ctx, { familyId, profileId, paginationOpts }) =>
    listVaultChapters(ctx, { familyId, profileId }, paginationOpts, Date.now()),
});

export const detail = query({
  args: { chapterId: v.id("chapters") },
  handler: (ctx, { chapterId }) => readVaultChapter(ctx, chapterId, Date.now()),
});

export const storage = query({
  args: { familyId: v.id("families") },
  handler: (ctx, { familyId }) => readVaultStorage(ctx, familyId, Date.now()),
});

export const issuePlaybackGrant = mutation({
  args: { chapterId: v.id("chapters") },
  handler: (ctx, { chapterId }) => issueVaultPlaybackGrant(ctx, chapterId, Date.now()),
});

export const expirePlaybackGrant = internalMutation({
  args: { grantId: v.id("chapterPlaybackGrants") },
  handler: async (ctx, { grantId }) => {
    const grant = await ctx.db.get(grantId);
    if (grant && Date.now() >= grant.expiresAt) await ctx.db.delete(grantId);
  },
});

// Every fetch uses a fresh transaction for time and authority, including two fetches in one session.
export const authorizePlayback = internalMutation({
  args: { chapterId: v.string(), grantId: v.string(), resource: chapterPlaybackResource },
  handler: (ctx, args) => readVaultPlaybackObject(ctx, args, Date.now()),
});

export const recordPlayback = internalMutation({
  args: { chapterId: v.string(), grantId: v.string() },
  handler: (ctx, args) => recordVaultPlayback(ctx, args, Date.now()),
});

const authorizePlaybackRef = makeFunctionReference<
  "mutation",
  ChapterPlaybackRequest,
  ChapterPlaybackObject | null
>("chapterVault:authorizePlayback");

const maxRequestBytes = 1024;
const secretPattern = /^[!-~]{32,256}$/;
const encoder = new TextEncoder();
const signedMessage = encoder.encode("storytime-replay-gateway-v1");
const responseHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

async function matchesGatewayKey(expected: string, supplied: string | null) {
  if (!supplied || supplied.length !== expected.length || !secretPattern.test(supplied))
    return false;
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const [verifier, signer] = await Promise.all([
    crypto.subtle.importKey("raw", encoder.encode(expected), algorithm, false, ["verify"]),
    crypto.subtle.importKey("raw", encoder.encode(supplied), algorithm, false, ["sign"]),
  ]);
  const signature = await crypto.subtle.sign(algorithm, signer, signedMessage);
  return crypto.subtle.verify(algorithm, verifier, signature, signedMessage);
}

async function readPlaybackRequest(request: Request) {
  if (Number(request.headers.get("content-length")) > maxRequestBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let byteCount = 0;
  let body = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      byteCount += chunk.value.byteLength;
      if (byteCount > maxRequestBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    const parsed = chapterPlaybackRequestSchema.safeParse(JSON.parse(body + decoder.decode()));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function playbackError(status: number, code: string) {
  return Response.json({ code }, { status, headers: responseHeaders });
}

export async function handlePlaybackAuthorization(ctx: ActionCtx, request: Request) {
  const key = process.env.REPLAY_GATEWAY_KEY;
  if (!isStrongServiceSecret(key) || !secretPattern.test(key)) {
    return playbackError(503, "replay_unavailable");
  }
  if (!(await matchesGatewayKey(key, request.headers.get("x-storytime-replay-gateway-key")))) {
    return playbackError(403, "replay_denied");
  }
  const args = await readPlaybackRequest(request);
  if (!args) return playbackError(400, "replay_request_invalid");
  try {
    if (!(await ctx.auth.getUserIdentity())) return playbackError(403, "replay_denied");
    const object = await ctx.runMutation(authorizePlaybackRef, args);
    return object
      ? Response.json(object, { headers: responseHeaders })
      : playbackError(403, "replay_denied");
  } catch {
    return playbackError(503, "replay_unavailable");
  }
}
