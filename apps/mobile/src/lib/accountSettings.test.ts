import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import * as React from "react";
import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Dashboard from "../app/(adult)/dashboard";
import {
  createSettingsScope,
  settingsAccess,
  settingsApi,
  settingsEnvironment,
  withSettingsApi,
} from "./accountSettings";
import type { FamilyId } from "./profileSetup";

const { auth, navigate } = vi.hoisted(() => ({
  auth: vi.fn(() => ({ isLoading: false, isAuthenticated: true })),
  navigate: vi.fn(),
}));

vi.mock("convex/react", () => ({ useConvexAuth: auth }));
vi.mock("expo-router", () => ({ Link: vi.fn(), useRouter: () => ({ navigate }) }));
vi.mock("../components/profile/ProfileManager", () => ({ ProfileManager: vi.fn() }));
vi.mock("../components/ui/Button", () => ({ Button: vi.fn() }));
vi.mock("../components/ui/Screen", () => ({ Screen: vi.fn() }));
vi.mock("../components/ui/Text", () => ({ Text: vi.fn() }));

const configuration = { environment: "test", platform: "ios" } as const;
const adult = {
  loaded: true,
  signedIn: true,
  childLocked: false,
  userId: "user_fixture",
  sessionId: "sess_fixture",
  session: { userId: "user_fixture", sessionId: "sess_fixture" },
};
const device = {
  deviceId: "device_fixture",
  version: 4,
  status: "active",
  platform: "ios",
  hasPushReference: false,
  createdAt: 100,
  lastSeenAt: 101,
  revokedAt: null,
};
const revoked = { ...device, status: "revoked", version: 5, revokedAt: 102 };

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((publish) => {
    resolve = publish;
  });
  return { promise, resolve };
}

function fixture() {
  const query = vi.fn();
  const mutation = vi.fn();
  return { query, mutation, api: settingsApi({ query, mutation }, configuration) };
}

afterEach(() => vi.unstubAllGlobals());

describe("dashboard settings entry", () => {
  it("offers a dashboard link while family setup is unavailable, then leaves navigation to family setup", () => {
    vi.stubGlobal("React", React);
    navigate.mockClear();
    function findEntry() {
      const screen = Dashboard();
      return Children.toArray(screen.props.children).find(
        (child) =>
          isValidElement<{ children: ReactNode; onPress?: () => void }>(child) &&
          child.props.children === "Account and privacy settings",
      );
    }
    auth.mockReturnValueOnce({ isLoading: true, isAuthenticated: false });
    const link = findEntry();
    expect(isValidElement(link)).toBe(true);
    if (isValidElement<{ onPress?: () => void }>(link)) link.props.onPress?.();
    expect(navigate).toHaveBeenCalledWith("/(adult)/settings");
    expect(findEntry()).toBeUndefined();
  });
});

describe("adult settings access", () => {
  it("checks loading, signed-out and mismatched sessions before mounting adult settings", () => {
    expect(settingsAccess({ ...adult, loaded: false })).toBe("checking");
    expect(settingsAccess({ ...adult, signedIn: false })).toBe("denied");
    expect(settingsAccess({ ...adult, session: null })).toBe("checking");
    expect(settingsAccess({ ...adult, sessionId: "sess_other" })).toBe("checking");
    expect(settingsAccess({ ...adult, userId: "user_other" })).toBe("checking");
    expect(settingsAccess(adult)).toBe("ready");
  });

  it("lets the child lock take precedence even with a matched adult session", () => {
    expect(settingsAccess({ ...adult, childLocked: true })).toBe("locked");
  });

  it("retains explicit environment fences without assigning an unknown build to development", () => {
    for (const value of ["development", "test", "preview", "production"]) {
      expect(settingsEnvironment(value)).toBe(value);
    }
    expect(settingsEnvironment(undefined)).toBeNull();
    expect(settingsEnvironment("staging typo")).toBeNull();
  });
});

describe("settings endpoint contracts", () => {
  it("lists empty and subsequent trusted device pages using the server cursor and environment", async () => {
    const { api, query, mutation } = fixture();
    mutation.mockResolvedValue(device);
    query.mockResolvedValueOnce({ page: [], isDone: false, continueCursor: "page_two" });
    query.mockResolvedValueOnce({ page: [revoked], isDone: true, continueCursor: "done" });
    const registration = await api.register();
    const first = await api.devices(null, registration.deviceId);
    expect(first.page).toEqual([]);
    const second = await api.devices(first.continueCursor, registration.deviceId);
    expect(second.page).toEqual([revoked]);
    expect(getFunctionName(mutation.mock.calls[0]![0])).toBe("devices:register");
    expect(mutation.mock.calls[0]![1]).toEqual(configuration);
    expect(query.mock.calls.map(([reference, args]) => [getFunctionName(reference), args])).toEqual(
      [
        ["devices:list", { environment: "test", paginationOpts: { cursor: null, numItems: 12 } }],
        [
          "devices:list",
          { environment: "test", paginationOpts: { cursor: "page_two", numItems: 12 } },
        ],
      ],
    );
  });

  it("rejects a nonadvancing pagination cursor and an invalid device projection", async () => {
    const { api, query, mutation } = fixture();
    mutation.mockResolvedValueOnce(device).mockResolvedValueOnce({ ...device, platform: "linux" });
    const registration = await api.register();
    query.mockResolvedValue({ page: [], isDone: false, continueCursor: "cursor" });
    await expect(api.devices("cursor", registration.deviceId)).rejects.toThrow(
      "Invalid device cursor",
    );
    await expect(api.register()).rejects.toThrow();
  });

  it("sends an exact version on confirmed revocation and accepts an identical server replay", async () => {
    const { api, mutation } = fixture();
    mutation.mockResolvedValueOnce(device).mockResolvedValue(revoked);
    const confirmed = await api.register();
    expect(await api.revoke(confirmed)).toEqual(revoked);
    expect(await api.revoke(confirmed)).toEqual(revoked);
    expect(
      mutation.mock.calls.slice(1).map(([reference, args]) => [getFunctionName(reference), args]),
    ).toEqual([
      ["devices:revoke", { environment: "test", deviceId: device.deviceId, expectedVersion: 4 }],
      ["devices:revoke", { environment: "test", deviceId: device.deviceId, expectedVersion: 4 }],
    ]);
    mutation.mockResolvedValueOnce({ ...revoked, deviceId: "wrong_device" });
    await expect(api.revoke(confirmed)).rejects.toThrow("Unconfirmed revocation");
  });

  it("keeps an empty owned-family list, no plan, and verified zero storage distinct", async () => {
    const { api, query, mutation } = fixture();
    mutation.mockResolvedValue(device);
    query.mockResolvedValueOnce([]).mockResolvedValueOnce(null);
    query.mockResolvedValueOnce({ usedBytes: 0, limitBytes: 1000, calculatedAt: 101 });
    const familyId = "family_fixture" as FamilyId;
    expect(await api.families()).toEqual([]);
    expect(await api.credits(familyId)).toBeNull();
    expect(await api.storage(familyId)).toEqual({
      usedBytes: 0,
      limitBytes: 1000,
      calculatedAt: 101,
    });
    expect(query.mock.calls.map(([reference, args]) => [getFunctionName(reference), args])).toEqual(
      [
        ["families:listMine", {}],
        ["accountSettings:credits", { familyId }],
        ["chapterVault:storage", { familyId }],
      ],
    );
    expect(mutation).toHaveBeenCalledTimes(3);
  });

  it("does not read family data after an environment or device denial", async () => {
    const { api, query, mutation } = fixture();
    const scope = createSettingsScope();
    mutation.mockRejectedValue(new ConvexError({ code: "device_environment_mismatch" }));
    expect(await scope.run(() => api.families())).toEqual({ kind: "denied" });
    expect(await scope.run(() => api.storage("family_fixture" as FamilyId))).toEqual({
      kind: "denied",
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("reads the default preference and saves only the optional versioned setting", async () => {
    const { api, query, mutation } = fixture();
    query.mockResolvedValue({ version: 0, storyReminders: false });
    mutation.mockResolvedValue({ version: 1, storyReminders: true });
    const initial = await api.notifications();
    expect(initial).toEqual({ version: 0, storyReminders: false });
    expect(await api.updateNotifications(initial, true)).toEqual({
      version: 1,
      storyReminders: true,
    });
    expect(getFunctionName(query.mock.calls[0]![0])).toBe("accountSettings:notifications");
    expect(getFunctionName(mutation.mock.calls[0]![0])).toBe("accountSettings:updateNotifications");
    expect(query.mock.calls[0]![1]).toEqual({ environment: "test" });
    expect(mutation.mock.calls[0]![1]).toEqual({
      environment: "test",
      expectedVersion: 0,
      storyReminders: true,
    });
  });

  it("surfaces version conflicts and requires a fresh preference before the next command", async () => {
    const { api, query, mutation } = fixture();
    const scope = createSettingsScope();
    const stale = { version: 0, storyReminders: false };
    mutation.mockRejectedValueOnce(new ConvexError({ code: "notification_version_conflict" }));
    expect(await scope.run(() => api.updateNotifications(stale, true), true)).toEqual({
      kind: "stale",
    });
    expect(mutation).toHaveBeenCalledTimes(1);
    query.mockResolvedValue({ version: 2, storyReminders: false });
    mutation.mockResolvedValue({ version: 3, storyReminders: true });
    const latest = await api.notifications();
    expect(await scope.run(() => api.updateNotifications(latest, true), true)).toEqual({
      kind: "ready",
      value: { version: 3, storyReminders: true },
    });
    expect(mutation.mock.calls[1]![1]).toMatchObject({ expectedVersion: 2 });
  });
});

describe("settings request lifecycle", () => {
  it.each([
    ["account_settings_owner_required", "denied"],
    ["notification_environment_mismatch", "denied"],
    ["device_revoked", "denied"],
    ["child_mode_locked", "denied"],
    ["device_version_conflict", "stale"],
  ])("maps %s to %s without passing provider errors to the view", async (code, kind) => {
    const scope = createSettingsScope();
    const send = vi.fn().mockRejectedValue(new ConvexError({ code, detail: "private fixture" }));
    expect(await scope.run(send)).toEqual({ kind });
  });

  it("deduplicates simultaneous commands and recovers from a sign-out failure on retry", async () => {
    const scope = createSettingsScope();
    const pending = deferred<void>();
    const signOut = vi
      .fn()
      .mockRejectedValueOnce(new Error("private fixture"))
      .mockReturnValue(pending.promise);
    expect(await scope.run(signOut, true)).toEqual({ kind: "error" });
    const retry = scope.run(signOut, true);
    expect(await scope.run(signOut, true)).toEqual({ kind: "busy" });
    expect(signOut).toHaveBeenCalledTimes(2);
    pending.resolve();
    expect(await retry).toEqual({ kind: "ready", value: undefined });
  });

  it("discards a previous adult’s pending response even after the next account responds", async () => {
    const first = createSettingsScope();
    const late = deferred<string>();
    const previous = first.run(() => late.promise);
    first.close();
    const next = createSettingsScope();
    expect(await next.run(async () => "current adult fixture")).toEqual({
      kind: "ready",
      value: "current adult fixture",
    });
    late.resolve("previous adult fixture");
    expect(await previous).toEqual({ kind: "inactive" });
    const send = vi.fn();
    expect(await first.run(send, true)).toEqual({ kind: "inactive" });
    expect(send).not.toHaveBeenCalled();
  });

  it("makes no Convex request when the adult scope closes during token acquisition", async () => {
    const scope = createSettingsScope();
    const token = deferred<string>();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const pending = scope.run((signal) =>
      withSettingsApi(
        "https://settings.example.test",
        configuration,
        () => token.promise,
        signal,
        (api) => api.notifications(),
      ),
    );
    scope.close();
    expect(await pending).toEqual({ kind: "inactive" });
    token.resolve("mock-session-token");
    await token.promise;
    expect(fetch).not.toHaveBeenCalled();
  });

  it("performs a fresh request after a transport error and never invents a default preference", async () => {
    const scope = createSettingsScope();
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("network unavailable"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status: "success", value: { version: 3, storyReminders: true } }),
        ),
      );
    vi.stubGlobal("fetch", fetch);
    const token = vi.fn().mockResolvedValueOnce("first-token").mockResolvedValueOnce("retry-token");
    const run = () =>
      scope.run((signal) =>
        withSettingsApi("https://settings.example.test", configuration, token, signal, (api) =>
          api.notifications(),
        ),
      );
    expect(await run()).toEqual({ kind: "error" });
    expect(await run()).toEqual({ kind: "ready", value: { version: 3, storyReminders: true } });
    expect(token).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]![1]).toMatchObject({
      cache: "no-store",
      headers: { Authorization: "Bearer retry-token" },
    });
  });
});
