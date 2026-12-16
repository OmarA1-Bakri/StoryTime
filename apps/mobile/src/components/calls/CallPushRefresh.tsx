import Constants, { ExecutionEnvironment } from "expo-constants";
import * as Notifications from "expo-notifications";
import { createContext, useLayoutEffect, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { makeFunctionReference } from "convex/server";
import type { ConvexHttpClient } from "convex/browser";
import { z } from "zod";
import { settingsApi, type Device } from "../../lib/accountSettings";
import {
  callPushChannelId,
  expoCallPushProjectId,
  type CallPushPermission,
} from "../../lib/callPushRegistration";
import { createCallPushRefresh, type createCallPushSerial } from "../../lib/callPushRefresh";

type NativePlatform = "ios" | "android";
type Environment = "development" | "test";
type Current = () => boolean;
const deviceQuery = makeFunctionReference<"query", { environment: Environment }, unknown>(
  "devices:current",
);
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
const deviceSummary = z
  .object({
    deviceId: z
      .string()
      .min(1)
      .transform((id) => id as Device["deviceId"]),
    platform: z.enum(["ios", "android", "web"]),
    status: z.literal("active"),
    version: z.number().int().positive().safe(),
    hasPushReference: z.boolean(),
    createdAt: timestamp,
    lastSeenAt: timestamp,
    revokedAt: z.null(),
  })
  .strict()
  .nullable();

export const CallPushContext = createContext<ReturnType<
  typeof createCallPushRefresh<Notifications.DevicePushToken>
> | null>(null);

async function readPermission(platform: NativePlatform): Promise<CallPushPermission> {
  const permission = await Notifications.getPermissionsAsync();
  if (!permission.granted) {
    return permission.status !== "denied" && permission.canAskAgain ? "ask" : "denied";
  }
  if (platform === "ios" && permission.ios) {
    const { status, allowsAlert } = permission.ios;
    if (status !== Notifications.IosAuthorizationStatus.AUTHORIZED || allowsAlert === false) {
      return "denied";
    }
  }
  if (platform === "android") {
    const channel = await Notifications.getNotificationChannelAsync(callPushChannelId);
    if (channel?.importance === Notifications.AndroidImportance.NONE) return "denied";
  }
  return "allowed";
}

async function prepareChannel(platform: NativePlatform) {
  if (platform !== "android") return;
  await Notifications.setNotificationChannelAsync(callPushChannelId, {
    name: "Incoming calls",
    importance: Notifications.AndroidImportance.HIGH,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
    showBadge: false,
  });
}

async function readExpoToken(projectId: string, devicePushToken?: Notifications.DevicePushToken) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const token = await Promise.race([
      Notifications.getExpoPushTokenAsync({
        projectId,
        devicePushToken,
        // The explicit standard endpoint keeps the SDK's persisted auto-registration off.
        url: "https://exp.host/--/api/v2/push/getExpoPushToken",
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Expo notification registration timed out")),
          12_000,
        );
      }),
    ]);
    return token.type === "expo" ? token.data : null;
  } finally {
    clearTimeout(timeout);
  }
}

export function CallPushRefresh({
  enabled,
  environment,
  platform,
  isAdult,
  withClient,
  serialize,
  children,
}: {
  enabled: boolean;
  environment: Environment;
  platform: NativePlatform;
  isAdult: Current;
  withClient: <T>(
    current: Current,
    run: (client: ConvexHttpClient, canSend: Current) => Promise<T>,
  ) => Promise<T | null>;
  serialize: ReturnType<typeof createCallPushSerial>;
  children: ReactNode;
}) {
  const [owner] = useState(() => {
    const projectId =
      Constants.executionEnvironment === ExecutionEnvironment.StoreClient
        ? null
        : expoCallPushProjectId(
            Constants.easConfig?.projectId,
            Constants.expoConfig?.extra?.eas?.projectId,
          );
    return createCallPushRefresh<Notifications.DevicePushToken>({
      platform,
      available: projectId !== null,
      active: () => isAdult() && AppState.currentState === "active",
      serialize,
      watchForeground(change) {
        const state = AppState.addEventListener("change", (next) => change(next === "active"));
        const blur = AppState.addEventListener("blur", () => change(false));
        const focus = AppState.addEventListener("focus", () =>
          change(AppState.currentState === "active"),
        );
        return () => {
          state.remove();
          blur.remove();
          focus.remove();
        };
      },
      watchRotation(rotate) {
        const subscription = Notifications.addPushTokenListener((token) => {
          if (token.type === platform) rotate(token);
        });
        return () => subscription.remove();
      },
      readDevice: (current) =>
        withClient(current, async (client) =>
          deviceSummary.parse(await client.query(deviceQuery, { environment })),
        ),
      update: ({ intent, device, token }, current) =>
        withClient(current, async (client, canSend) => {
          const api = settingsApi(client, { environment, platform });
          if (intent === "disable") {
            if (!canSend()) return null;
            return { kind: "saved", device: await api.updateCallPush(device, null) };
          }
          const permission = await readPermission(platform);
          if (!canSend()) return null;
          if (permission !== "allowed") return { kind: "permission", permission };
          // Only explicit enable can arrive here without a device.
          const target = device ?? (await api.register());
          if (!canSend()) return null;
          if (!device) {
            const afterRegister = await readPermission(platform);
            if (!canSend()) return null;
            if (afterRegister !== "allowed")
              return { kind: "permission", permission: afterRegister };
          }
          return { kind: "saved", device: await api.updateCallPush(target, token) };
        }),
      readPermission: () => readPermission(platform),
      prepareChannel: () => prepareChannel(platform),
      askPermission: async () => {
        await Notifications.requestPermissionsAsync({
          ios: { allowAlert: true, allowSound: true },
        });
      },
      getExpoToken: (token) =>
        projectId ? readExpoToken(projectId, token) : Promise.resolve(null),
    });
  });
  useLayoutEffect(() => (enabled ? owner.mount() : undefined), [enabled, owner]);
  return <CallPushContext.Provider value={owner}>{children}</CallPushContext.Provider>;
}
