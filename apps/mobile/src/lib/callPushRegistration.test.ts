import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import { createSettingsScope, settingsApi, type Device } from "./accountSettings";
import {
  expoCallPushProjectId,
  prepareCallPush,
  type CallPushPermission,
} from "./callPushRegistration";

const project = "00000000-0000-4000-8000-000000000001";
const token = "ExpoPushToken[synthetic_only]";
const device: Device = {
  deviceId: "device_fixture" as Device["deviceId"],
  platform: "ios",
  status: "active",
  version: 4,
  hasPushReference: false,
  createdAt: 10,
  lastSeenAt: 12,
  revokedAt: null,
};

function nativeFixture(intent: "refresh" | "enable" = "refresh", optedIn = false) {
  return {
    intent,
    optedIn,
    isCurrent: vi.fn(() => true),
    readPermission: vi.fn<() => Promise<CallPushPermission>>().mockResolvedValue("allowed"),
    prepareChannel: vi.fn(async () => {}),
    askPermission: vi.fn(async () => {}),
    getExpoToken: vi.fn<() => Promise<unknown>>().mockResolvedValue(token),
  };
}

function serverFixture(environment: "development" | "test" | "preview" | "production" = "test") {
  const action = vi.fn();
  const mutation = vi.fn();
  return {
    action,
    mutation,
    api: settingsApi({ query: vi.fn(), mutation, action }, { environment, platform: "ios" }),
  };
}

describe("call notification enrollment", () => {
  it("requires the configured EAS project ID and prefers native build configuration", () => {
    expect(expoCallPushProjectId(project, undefined)).toBe(project);
    expect(expoCallPushProjectId(undefined, project)).toBe(project);
    expect(expoCallPushProjectId(undefined, undefined)).toBeNull();
    expect(expoCallPushProjectId("storytime", project)).toBeNull();
  });

  it("reads permission without prompting, creating channels or obtaining tokens for an opted-out device", async () => {
    const native = nativeFixture();
    native.readPermission.mockResolvedValue("ask");
    expect(await prepareCallPush(native)).toEqual({ kind: "permission", permission: "ask" });
    expect(native.prepareChannel).not.toHaveBeenCalled();
    expect(native.askPermission).not.toHaveBeenCalled();
    expect(native.getExpoToken).not.toHaveBeenCalled();
  });

  it("creates the channel before the explicit permission prompt and reads actual permission before Expo", async () => {
    const native = nativeFixture("enable");
    native.readPermission.mockResolvedValueOnce("ask").mockResolvedValueOnce("ask");
    expect(await prepareCallPush(native)).toEqual({ kind: "token", token });
    expect(native.prepareChannel.mock.invocationCallOrder[0]).toBeLessThan(
      native.askPermission.mock.invocationCallOrder[0]!,
    );
    expect(native.askPermission.mock.invocationCallOrder[0]).toBeLessThan(
      native.readPermission.mock.invocationCallOrder[2]!,
    );
    expect(native.readPermission.mock.invocationCallOrder[2]).toBeLessThan(
      native.getExpoToken.mock.invocationCallOrder[0]!,
    );
  });

  it.each(["ask", "denied"] as const)(
    "never prompts or gets a token on resume with %s permission",
    async (permission) => {
      const native = nativeFixture("refresh", true);
      native.readPermission.mockResolvedValue(permission);
      expect(await prepareCallPush(native)).toEqual({ kind: "permission", permission });
      expect(native.askPermission).not.toHaveBeenCalled();
      expect(native.getExpoToken).not.toHaveBeenCalled();
    },
  );

  it("refreshes an opted-in device with current permission without prompting", async () => {
    const native = nativeFixture("refresh", true);
    expect(await prepareCallPush(native)).toEqual({ kind: "token", token });
    expect(native.askPermission).not.toHaveBeenCalled();
    expect(native.getExpoToken).toHaveBeenCalledTimes(1);
  });

  it("honors a denial returned after the prompt", async () => {
    const native = nativeFixture("enable");
    native.readPermission
      .mockResolvedValueOnce("ask")
      .mockResolvedValueOnce("ask")
      .mockResolvedValueOnce("denied");
    expect(await prepareCallPush(native)).toEqual({ kind: "permission", permission: "denied" });
    expect(native.askPermission).toHaveBeenCalledTimes(1);
    expect(native.getExpoToken).not.toHaveBeenCalled();
  });

  it("stops after permission returns to a closed adult session", async () => {
    const native = nativeFixture("enable");
    native.readPermission.mockResolvedValue("ask");
    native.askPermission.mockImplementation(async () => {
      native.isCurrent.mockReturnValue(false);
    });
    expect(await prepareCallPush(native)).toEqual({ kind: "inactive" });
    expect(native.getExpoToken).not.toHaveBeenCalled();
  });

  it("discards a late Expo result after the adult session changes", async () => {
    const native = nativeFixture("refresh", true);
    native.getExpoToken.mockImplementation(async () => {
      native.isCurrent.mockReturnValue(false);
      return token;
    });
    expect(await prepareCallPush(native)).toEqual({ kind: "inactive" });
  });

  it("rejects a malformed provider token without including it in the error", async () => {
    const native = nativeFixture("enable");
    native.getExpoToken.mockResolvedValue("untrusted_token_fixture");
    await expect(prepareCallPush(native)).rejects.toThrow(/^Invalid Expo notification token$/);
  });
});

describe("call push device setting contract", () => {
  const enabled = { ...device, version: 5, hasPushReference: true };

  it("sends only the environment, version, current device and token to the action; disable clears push only", async () => {
    const { action, mutation, api } = serverFixture();
    const disabled = { ...enabled, version: 6, hasPushReference: false };
    action.mockResolvedValueOnce(enabled).mockResolvedValueOnce(disabled);
    expect(await api.updateCallPush(device, token)).toEqual(enabled);
    expect(await api.updateCallPush(enabled, null)).toEqual(disabled);
    expect(
      action.mock.calls.map(([reference, args]) => [getFunctionName(reference), args]),
    ).toEqual([
      [
        "callPushRegistration:update",
        {
          environment: "test",
          deviceId: device.deviceId,
          expectedVersion: 4,
          expoPushToken: token,
        },
      ],
      [
        "callPushRegistration:update",
        { environment: "test", deviceId: device.deviceId, expectedVersion: 5, expoPushToken: null },
      ],
    ]);
    expect(mutation).not.toHaveBeenCalled();
  });

  it("accepts idempotent refresh and one version increase for rotation", async () => {
    const { action, api } = serverFixture("development");
    const rotated = { ...enabled, version: 6 };
    action.mockResolvedValueOnce(enabled).mockResolvedValueOnce(rotated);
    expect(await api.updateCallPush(enabled, token)).toEqual(enabled);
    expect(await api.updateCallPush(enabled, "ExpoPushToken[rotated_fixture]")).toEqual(rotated);
  });

  it.each(["production", "preview"] as const)(
    "blocks %s calls before invoking the action",
    async (environment) => {
      const { action, api } = serverFixture(environment);
      const scope = createSettingsScope();
      expect(await scope.run(() => api.updateCallPush(device, token))).toEqual({ kind: "denied" });
      expect(action).not.toHaveBeenCalled();
    },
  );

  it("blocks another platform, revoked devices and caller-supplied references before invoking the action", async () => {
    const { action, api } = serverFixture();
    const scope = createSettingsScope();
    expect(
      await scope.run(() => api.updateCallPush({ ...device, platform: "android" }, token)),
    ).toEqual({ kind: "denied" });
    expect(
      await scope.run(() => api.updateCallPush({ ...device, status: "revoked" }, null)),
    ).toEqual({ kind: "denied" });
    expect(await scope.run(() => api.updateCallPush(device, "pushref_fixture"))).toEqual({
      kind: "error",
    });
    expect(action).not.toHaveBeenCalled();
  });

  it.each([
    { ...enabled, deviceId: "other_device" },
    { ...enabled, platform: "android" },
    { ...enabled, version: device.version },
    { ...enabled, hasPushReference: false },
    { ...enabled, status: "revoked" },
    { ...enabled, pushTokenRef: "private_fixture" },
  ])("rejects unexpected registration projections (%#)", async (unconfirmed) => {
    const { action, api } = serverFixture();
    action.mockResolvedValue(unconfirmed);
    const scope = createSettingsScope();
    expect(await scope.run(() => api.updateCallPush(device, token))).toEqual({ kind: "error" });
  });

  it("keeps server conflict and child-lock failures content free", async () => {
    const { action, api } = serverFixture();
    action.mockRejectedValueOnce(new ConvexError({ code: "device_version_conflict" }));
    action.mockRejectedValueOnce(new ConvexError({ code: "child_mode_locked" }));
    const scope = createSettingsScope();
    expect(await scope.run(() => api.updateCallPush(device, token))).toEqual({ kind: "stale" });
    expect(await scope.run(() => api.updateCallPush(device, token))).toEqual({ kind: "denied" });
  });
});
