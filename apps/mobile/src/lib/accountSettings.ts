import { chapterVaultStorageSchema } from "@storytime/validators/src/chapterVault";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference, type PaginationOptions } from "convex/server";
import { ConvexError, type GenericId } from "convex/values";
import { z } from "zod";
import { isExpoCallPushToken } from "./callPushRegistration";
import { callNotificationEnvironment } from "./callNotificationResponse";
import type { CallPlatform } from "./foregroundCalls";
import type { FamilyId } from "./profileSetup";

const environmentSchema = z.enum(["development", "test", "preview", "production"]);
type Environment = z.infer<typeof environmentSchema>;
type EnvironmentArgs = { environment: Environment };

export function settingsEnvironment(value: string | undefined) {
  const parsed = environmentSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const count = z.number().int().nonnegative().safe();
const timestamp = count.max(8_640_000_000_000_000);
const opaqueId = z.string().min(1);
const version = count;
const familySchema = z.object({ _id: opaqueId.transform((id) => id as FamilyId) });
const creditsSchema = z
  .object({
    source: z.enum(["beta", "legacy"]),
    available: count,
    expiresAt: timestamp.nullable(),
  })
  .strict()
  .nullable();
const preferenceSchema = z.object({ version, storyReminders: z.boolean() }).strict();
const deviceSchema = z
  .object({
    deviceId: opaqueId.transform((id) => id as GenericId<"trustedDevices">),
    platform: z.enum(["web", "ios", "android"]),
    status: z.enum(["active", "revoked"]),
    version: version.positive(),
    hasPushReference: z.boolean(),
    createdAt: timestamp,
    lastSeenAt: timestamp,
    revokedAt: timestamp.nullable(),
  })
  .strict();
const pageSchema = z.object({
  page: z.array(deviceSchema).max(12),
  isDone: z.boolean(),
  continueCursor: z.string(),
});
export type Device = z.infer<typeof deviceSchema>;
export type DevicePage = z.infer<typeof pageSchema>;
export type Preference = z.infer<typeof preferenceSchema>;

const listFamilies = makeFunctionReference<"query", Record<string, never>, unknown>(
  "families:listMine",
);
const credits = makeFunctionReference<"query", { familyId: FamilyId }, unknown>(
  "accountSettings:credits",
);
const storage = makeFunctionReference<"query", { familyId: FamilyId }, unknown>(
  "chapterVault:storage",
);
const notifications = makeFunctionReference<"query", EnvironmentArgs, unknown>(
  "accountSettings:notifications",
);
const updateNotifications = makeFunctionReference<
  "mutation",
  EnvironmentArgs & { expectedVersion: number; storyReminders: boolean },
  unknown
>("accountSettings:updateNotifications");
const listDevices = makeFunctionReference<
  "query",
  EnvironmentArgs & { paginationOpts: PaginationOptions },
  unknown
>("devices:list");
const registerDevice = makeFunctionReference<
  "mutation",
  EnvironmentArgs & { platform: CallPlatform },
  unknown
>("devices:register");
const revokeDevice = makeFunctionReference<
  "mutation",
  EnvironmentArgs & { deviceId: Device["deviceId"]; expectedVersion: number },
  unknown
>("devices:revoke");
const updateCallPush = makeFunctionReference<
  "action",
  {
    environment: "development" | "test";
    deviceId: Device["deviceId"];
    expectedVersion: number;
    expoPushToken: string | null;
  },
  unknown
>("callPushRegistration:update");

type Client = Pick<ConvexHttpClient, "query" | "mutation"> &
  Partial<Pick<ConvexHttpClient, "action">>;
export function settingsApi(
  client: Client,
  configuration: { environment: Environment; platform: CallPlatform },
) {
  const { environment } = configuration;
  const register = async () => {
    const device = deviceSchema.parse(await client.mutation(registerDevice, configuration));
    if (device.status !== "active" || device.platform !== configuration.platform) {
      throw new ConvexError({ code: "device_unavailable" });
    }
    return device;
  };
  return {
    async families() {
      await register();
      return familySchema.array().parse(await client.query(listFamilies, {}));
    },
    async credits(familyId: FamilyId) {
      await register();
      return creditsSchema.parse(await client.query(credits, { familyId }));
    },
    async storage(familyId: FamilyId) {
      await register();
      return chapterVaultStorageSchema.parse(await client.query(storage, { familyId }));
    },
    async notifications() {
      return preferenceSchema.parse(await client.query(notifications, { environment }));
    },
    async updateNotifications(current: Preference, storyReminders: boolean) {
      const saved = preferenceSchema.parse(
        await client.mutation(updateNotifications, {
          environment,
          expectedVersion: current.version,
          storyReminders,
        }),
      );
      if (saved.storyReminders !== storyReminders || saved.version !== current.version + 1) {
        throw new Error("Unconfirmed preference");
      }
      return saved;
    },
    register,
    async updateCallPush(device: Device, expoPushToken: string | null) {
      const pushEnvironment = callNotificationEnvironment(environment);
      if (
        !pushEnvironment ||
        device.platform !== configuration.platform ||
        device.status !== "active"
      ) {
        throw new ConvexError({ code: "device_unavailable" });
      }
      if (!client.action || (expoPushToken !== null && !isExpoCallPushToken(expoPushToken))) {
        throw new Error("Call notification registration unavailable");
      }
      const enabled = expoPushToken !== null;
      const saved = deviceSchema.parse(
        await client.action(updateCallPush, {
          environment: pushEnvironment,
          deviceId: device.deviceId,
          expectedVersion: device.version,
          expoPushToken,
        }),
      );
      const changesPreference = enabled !== device.hasPushReference;
      if (
        saved.deviceId !== device.deviceId ||
        saved.platform !== device.platform ||
        saved.status !== "active" ||
        saved.revokedAt !== null ||
        saved.hasPushReference !== enabled ||
        (saved.version !== device.version + 1 &&
          (changesPreference || saved.version !== device.version))
      ) {
        throw new Error("Unconfirmed call notification registration");
      }
      return saved;
    },
    async devices(cursor: string | null, activeDeviceId: Device["deviceId"]) {
      const page = pageSchema.parse(
        await client.query(listDevices, { environment, paginationOpts: { cursor, numItems: 12 } }),
      );
      if (!page.isDone && (!page.continueCursor || page.continueCursor === cursor)) {
        throw new Error("Invalid device cursor");
      }
      return { ...page, activeDeviceId };
    },
    async revoke(device: Device) {
      const result = deviceSchema.parse(
        await client.mutation(revokeDevice, {
          environment,
          deviceId: device.deviceId,
          expectedVersion: device.version,
        }),
      );
      if (
        result.deviceId !== device.deviceId ||
        result.status !== "revoked" ||
        result.version !== device.version + 1
      ) {
        throw new Error("Unconfirmed revocation");
      }
      return result;
    },
  };
}

export type SettingsApi = ReturnType<typeof settingsApi>;
export type SettingsResult<T> =
  { kind: "ready"; value: T } | { kind: "error" | "denied" | "stale" | "inactive" | "busy" };

function failure(error: unknown): "denied" | "stale" | "error" {
  if (error instanceof ConvexError && error.data && typeof error.data === "object") {
    const code = "code" in error.data ? error.data.code : undefined;
    switch (code) {
      case "device_version_conflict":
      case "notification_version_conflict":
        return "stale";
      case "account_settings_owner_required":
      case "notification_environment_mismatch":
      case "vault_access_denied":
      case "device_environment_mismatch":
      case "device_session_required":
      case "device_binding_conflict":
      case "device_unavailable":
      case "device_revoked":
      case "call_push_native_device_required":
      case "child_mode_locked":
      case "authentication_required":
      case "adult_not_registered":
        return "denied";
    }
  }
  return "error";
}

export function settingsAccess({
  loaded,
  signedIn,
  childLocked,
  userId,
  sessionId,
  session,
}: {
  loaded: boolean;
  signedIn: boolean | undefined;
  childLocked: boolean;
  userId: string | null | undefined;
  sessionId: string | null | undefined;
  session: { userId: string; sessionId: string } | null;
}) {
  if (childLocked) return "locked";
  if (!loaded) return "checking";
  if (!signedIn) return "denied";
  return userId && sessionId && session?.userId === userId && session.sessionId === sessionId
    ? "ready"
    : "checking";
}

// Each focus has a separate request scope. Results are usable only while that same adult session
// owns the screen, and token acquisition may finish after that ownership has ended.
export function createSettingsScope() {
  const controller = new AbortController();
  let changing = false;

  async function run<T>(
    send: (signal: AbortSignal) => Promise<T>,
    command = false,
  ): Promise<SettingsResult<T>> {
    const { signal } = controller;
    if (signal.aborted) return { kind: "inactive" };
    if (command && changing) return { kind: "busy" };
    if (command) changing = true;
    try {
      const value = await send(signal);
      return signal.aborted ? { kind: "inactive" } : { kind: "ready", value };
    } catch (error) {
      return { kind: signal.aborted ? "inactive" : failure(error) };
    } finally {
      if (command) changing = false;
    }
  }

  return { run, close: () => controller.abort() };
}

export async function withSettingsApi<T>(
  url: string,
  configuration: { environment: Environment; platform: CallPlatform },
  getToken: () => Promise<string | null>,
  signal: AbortSignal,
  read: (api: SettingsApi) => Promise<T>,
): Promise<T> {
  const request = new AbortController();
  let rejectAborted: (() => void) | undefined;
  const abort = () => {
    request.abort();
    rejectAborted?.();
  };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener("abort", abort);
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        rejectAborted = () => reject(new Error("Settings request interrupted"));
        timeout = setTimeout(abort, 12_000);
      }),
      (async () => {
        if (signal.aborted) throw new Error("Settings closed");
        const token = await getToken();
        if (signal.aborted || request.signal.aborted) throw new Error("Settings closed");
        if (!token) throw new ConvexError({ code: "authentication_required" });
        const client = new ConvexHttpClient(url, {
          auth: token,
          logger: false,
          fetch: (input, init) => {
            if (request.signal.aborted) return Promise.reject(new Error("Settings closed"));
            return fetch(input, { ...init, signal: request.signal, cache: "no-store" });
          },
        });
        return read(settingsApi(client, configuration));
      })(),
    ]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}
