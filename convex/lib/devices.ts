import type { PaginationOptions } from "convex/server";
import { makeFunctionReference } from "convex/server";
import { ConvexError, type Infer, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAuthenticatedUser } from "../guards";
import { adultBetaActorAllowed } from "./adultBeta";

export const deviceEnvironment = v.union(
  v.literal("development"),
  v.literal("test"),
  v.literal("preview"),
  v.literal("production"),
);
export const devicePlatform = v.union(v.literal("web"), v.literal("ios"), v.literal("android"));

type Device = Doc<"trustedDevices">;
type EnvironmentArgs = { environment: Infer<typeof deviceEnvironment> };
type VersionArgs = EnvironmentArgs & { expectedVersion: number };
type TargetArgs = VersionArgs & { deviceId: Id<"trustedDevices"> };
const enqueueDeviceLossShutdown = makeFunctionReference<
  "mutation",
  { deviceId: Id<"trustedDevices"> }
>("chapterShutdown:enqueueDeviceLoss");
type DeviceError =
  | "device_access_denied"
  | "device_environment_mismatch"
  | "device_session_required"
  | "device_binding_conflict"
  | "device_unavailable"
  | "device_revoked"
  | "device_version_conflict"
  | "device_page_invalid"
  | "device_push_reference_invalid"
  | "device_push_reference_conflict";

function deny(code: DeviceError): never {
  throw new ConvexError({ code });
}

async function resolveBinding(ctx: QueryCtx | MutationCtx, { environment }: EnvironmentArgs) {
  const adult = await requireAuthenticatedUser(ctx);
  if (process.env.APP_ENV !== environment) deny("device_environment_mismatch");

  // Convex supplies sid from the verified Clerk JWT. Never accept an installation or session ID
  // from mutation arguments, and persist only a hash of the issuer-scoped claim.
  const identity = await ctx.auth.getUserIdentity();
  if (
    adult.authProvider !== "clerk" ||
    !identity ||
    typeof identity.sid !== "string" ||
    !/^sess_[A-Za-z0-9]{1,128}$/.test(identity.sid)
  ) {
    deny("device_session_required");
  }
  const bytes = new TextEncoder().encode(JSON.stringify([identity.issuer, identity.sid]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const sessionBindingHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );

  const rows = await ctx.db
    .query("trustedDevices")
    .withIndex("by_environment_binding", (q) =>
      q.eq("environment", environment).eq("sessionBindingHash", sessionBindingHash),
    )
    .take(2);
  const device = rows[0];
  if (rows.length > 1 || (device && device.adultUserId !== adult._id)) {
    deny("device_binding_conflict");
  }
  return { adultUserId: adult._id, environment, sessionBindingHash, device };
}

function requireActiveDevice(device: Device | undefined) {
  if (!device) deny("device_unavailable");
  if (device.status === "revoked") deny("device_revoked");
  return device;
}

function requireVersion(device: Device, expectedVersion: number) {
  if (device.version !== expectedVersion) deny("device_version_conflict");
}

export function deviceSummary(device: Omit<Device, "_creationTime">) {
  return {
    deviceId: device._id,
    platform: device.platform,
    status: device.status,
    version: device.version,
    hasPushReference: device.pushTokenRef !== undefined,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    revokedAt: device.revokedAt ?? null,
  };
}

export async function requireBoundAdultDevice(ctx: QueryCtx | MutationCtx, args: TargetArgs) {
  const binding = await resolveBinding(ctx, args);
  const device = requireActiveDevice(binding.device);
  if (args.deviceId !== device._id) deny("device_unavailable");
  return device;
}

export async function getCurrentAdultDevice(ctx: QueryCtx, args: EnvironmentArgs) {
  const { device } = await resolveBinding(ctx, args);
  return device?.status === "active" ? deviceSummary(device) : null;
}

async function auditDevice(
  ctx: MutationCtx,
  device: Pick<Device, "adultUserId" | "_id">,
  action: "device.registered" | "device.push_reference_changed" | "device.revoked",
  timestamp: number,
) {
  await ctx.db.insert("auditLogs", {
    actorUserId: device.adultUserId,
    action,
    targetType: "trusted_device",
    targetId: device._id,
    createdAt: timestamp,
  });
}

export async function registerAdultDevice(
  ctx: MutationCtx,
  args: EnvironmentArgs & { platform: Infer<typeof devicePlatform> },
) {
  const { adultUserId, environment, sessionBindingHash, device } = await resolveBinding(ctx, args);
  if (
    (environment === "development" || environment === "test") &&
    !(await adultBetaActorAllowed(ctx, adultUserId))
  ) {
    deny("device_access_denied");
  }
  if (device) {
    requireActiveDevice(device);
    if (device.platform !== args.platform) deny("device_binding_conflict");
    return deviceSummary(device);
  }

  const timestamp = Date.now();
  const record = {
    adultUserId,
    environment,
    sessionBindingHash,
    platform: args.platform,
    status: "active",
    schemaVersion: 1,
    version: 1,
    lastSeenVersion: 1,
    createdAt: timestamp,
    lastSeenAt: timestamp,
  } as const;
  const deviceId = await ctx.db.insert("trustedDevices", record);
  const registered = { ...record, _id: deviceId };
  await auditDevice(ctx, registered, "device.registered", timestamp);
  return deviceSummary(registered);
}

export async function listAdultDevices(
  ctx: QueryCtx,
  args: EnvironmentArgs & { paginationOpts: PaginationOptions },
) {
  const { adultUserId, environment, device } = await resolveBinding(ctx, args);
  requireActiveDevice(device);
  const { numItems } = args.paginationOpts;
  if (!Number.isSafeInteger(numItems) || numItems < 1 || numItems > 50) {
    deny("device_page_invalid");
  }
  const result = await ctx.db
    .query("trustedDevices")
    .withIndex("by_adult_environment", (q) =>
      q.eq("adultUserId", adultUserId).eq("environment", environment),
    )
    .order("desc")
    .paginate(args.paginationOpts);
  return { ...result, page: result.page.map(deviceSummary) };
}

export async function updateDeviceLastSeen(ctx: MutationCtx, args: VersionArgs) {
  const binding = await resolveBinding(ctx, args);
  const device = requireActiveDevice(binding.device);
  if (
    device.lastSeenVersion > 1 &&
    device.lastSeenVersion === device.version &&
    args.expectedVersion === device.version - 1
  ) {
    return deviceSummary(device);
  }
  requireVersion(device, args.expectedVersion);
  const version = device.version + 1;
  const update = {
    lastSeenAt: Math.max(Date.now(), device.lastSeenAt),
    lastSeenVersion: version,
    version,
  };
  await ctx.db.patch(device._id, update);
  return deviceSummary({ ...device, ...update });
}

export async function revokeAdultDevice(ctx: MutationCtx, args: TargetArgs) {
  const binding = await resolveBinding(ctx, args);
  const device = await ctx.db.get(args.deviceId);
  if (
    !device ||
    device.adultUserId !== binding.adultUserId ||
    device.environment !== binding.environment
  ) {
    deny("device_unavailable");
  }
  if (binding.device?._id !== device._id || device.status !== "revoked") {
    requireActiveDevice(binding.device);
  }
  if (device.status === "revoked" && args.expectedVersion === device.version - 1) {
    return deviceSummary(device);
  }
  requireActiveDevice(device);
  requireVersion(device, args.expectedVersion);

  const timestamp = Math.max(Date.now(), device.lastSeenAt);
  const update = {
    status: "revoked",
    revokedAt: timestamp,
    pushTokenRef: undefined,
    callPushDestination: undefined,
    lastCallPushRegistrationVersion: undefined,
    version: device.version + 1,
  } as const;
  await ctx.db.patch(device._id, update);
  await auditDevice(ctx, device, "device.revoked", timestamp);
  // A bound-device loss blocks chapter access as soon as this revocation commits (every chapter
  // read re-resolves the trusted device). The durable teardown job is scheduled in this same
  // transaction; the scheduled mutation transitions only open calls bound to this device and the
  // recovery cron repairs a missed invocation.
  await ctx.scheduler?.runAt(Date.now(), enqueueDeviceLossShutdown, { deviceId: device._id });
  return deviceSummary({ ...device, ...update });
}

export async function replaceDevicePushReference(
  ctx: MutationCtx,
  device: Device,
  pushTokenRef: string | undefined,
  callPushDestination: Device["callPushDestination"],
  registeredByClient = false,
) {
  const version = device.version + 1;
  const update = {
    pushTokenRef,
    callPushDestination,
    lastCallPushRegistrationVersion: registeredByClient ? version : undefined,
    version,
  };
  await ctx.db.patch(device._id, update);
  await auditDevice(ctx, device, "device.push_reference_changed", Date.now());
  return deviceSummary({ ...device, ...update });
}

export async function setDevicePushReference(
  ctx: MutationCtx,
  args: TargetArgs & { pushTokenRef: string | null },
) {
  const device = await requireBoundAdultDevice(ctx, args);
  // The internal push adapter supplies its own opaque reference, never a provider token.
  const pushTokenRef = args.pushTokenRef ?? undefined;
  if (pushTokenRef !== undefined && !/^pushref_[a-f0-9]{32}$/.test(pushTokenRef)) {
    deny("device_push_reference_invalid");
  }

  if (
    pushTokenRef === device.pushTokenRef &&
    (args.expectedVersion === device.version ||
      (device.lastSeenVersion < device.version && args.expectedVersion === device.version - 1))
  ) {
    return deviceSummary(device);
  }
  requireVersion(device, args.expectedVersion);
  if (pushTokenRef) {
    const existing = await ctx.db
      .query("trustedDevices")
      .withIndex("by_environment_push_ref", (q) =>
        q.eq("environment", device.environment).eq("pushTokenRef", pushTokenRef),
      )
      .first();
    if (existing) deny("device_push_reference_conflict");
  }

  return replaceDevicePushReference(ctx, device, pushTokenRef, undefined);
}
