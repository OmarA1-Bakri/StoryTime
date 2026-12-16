"use server";

import { auth } from "@clerk/nextjs/server";
import { childModeStateSchema } from "@storytime/validators";
import { chapterVaultStorageSchema } from "@storytime/validators/src/chapterVault";
import { cookies } from "next/headers";
import { z } from "zod";
import { callEnvironmentFrom } from "../calls/convex";
import {
  deviceSummarySchema,
  expectedVersionSchema,
  familySchema,
  opaqueIdSchema,
  sameSession,
} from "../calls/model";
import { handoffKey, parseHandoff } from "../child-mode/pending";
import {
  creditsSchema,
  cursorSchema,
  devicePageSchema,
  devicePageSize,
  notificationsSchema,
  unavailable,
  type Failure,
  type Result,
} from "./model";

const errorReasons = new Map<string, Failure>([
  ["authentication_required", "denied"],
  ["adult_not_registered", "denied"],
  ["child_mode_locked", "locked"],
  ["child_mode_session_unavailable", "denied"],
  ["device_environment_mismatch", "denied"],
  ["device_session_required", "denied"],
  ["device_binding_conflict", "denied"],
  ["device_unavailable", "denied"],
  ["device_revoked", "denied"],
  ["device_version_conflict", "stale"],
  ["notification_environment_mismatch", "denied"],
  ["notification_version_conflict", "stale"],
  ["account_settings_owner_required", "denied"],
  ["vault_access_denied", "denied"],
]);
class SettingsFailure extends Error {
  constructor(readonly reason: Failure) {
    super("Preferences request failed");
  }
}

async function connect(expectedSession: string) {
  const session = await auth();
  if (!session.userId || !sameSession(expectedSession, session.sessionId)) {
    throw new SettingsFailure("account_changed");
  }
  const jar = await cookies();
  if (parseHandoff(jar.get(handoffKey(expectedSession))?.value)) {
    throw new SettingsFailure("locked");
  }
  const environment = callEnvironmentFrom();
  const origin = new URL(process.env.NEXT_PUBLIC_CONVEX_URL ?? "");
  const local =
    origin.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) &&
    (environment === "test" || environment === "development");
  if ((!local && origin.protocol !== "https:") || origin.href !== origin.origin + "/") {
    throw new SettingsFailure("unavailable");
  }
  const audience = session.sessionClaims?.aud;
  const token = await (audience === "convex" ||
  (Array.isArray(audience) && audience.includes("convex"))
    ? session.getToken()
    : session.getToken({ template: "convex" }));
  if (!token) throw new SettingsFailure("denied");

  async function send<T>(
    kind: "query" | "mutation",
    path: string,
    args: Record<string, unknown>,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const response = await fetch(new URL("/api/" + kind, origin), {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 401 || response.status === 403) throw new SettingsFailure("denied");
    if (!response.ok && response.status !== 560) throw new SettingsFailure("unavailable");
    const envelope = z
      .object({ status: z.enum(["error", "success"]), value: z.unknown(), errorData: z.unknown() })
      .parse(await response.json());
    if (envelope.status === "error") {
      const detail = z.object({ code: z.string() }).safeParse(envelope.errorData);
      throw new SettingsFailure(
        (detail.success && errorReasons.get(detail.data.code)) || "unavailable",
      );
    }
    if (!response.ok) throw new SettingsFailure("unavailable");
    return schema.parse(envelope.value);
  }

  async function requireAdultMode() {
    const mode = await send("query", "childMode:state", {}, childModeStateSchema);
    if (mode.state !== "adult") throw new SettingsFailure("locked");
  }

  await requireAdultMode();
  return { environment, send, requireAdultMode };
}

async function result<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return error instanceof SettingsFailure ? { ok: false, reason: error.reason } : unavailable;
  }
}

type Connection = Awaited<ReturnType<typeof connect>>;

function readDevices({ environment, send }: Connection, cursor: string | null) {
  return send(
    "query",
    "devices:list",
    { environment, paginationOpts: { cursor, numItems: devicePageSize } },
    devicePageSchema,
  );
}

function readNotifications({ environment, send }: Connection) {
  return send("query", "accountSettings:notifications", { environment }, notificationsSchema);
}

export async function readPreferences(sessionId: string) {
  return result(async () => {
    const connection = await connect(sessionId);
    const [devices, notifications, families] = await Promise.all([
      result(() => readDevices(connection, null)),
      result(() => readNotifications(connection)),
      result(() => connection.send("query", "families:listMine", {}, z.array(familySchema))),
    ]);
    await connection.requireAdultMode();
    return { devices, notifications, families };
  });
}

export async function readPreferenceDevices(sessionId: string, cursor: string | null) {
  return result(async () =>
    readDevices(await connect(sessionId), cursorSchema.nullable().parse(cursor)),
  );
}

export async function readPreferenceNotifications(sessionId: string) {
  return result(async () => readNotifications(await connect(sessionId)));
}

export async function readFamilyLimits(sessionId: string, familyId: string) {
  return result(async () => {
    const args = { familyId: opaqueIdSchema.parse(familyId) };
    const { environment, send, requireAdultMode } = await connect(sessionId);
    if (environment !== "development" && environment !== "test") {
      const unsupported = { ok: false, reason: "unsupported" } as const;
      return { credits: unsupported, storage: unsupported };
    }
    const [credits, storage] = await Promise.all([
      result(() => send("query", "accountSettings:credits", args, creditsSchema)),
      result(() => send("query", "chapterVault:storage", args, chapterVaultStorageSchema)),
    ]);
    await requireAdultMode();
    return { credits, storage };
  });
}

export async function revokePreferenceDevice(sessionId: string, input: unknown) {
  return result(async () => {
    const command = z
      .object({ deviceId: opaqueIdSchema, expectedVersion: expectedVersionSchema })
      .strict()
      .parse(input);
    const { environment, send } = await connect(sessionId);
    const revoked = await send(
      "mutation",
      "devices:revoke",
      { ...command, environment },
      deviceSummarySchema.strict(),
    );
    if (
      revoked.deviceId !== command.deviceId ||
      revoked.status !== "revoked" ||
      revoked.version !== command.expectedVersion + 1
    ) {
      throw new SettingsFailure("unavailable");
    }
    return revoked;
  });
}

export async function updatePreferenceNotifications(sessionId: string, input: unknown) {
  return result(async () => {
    const { version, storyReminders } = notificationsSchema.parse(input);
    const { environment, send } = await connect(sessionId);
    const updated = await send(
      "mutation",
      "accountSettings:updateNotifications",
      { expectedVersion: version, storyReminders, environment },
      notificationsSchema,
    );
    if (
      updated.storyReminders !== storyReminders ||
      updated.version < version ||
      updated.version > version + 1
    ) {
      throw new SettingsFailure("unavailable");
    }
    return updated;
  });
}
