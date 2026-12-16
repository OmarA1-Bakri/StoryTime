import { ConvexError, type Infer, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { deviceSummary, replaceDevicePushReference, requireBoundAdultDevice } from "./devices";
import { DomainError } from "./errors";

export const callPushEnvironment = v.union(v.literal("development"), v.literal("test"));
export const sealedCallPushDestination = v.object({
  schemaVersion: v.literal(1),
  tokenDigest: v.string(),
  nonce: v.string(),
  ciphertext: v.string(),
});

type Environment = Infer<typeof callPushEnvironment>;
type Context = QueryCtx | MutationCtx;
type Destination = Infer<typeof sealedCallPushDestination>;
export type RegistrationTarget = {
  environment: Environment;
  deviceId: Id<"trustedDevices">;
  expectedVersion: number;
};
export type PrivateTarget = { environment: Environment; pushTokenRef: string };
type DestinationBinding = PrivateTarget & Pick<RegistrationTarget, "deviceId">;
export type SealedRegistration = Pick<PrivateTarget, "pushTokenRef"> & { destination: Destination };

const expoTokenPattern = /^(?:Expo|Exponent)PushToken\[([A-Za-z0-9_-]{1,128})\]$/;
const referencePattern = /^pushref_[a-f0-9]{32}$/;
const encoder = new TextEncoder();

function deny(code: string): never {
  throw new ConvexError({ code });
}

function registrationEnabled(environment: Environment) {
  return (
    (environment === "development" || environment === "test") && process.env.APP_ENV === environment
  );
}

function toHex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(value: string) {
  return Uint8Array.from(value.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

async function deriveKey(
  purpose: string,
  algorithm: AesKeyGenParams | HmacImportParams,
  usages: KeyUsage[],
) {
  const secret = process.env.CALL_PUSH_REGISTRATION_KEY;
  if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) deny("call_push_unavailable");
  const key = await crypto.subtle.importKey("raw", fromHex(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("StoryTime call push registration v1"),
      info: encoder.encode(purpose),
    },
    key,
    algorithm,
    false,
    usages,
  );
}

function encryptionKey(usage: "encrypt" | "decrypt") {
  return deriveKey("destination", { name: "AES-GCM", length: 256 }, [usage]);
}

function bindingBytes({ environment, deviceId, pushTokenRef }: DestinationBinding, digest: string) {
  return encoder.encode(JSON.stringify([1, environment, deviceId, pushTokenRef, digest]));
}

export async function sealRegistration(
  target: RegistrationTarget,
  token: string,
): Promise<SealedRegistration> {
  const handle = expoTokenPattern.exec(token)?.[1];
  if (!handle) deny("call_push_token_invalid");
  try {
    const digestKey = await deriveKey("deduplication", { name: "HMAC", hash: "SHA-256" }, ["sign"]);
    // Expo and Exponent prefixes can represent the same destination handle.
    const tokenDigest = toHex(
      new Uint8Array(await crypto.subtle.sign("HMAC", digestKey, encoder.encode(handle))),
    );
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const pushTokenRef = `pushref_${toHex(crypto.getRandomValues(new Uint8Array(16)))}`;
    const encrypted = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: bindingBytes({ ...target, pushTokenRef }, tokenDigest),
      },
      await encryptionKey("encrypt"),
      encoder.encode(token),
    );
    return {
      pushTokenRef,
      destination: {
        schemaVersion: 1,
        tokenDigest,
        nonce: toHex(nonce),
        ciphertext: toHex(new Uint8Array(encrypted)),
      },
    };
  } catch {
    deny("call_push_unavailable");
  }
}

export async function openDestination(binding: DestinationBinding, destination: Destination) {
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromHex(destination.nonce),
        additionalData: bindingBytes(binding, destination.tokenDigest),
      },
      await encryptionKey("decrypt"),
      fromHex(destination.ciphertext),
    );
    const token = new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
    if (expoTokenPattern.test(token)) return { environment: binding.environment, token };
  } catch {
    deny("call_push_unavailable");
  }
  deny("call_push_unavailable");
}

async function requireNativeBinding(ctx: Context, args: RegistrationTarget) {
  if (!registrationEnabled(args.environment)) deny("device_environment_mismatch");
  const device = await requireBoundAdultDevice(ctx, args).catch((error: unknown) => {
    if (error instanceof DomainError) deny(error.code);
    throw error;
  });
  if (device.platform === "web") deny("call_push_native_device_required");
  return device;
}

export async function authorizeRegistration(ctx: QueryCtx, args: RegistrationTarget) {
  await requireNativeBinding(ctx, args);
  return null;
}

export async function commitRegistration(
  ctx: MutationCtx,
  args: RegistrationTarget & { sealed: SealedRegistration | null },
) {
  // Recheck auth, child mode and binding within the same transaction as the swap.
  const device = await requireNativeBinding(ctx, args);
  const { sealed, expectedVersion } = args;
  const unchanged = sealed
    ? device.pushTokenRef !== undefined &&
      device.callPushDestination?.tokenDigest === sealed.destination.tokenDigest
    : device.pushTokenRef === undefined && device.callPushDestination === undefined;
  if (
    unchanged &&
    (device.version === expectedVersion ||
      (device.lastCallPushRegistrationVersion === device.version &&
        expectedVersion === device.version - 1))
  ) {
    return deviceSummary(device);
  }
  if (device.version !== expectedVersion) deny("device_version_conflict");

  if (sealed) {
    const { pushTokenRef, destination } = sealed;
    const duplicate = await ctx.db
      .query("trustedDevices")
      .withIndex("by_call_push_digest", (q) =>
        q.eq("callPushDestination.tokenDigest", destination.tokenDigest),
      )
      .first();
    if (duplicate && duplicate._id !== device._id) deny("call_push_token_conflict");
    const collision = await ctx.db
      .query("trustedDevices")
      .withIndex("by_environment_push_ref", (q) =>
        q.eq("environment", args.environment).eq("pushTokenRef", pushTokenRef),
      )
      .first();
    if (collision) deny("device_push_reference_conflict");
  }

  return replaceDevicePushReference(ctx, device, sealed?.pushTokenRef, sealed?.destination, true);
}

async function currentDestination(ctx: Context, { environment, pushTokenRef }: PrivateTarget) {
  if (!registrationEnabled(environment) || !referencePattern.test(pushTokenRef)) return null;
  const rows = await ctx.db
    .query("trustedDevices")
    .withIndex("by_environment_push_ref", (q) =>
      q.eq("environment", environment).eq("pushTokenRef", pushTokenRef),
    )
    .take(2);
  const device = rows[0];
  if (
    rows.length !== 1 ||
    device.status !== "active" ||
    device.platform === "web" ||
    !device.callPushDestination
  ) {
    return null;
  }
  return { device, destination: device.callPushDestination };
}

export async function readCurrentDestination(ctx: QueryCtx, target: PrivateTarget) {
  const current = await currentDestination(ctx, target);
  if (!current) return null;
  const { device, destination } = current;
  const adult = await ctx.db.get(device.adultUserId);
  if (
    adult?.status !== "active" ||
    adult.authProvider !== "clerk" ||
    adult.identityStatus === "disabled" ||
    adult.identityStatus === "deleted"
  ) {
    return null;
  }
  const lock = await ctx.db
    .query("childModeLocks")
    .withIndex("by_session_release", (q) =>
      q.eq("sessionHash", device.sessionBindingHash).eq("releasedAt", undefined),
    )
    .first();
  return lock ? null : { deviceId: device._id, destination };
}

export async function compareClearDestination(ctx: MutationCtx, target: PrivateTarget) {
  const current = await currentDestination(ctx, target);
  if (!current) return false;
  await replaceDevicePushReference(ctx, current.device, undefined, undefined);
  return true;
}
