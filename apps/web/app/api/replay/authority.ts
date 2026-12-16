import { clerkClient, verifyToken } from "@clerk/nextjs/server";
import { isStrongServiceSecret, normalizeConvexSiteUrl } from "@storytime/validators";
import { z } from "zod";
import { maxCompositionThumbnailBytes } from "../../../../../packages/validators/src/chapterComposition";
import {
  chapterPlaybackGrantSchema,
  chapterPlaybackObjectSchema,
  CHAPTER_PLAYBACK_TTL_MS,
  type ChapterPlaybackRequest,
} from "../../../../../packages/validators/src/chapterVault";
import {
  replayUsageCommandSchema,
  type ReplayUsageCommand,
} from "../../../../../packages/validators/src/deliveryUsage";
import { normalizeIssuer, normalizeWebOrigin } from "../adult/reverification/config";
import { consumeRateLimit, rateLimitKey } from "../adult/reverification/rate-limit";
import { normalizeConvexCloudUrl } from "../livekit/token/bridge";
import type { HostedReplay } from "./hosted";

export class Denial extends Error {
  constructor(readonly status: 401 | 403 | 429) {
    super("replay denied");
  }
}
export const opaque = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
const claims = z.object({
  iss: z.string(),
  sid: opaque,
  sub: opaque,
  exp: z.number().int(),
  iat: z.number().int(),
  azp: z.string().optional(),
  aud: z.union([z.string(), z.array(z.string())]).optional(),
  sts: z.string().optional(),
});
const grant = z.object({
  status: z.literal("success"),
  value: chapterPlaybackGrantSchema.nullable(),
});
const reference = chapterPlaybackObjectSchema.refine(
  (object) => object.byteLength <= 4 * 1024 ** 3,
);
const thumbnailReference = reference.refine(
  (object) => object.byteLength <= maxCompositionThumbnailBytes,
);
export type PlaybackResource = ChapterPlaybackRequest["resource"];

export function limit(key: string, count: number) {
  if (!consumeRateLimit(rateLimitKey("subject", "replay:" + key), count, Date.now()).allowed)
    throw new Denial(429);
}

async function verified(jwt: string, template = false) {
  const secretKey = process.env.CLERK_SECRET_KEY;
  const issuer = normalizeIssuer(process.env.CLERK_JWT_ISSUER_DOMAIN);
  if (!issuer || !secretKey) throw new Error();
  let payload: Awaited<ReturnType<typeof verifyToken>>;
  try {
    payload = await verifyToken(jwt, { secretKey, ...(template ? { audience: "convex" } : {}) });
  } catch {
    throw new Denial(401);
  }
  const parsed = claims.safeParse(payload);
  if (!parsed.success) throw new Denial(401);
  const c = parsed.data;
  if (
    normalizeIssuer(c.iss) !== issuer ||
    c.exp * 1000 <= Date.now() ||
    c.exp <= c.iat ||
    c.sts === "pending"
  )
    throw new Denial(401);
  if (template && !(Array.isArray(c.aud) ? c.aud.includes("convex") : c.aud === "convex"))
    throw new Denial(401);
  return c;
}

export function cookie(req: Request, name: string) {
  const matches =
    req.headers
      .get("cookie")
      ?.split(";")
      .map((s) => s.trim())
      .filter((s) => s.startsWith(name + "=")) ?? [];
  if (matches.length > 1) throw new Denial(401);
  return matches[0]?.slice(name.length + 1);
}

export async function authenticate(req: Request, hosted?: HostedReplay) {
  const header = req.headers.get("authorization");
  const mobile = header !== null;
  const session = cookie(req, "__session");
  if (mobile && session !== undefined) throw new Denial(401);
  const jwt = mobile ? /^Bearer ([a-z0-9_.-]{1,8192})$/i.exec(header)?.[1] : session;
  if (!jwt || jwt.length > 8192) throw new Denial(401);
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  const origins =
    process.env.STORYTIME_WEB_ORIGINS?.split(",").map((x) => normalizeWebOrigin(x.trim())) ?? [];
  if (
    (site && site !== "same-origin") ||
    (origin !== null && !origins.includes(origin)) ||
    (!mobile && !origin && (req.method === "POST" || site !== "same-origin"))
  )
    throw new Denial(403);
  const actor = await verified(jwt);
  if (!mobile && (!actor.azp || !origins.includes(actor.azp) || (origin && origin !== actor.azp)))
    throw new Denial(401);
  limit(actor.sub, 240);
  req.signal.throwIfAborted();
  const client = await clerkClient();
  if (hosted) {
    if (!hosted.adults.has(actor.sub)) throw new Denial(403);
    const [user, session] = await Promise.all([
      client.users.getUser(actor.sub),
      client.sessions.getSession(actor.sid),
    ]);
    if (
      user.id !== actor.sub ||
      user.banned ||
      user.locked ||
      user.primaryEmailAddress?.verification?.status !== "verified" ||
      session.id !== actor.sid ||
      session.userId !== actor.sub ||
      session.status !== "active"
    )
      throw new Denial(403);
    req.signal.throwIfAborted();
  }
  const minted = await client.sessions.getToken(actor.sid, "convex");
  const target = await verified(minted.jwt, true);
  if (actor.sid !== target.sid || actor.sub !== target.sub) throw new Denial(401);
  return {
    mobile,
    token: minted.jwt,
    bearerExpiry: actor.exp * 1000,
    expiresAt: Math.min(actor.exp, target.exp) * 1000,
  };
}

async function post(
  url: string,
  body: unknown,
  token: string,
  signal: AbortSignal,
  extra: Record<string, string> = {},
) {
  const response = await fetch(url, {
    method: "POST",
    body: JSON.stringify(body),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, ...extra },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 429) throw new Denial(429);
    if ([400, 401, 403, 404].includes(response.status)) throw new Denial(403);
    throw new Error();
  }
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(8192);
  let offset = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes.set(value, offset);
      offset += value.byteLength;
    }
    return JSON.parse(bytes.toString("utf8", 0, offset)) as unknown;
  } finally {
    await reader.cancel();
  }
}

export async function issue(
  chapterId: string,
  token: string,
  signal: AbortSignal,
  hosted?: HostedReplay,
) {
  const cloud =
    hosted?.cloud ??
    normalizeConvexCloudUrl(process.env.NEXT_PUBLIC_CONVEX_URL, { allowLocal: true });
  if (!cloud) throw new Error();
  const { value } = grant.parse(
    await post(
      cloud + "/api/mutation",
      {
        path: "chapterVault:issuePlaybackGrant",
        args: [{ chapterId }],
        format: "convex_encoded_json",
      },
      token,
      signal,
    ),
  );
  if (
    !value ||
    value.expiresAt <= Date.now() ||
    value.expiresAt > Date.now() + CHAPTER_PLAYBACK_TTL_MS
  )
    throw new Denial(403);
  return value;
}
function vaultPost(
  operation: "authorize-playback" | "replay-usage" | "played",
  body: unknown,
  token: string,
  signal: AbortSignal,
  hosted?: HostedReplay,
) {
  const site =
    hosted?.site ?? normalizeConvexSiteUrl(process.env.CONVEX_SITE_URL, { allowLocal: true });
  const key = process.env.REPLAY_GATEWAY_KEY;
  if (!site || !isStrongServiceSecret(key)) throw new Error();
  return post(site + "/internal/chapter-vault/" + operation, body, token, signal, {
    "x-storytime-replay-gateway-key": key,
  });
}

export async function authorize(
  chapterId: string,
  resource: PlaybackResource,
  grantId: string,
  token: string,
  signal: AbortSignal,
  hosted?: HostedReplay,
) {
  return (resource === "thumbnail" ? thumbnailReference : reference).parse(
    await vaultPost("authorize-playback", { chapterId, resource, grantId }, token, signal, hosted),
  );
}

export async function postReplayUsage(
  command: ReplayUsageCommand,
  token: string,
  hosted?: HostedReplay,
) {
  const body = replayUsageCommandSchema.parse(command);
  const acknowledgement = await vaultPost(
    "replay-usage",
    body,
    token,
    AbortSignal.timeout(1000),
    hosted,
  );
  if (acknowledgement !== true) throw new Error();
}

export async function recordPlayback(
  chapterId: string,
  grantId: string,
  token: string,
  signal: AbortSignal,
  hosted?: HostedReplay,
) {
  const acknowledgement = await vaultPost("played", { chapterId, grantId }, token, signal, hosted);
  if (acknowledgement !== true) throw new Error();
}
