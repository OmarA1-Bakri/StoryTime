import type { UserIdentity } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAuthenticatedAdultIdentity } from "../guards";
import { assert, DomainError } from "./errors";

type Context = QueryCtx | MutationCtx;
type Environment = Doc<"trustedDevices">["environment"];
type CallId = Id<"callSessions">;
type HandoffRequest = { callId: CallId; requestId: string };

function deny(code: string): never {
  throw new ConvexError({ code });
}

async function sessionHash(identity: UserIdentity | null) {
  if (
    !identity ||
    typeof identity.issuer !== "string" ||
    !identity.issuer ||
    typeof identity.sid !== "string" ||
    !/^sess_[A-Za-z0-9]{1,128}$/.test(identity.sid)
  ) {
    return null;
  }
  // Compatible with the issuer-scoped trusted-device binding.
  const bytes = new TextEncoder().encode(JSON.stringify([identity.issuer, identity.sid]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function activeLockFor(ctx: Context, sessionHash: string) {
  return ctx.db
    .query("childModeLocks")
    .withIndex("by_session_release", (q) =>
      q.eq("sessionHash", sessionHash).eq("releasedAt", undefined),
    )
    .unique();
}

export async function readActiveChildModeLock(ctx: Context) {
  const identity = await ctx.auth.getUserIdentity();
  const hash = await sessionHash(identity);
  if (!hash) return null;
  const lock = await activeLockFor(ctx, hash);
  if (lock && (await ctx.db.get(lock.userId))?.authSubject !== identity?.subject) {
    deny("child_mode_session_unavailable");
  }
  return lock;
}

export async function requireAdultSession(ctx: Context) {
  const identity = await ctx.auth.getUserIdentity();
  assert(identity, "authentication_required", "Adult authentication is required");
  const hash = await sessionHash(identity);
  if (hash) {
    assert(
      !(await activeLockFor(ctx, hash)),
      "child_mode_locked",
      "Verified adult return is required",
    );
    return identity;
  }

  // Tokens without a session claim cannot prove that they are separate from a handed-off session.
  const actor = await ctx.db
    .query("users")
    .withIndex("by_auth_subject", (q) => q.eq("authSubject", identity.subject))
    .unique();
  const lock = actor
    ? await ctx.db
        .query("childModeLocks")
        .withIndex("by_user_release", (q) => q.eq("userId", actor._id).eq("releasedAt", undefined))
        .first()
    : null;
  assert(!lock, "child_mode_session_unavailable", "A verified adult session is required");
  return identity;
}

export async function requireChildModeSession(ctx: Context) {
  const identity = await ctx.auth.getUserIdentity();
  const hash = await sessionHash(identity);
  if (!hash) deny("child_mode_session_unavailable");
  return hash;
}

async function trustedDeviceFor(ctx: Context, hash: string, environment: Environment) {
  const devices = await ctx.db
    .query("trustedDevices")
    .withIndex("by_environment_binding", (q) =>
      q.eq("environment", environment).eq("sessionBindingHash", hash),
    )
    .take(2);
  return devices.length === 1 ? devices[0] : null;
}

/** Only chapter entry points may use this resolver. Their existing call and role checks still apply. */
export async function requireChapterActingDevice(
  ctx: Context,
  environment: Environment,
  callId: CallId,
) {
  const adult = await requireAuthenticatedAdultIdentity(ctx).catch((error: unknown) => {
    if (error instanceof DomainError) deny(error.code);
    throw error;
  });
  const hash = await sessionHash(await ctx.auth.getUserIdentity());
  if (!hash || adult.authProvider !== "clerk") deny("call_device_unavailable");
  const [device, lock] = await Promise.all([
    trustedDeviceFor(ctx, hash, environment),
    activeLockFor(ctx, hash),
  ]);
  if (
    device?.status !== "active" ||
    device.adultUserId !== adult._id ||
    (lock && (lock.callId !== callId || lock.deviceId !== device._id || lock.userId !== adult._id))
  ) {
    deny("call_device_unavailable");
  }
  return { adult, device };
}

function handoffFence(
  ctx: MutationCtx,
  sessionHash: string,
  { callId, requestId }: HandoffRequest,
) {
  return ctx.db
    .query("childModeHandoffFences")
    .withIndex("by_session_call_request", (q) =>
      q.eq("sessionHash", sessionHash).eq("callId", callId).eq("requestId", requestId),
    )
    .unique();
}

export async function commitChildModeHandoff(
  ctx: MutationCtx,
  args: HandoffRequest & { deviceId: Id<"trustedDevices">; handedOffAt: number },
) {
  const sessionHash = await requireChildModeSession(ctx);
  if (await handoffFence(ctx, sessionHash, args)) deny("child_mode_handoff_cancelled");
  const [lock, device, call] = await Promise.all([
    activeLockFor(ctx, sessionHash),
    ctx.db.get(args.deviceId),
    ctx.db.get(args.callId),
  ]);
  if (lock) deny("child_mode_locked");
  const identity = await ctx.auth.getUserIdentity();
  const user = device && (await ctx.db.get(device.adultUserId));
  if (
    device?.status !== "active" ||
    device.sessionBindingHash !== sessionHash ||
    !call ||
    call.environment !== device.environment ||
    call.recipientDeviceId !== device._id ||
    call.recipientAdultId !== device.adultUserId ||
    !user ||
    user.authProvider !== "clerk" ||
    user.authSubject !== identity?.subject
  ) {
    deny("child_mode_session_unavailable");
  }
  await ctx.db.insert("childModeLocks", { ...args, sessionHash, userId: user._id, revision: 1 });
}

/** A returned adult state must serialize ahead of any later commit for this exact request. */
export async function fencePendingChildModeHandoff(ctx: MutationCtx, args: HandoffRequest) {
  const sessionHash = await requireChildModeSession(ctx);
  if (await handoffFence(ctx, sessionHash, args)) return;

  const call = await ctx.db.get(args.callId);
  // A deleted call cannot be recreated with its original Convex ID.
  if (!call) return;
  const { device } = await requireChapterActingDevice(ctx, call.environment, call._id);
  if (call.recipientAdultId !== device.adultUserId || call.recipientDeviceId !== device._id) {
    deny("child_mode_unavailable");
  }
  await ctx.db.insert("childModeHandoffFences", { ...args, sessionHash });
}

export async function requireLockedCall(ctx: Context, callId: CallId) {
  const lock = await readActiveChildModeLock(ctx);
  if (!lock || lock.callId !== callId) deny("child_mode_unavailable");
  return lock;
}
