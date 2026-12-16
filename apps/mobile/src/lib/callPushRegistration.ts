export type CallPushPermission = "allowed" | "ask" | "denied";
export type CallPushIntent = "refresh" | "enable";

// Unchanneled Expo messages use this Android channel in the installed Expo Notifications SDK.
export const callPushChannelId = "expo_notifications_fallback_notification_channel";

const projectIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function expoCallPushProjectId(buildProjectId: unknown, manifestProjectId: unknown) {
  const candidate = buildProjectId ?? manifestProjectId;
  return typeof candidate === "string" && projectIdPattern.test(candidate) ? candidate : null;
}

export function isExpoCallPushToken(token: unknown): token is string {
  return (
    typeof token === "string" && /^(?:Expo|Exponent)PushToken\[[a-zA-Z0-9_-]{1,128}\]$/.test(token)
  );
}

export async function prepareCallPush({
  intent,
  optedIn,
  isCurrent,
  readPermission,
  prepareChannel,
  askPermission,
  getExpoToken,
}: {
  intent: CallPushIntent;
  optedIn: boolean;
  isCurrent: () => boolean;
  readPermission: () => Promise<CallPushPermission>;
  prepareChannel: () => Promise<void>;
  askPermission: () => Promise<void>;
  getExpoToken: () => Promise<unknown>;
}) {
  const shouldRegister = intent === "enable" || optedIn;
  if (!isCurrent()) return { kind: "inactive" } as const;
  let permission = await readPermission();
  if (!isCurrent()) return { kind: "inactive" } as const;
  if (
    !shouldRegister ||
    permission === "denied" ||
    (intent === "refresh" && permission === "ask")
  ) {
    return { kind: "permission", permission } as const;
  }

  await prepareChannel();
  if (!isCurrent()) return { kind: "inactive" } as const;
  permission = await readPermission();
  if (!isCurrent()) return { kind: "inactive" } as const;
  if (permission === "ask" && intent === "enable") {
    await askPermission();
    if (!isCurrent()) return { kind: "inactive" } as const;
    permission = await readPermission();
    if (!isCurrent()) return { kind: "inactive" } as const;
  }
  if (permission !== "allowed") return { kind: "permission", permission } as const;

  const token = await getExpoToken();
  if (!isCurrent()) return { kind: "inactive" } as const;
  if (!isExpoCallPushToken(token)) throw new Error("Invalid Expo notification token");
  return { kind: "token", token } as const;
}
