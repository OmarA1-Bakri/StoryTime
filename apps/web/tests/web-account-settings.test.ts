import { auth } from "@clerk/nextjs/server";
import { cookies } from "next/headers";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readFamilyLimits,
  readPreferenceDevices,
  readPreferenceNotifications,
  readPreferences,
  revokePreferenceDevice,
  updatePreferenceNotifications,
} from "../app/app/preferences/actions";
import { settingsRequest, signOutSettingsSession } from "../app/app/preferences/model";
import { Preferences, SignOutControl } from "../app/app/preferences/preferences";

const identity = vi.hoisted(() => ({ sessionId: "sess_first", loaded: true }));
vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ isLoaded: identity.loaded, sessionId: identity.sessionId }),
  useClerk: () => ({ session: { id: identity.sessionId } }),
  UserProfile: () => "Synthetic Clerk profile",
}));
vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));

const sessionId = "sess_first";
const familyId = "family_fixture";
const origin = "https://convex.storytime.test";
const defaultPreference = { version: 0, storyReminders: false };
const device = {
  deviceId: "device_fixture",
  platform: "web",
  status: "active",
  version: 3,
  hasPushReference: true,
  createdAt: 1000,
  lastSeenAt: 2000,
  revokedAt: null,
} as const;
const revokedDevice = { ...device, status: "revoked", version: 4, revokedAt: 3000 } as const;
const locked = {
  state: "child",
  lockId: "lock_fixture",
  callId: "call_fixture",
  revision: 1,
  canReturn: false,
};
const devicePage = { page: [device], continueCursor: "synthetic_cursor", isDone: false };
const success = (value: unknown) => Response.json({ status: "success", value });
const deny = (code: string) =>
  Response.json(
    { status: "error", errorData: { code }, errorMessage: "private fixture" },
    { status: 560 },
  );

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function backend(overrides: Record<string, () => Response | Promise<Response>> = {}) {
  const calls: { path: string; args: unknown; kind: string }[] = [];
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    const { path, args } = JSON.parse(String(init.body));
    calls.push({ path, args: args[0], kind: url.pathname });
    expect(url.origin).toBe(origin);
    expect(init.cache).toBe("no-store");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic.convex");
    if (overrides[path]) return overrides[path]();
    switch (path) {
      case "childMode:state":
        return success({ state: "adult" });
      case "families:listMine":
        return success([{ _id: familyId, createdAt: 1000, privateFixture: "excluded" }]);
      case "devices:list":
        return success(devicePage);
      case "devices:revoke":
        return success(revokedDevice);
      case "accountSettings:notifications":
        return success(defaultPreference);
      case "accountSettings:updateNotifications":
        return success({ version: 1, storyReminders: true });
      case "accountSettings:credits":
        return success({ available: 7, expiresAt: 72_000, source: "beta" });
      case "chapterVault:storage":
        return success({ usedBytes: 128, limitBytes: 1024, calculatedAt: 2000 });
      default:
        throw new Error("Unexpected synthetic backend path");
    }
  });
  vi.stubGlobal("fetch", fetch);
  return { calls, fetch };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("React", { createElement, Fragment });
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", origin);
  identity.loaded = true;
  identity.sessionId = sessionId;
  vi.mocked(auth, { partial: true }).mockResolvedValue({
    userId: "user_fixture",
    sessionId,
    getToken: vi.fn().mockResolvedValue("synthetic.convex"),
  });
  vi.mocked(cookies).mockResolvedValue({ get: vi.fn() } as unknown as Awaited<
    ReturnType<typeof cookies>
  >);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("adult Preferences server actions", () => {
  it("loads protected projections and derives environment and page size on the server", async () => {
    const { calls } = backend();
    await expect(readPreferences(sessionId)).resolves.toEqual({
      ok: true,
      value: {
        devices: { ok: true, value: devicePage },
        notifications: { ok: true, value: defaultPreference },
        families: { ok: true, value: [{ _id: familyId, createdAt: 1000 }] },
      },
    });
    expect(calls).toEqual([
      { path: "childMode:state", args: {}, kind: "/api/query" },
      {
        path: "devices:list",
        args: { environment: "test", paginationOpts: { cursor: null, numItems: 8 } },
        kind: "/api/query",
      },
      { path: "accountSettings:notifications", args: { environment: "test" }, kind: "/api/query" },
      { path: "families:listMine", args: {}, kind: "/api/query" },
      { path: "childMode:state", args: {}, kind: "/api/query" },
    ]);
  });

  it("shows an empty owner list and uses the backend device cursor for the next page", async () => {
    const empty = { page: [], continueCursor: "", isDone: true };
    const { calls } = backend({
      "families:listMine": () => success([]),
      "devices:list": () => success(empty),
    });
    await expect(readPreferences(sessionId)).resolves.toMatchObject({
      value: { families: { ok: true, value: [] }, devices: { ok: true, value: empty } },
    });
    await expect(readPreferenceDevices(sessionId, devicePage.continueCursor)).resolves.toEqual({
      ok: true,
      value: empty,
    });
    expect(calls.at(-1)?.args).toEqual({
      environment: "test",
      paginationOpts: { cursor: devicePage.continueCursor, numItems: 8 },
    });
    expect(
      calls.some(
        ({ path }) => path === "accountSettings:credits" || path === "chapterVault:storage",
      ),
    ).toBe(false);
  });

  it("keeps partial failures independent and retries a device page without a mutation", async () => {
    const readDevices = vi
      .fn(() => success(devicePage))
      .mockImplementationOnce(() => {
        throw new Error("synthetic interrupted request");
      });
    const { calls } = backend({ "devices:list": readDevices });
    await expect(readPreferences(sessionId)).resolves.toMatchObject({
      value: {
        devices: { ok: false, reason: "unavailable" },
        notifications: { ok: true, value: defaultPreference },
      },
    });
    await expect(readPreferenceDevices(sessionId, null)).resolves.toEqual({
      ok: true,
      value: devicePage,
    });
    expect(readDevices).toHaveBeenCalledTimes(2);
    expect(calls.every(({ kind }) => kind === "/api/query")).toBe(true);
  });

  it("keeps owner credits separate from verified storage and preserves zero usage and a missing plan", async () => {
    const { calls } = backend({
      "accountSettings:credits": () => success(null),
      "chapterVault:storage": () => success({ usedBytes: 0, limitBytes: 1024, calculatedAt: 2000 }),
    });
    await expect(readFamilyLimits(sessionId, familyId)).resolves.toEqual({
      ok: true,
      value: {
        credits: { ok: true, value: null },
        storage: { ok: true, value: { usedBytes: 0, limitBytes: 1024, calculatedAt: 2000 } },
      },
    });
    expect(calls.slice(1, -1)).toEqual([
      { path: "accountSettings:credits", args: { familyId }, kind: "/api/query" },
      { path: "chapterVault:storage", args: { familyId }, kind: "/api/query" },
    ]);
  });

  it("surfaces a live beta grant even when the Vault cannot serve storage", async () => {
    backend({ "chapterVault:storage": () => deny("vault_access_denied") });
    await expect(readFamilyLimits(sessionId, familyId)).resolves.toEqual({
      ok: true,
      value: {
        credits: { ok: true, value: { available: 7, expiresAt: 72_000, source: "beta" } },
        storage: { ok: false, reason: "denied" },
      },
    });
  });

  it("keeps owner and device denials distinct from an empty plan or device list", async () => {
    backend({
      "accountSettings:credits": () => deny("account_settings_owner_required"),
      "chapterVault:storage": () => deny("vault_access_denied"),
      "devices:list": () => deny("device_unavailable"),
    });
    await expect(readFamilyLimits(sessionId, familyId)).resolves.toEqual({
      ok: true,
      value: { credits: { ok: false, reason: "denied" }, storage: { ok: false, reason: "denied" } },
    });
    await expect(readPreferenceDevices(sessionId, null)).resolves.toEqual({
      ok: false,
      reason: "denied",
    });
  });

  it.each(["preview", "production"])(
    "shows unsupported limits in %s without making those queries",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment);
      const { calls } = backend();
      const unsupported = { ok: false, reason: "unsupported" };
      await expect(readFamilyLimits(sessionId, familyId)).resolves.toEqual({
        ok: true,
        value: { credits: unsupported, storage: unsupported },
      });
      expect(calls.map(({ path }) => path)).toEqual(["childMode:state"]);
    },
  );

  it("uses the exact version on revoke retries and verifies the returned target and new version", async () => {
    const { calls } = backend();
    const command = { deviceId: device.deviceId, expectedVersion: device.version };
    const expected = { ok: true, value: revokedDevice };
    await expect(revokePreferenceDevice(sessionId, command)).resolves.toEqual(expected);
    await expect(revokePreferenceDevice(sessionId, command)).resolves.toEqual(expected);
    expect(calls.filter(({ kind }) => kind === "/api/mutation")).toEqual(
      Array.from({ length: 2 }, () => ({
        path: "devices:revoke",
        args: { ...command, environment: "test" },
        kind: "/api/mutation",
      })),
    );
    backend({ "devices:revoke": () => success({ ...revokedDevice, deviceId: "device_other" }) });
    await expect(revokePreferenceDevice(sessionId, command)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("maps a stale device version and a stale preference without resubmitting", async () => {
    const { calls } = backend({
      "devices:revoke": () => deny("device_version_conflict"),
      "accountSettings:updateNotifications": () => deny("notification_version_conflict"),
    });
    const stale = { ok: false, reason: "stale" };
    await expect(
      revokePreferenceDevice(sessionId, { deviceId: device.deviceId, expectedVersion: 1 }),
    ).resolves.toEqual(stale);
    await expect(
      updatePreferenceNotifications(sessionId, { ...defaultPreference, storyReminders: true }),
    ).resolves.toEqual(stale);
    expect(calls.filter(({ kind }) => kind === "/api/mutation")).toHaveLength(2);
    await expect(readPreferenceNotifications(sessionId)).resolves.toEqual({
      ok: true,
      value: defaultPreference,
    });
  });

  it("writes only the optional preference and accepts a duplicate versioned receipt", async () => {
    const { calls } = backend();
    const command = { version: 0, storyReminders: true };
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(updatePreferenceNotifications(sessionId, command)).resolves.toEqual({
        ok: true,
        value: { version: 1, storyReminders: true },
      });
    }
    expect(calls.filter(({ kind }) => kind === "/api/mutation")).toEqual(
      Array.from({ length: 2 }, () => ({
        path: "accountSettings:updateNotifications",
        args: { expectedVersion: 0, storyReminders: true, environment: "test" },
        kind: "/api/mutation",
      })),
    );
  });

  it("rejects client-selected environments and required preference changes before sending a mutation", async () => {
    const { fetch } = backend();
    await expect(
      revokePreferenceDevice(sessionId, {
        deviceId: device.deviceId,
        expectedVersion: 3,
        environment: "production",
      }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      updatePreferenceNotifications(sessionId, { ...defaultPreference, recording: false }),
    ).resolves.toMatchObject({ ok: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("blocks old sessions and pending handoffs before asking Convex", async () => {
    const { fetch } = backend();
    await expect(readPreferences("sess_previous")).resolves.toEqual({
      ok: false,
      reason: "account_changed",
    });
    vi.mocked(cookies).mockResolvedValue({
      get: vi.fn().mockReturnValue({ value: "call_fixture.c0000000-0000-4000-8000-000000000001" }),
    } as unknown as Awaited<ReturnType<typeof cookies>>);
    await expect(readPreferences(sessionId)).resolves.toEqual({ ok: false, reason: "locked" });
    await expect(
      revokePreferenceDevice(sessionId, { deviceId: device.deviceId, expectedVersion: 3 }),
    ).resolves.toEqual({ ok: false, reason: "locked" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps committed child mode away from settings queries and mutations", async () => {
    const { calls } = backend({ "childMode:state": () => success(locked) });
    await expect(readPreferences(sessionId)).resolves.toEqual({ ok: false, reason: "locked" });
    await expect(updatePreferenceNotifications(sessionId, defaultPreference)).resolves.toEqual({
      ok: false,
      reason: "locked",
    });
    expect(calls.map(({ path }) => path)).toEqual(["childMode:state", "childMode:state"]);
  });

  it("discards protected projections if a handoff commits during the read", async () => {
    const mode = vi
      .fn(() => success(locked))
      .mockImplementationOnce(() => success({ state: "adult" }));
    backend({ "childMode:state": mode });
    await expect(readPreferences(sessionId)).resolves.toEqual({ ok: false, reason: "locked" });
    expect(mode).toHaveBeenCalledTimes(2);
  });

  it("rejects private or malformed settings responses without exposing them", async () => {
    backend({
      "accountSettings:notifications": () => success({ ...defaultPreference, recording: false }),
      "devices:list": () =>
        success({ ...devicePage, page: [{ ...device, sessionBindingHash: "excluded" }] }),
      "accountSettings:credits": () => success({ source: "beta", available: -1, expiresAt: null }),
    });
    await expect(readPreferences(sessionId)).resolves.toMatchObject({
      value: {
        devices: { ok: false, reason: "unavailable" },
        notifications: { ok: false, reason: "unavailable" },
      },
    });
    await expect(readFamilyLimits(sessionId, familyId)).resolves.toMatchObject({
      value: { credits: { ok: false, reason: "unavailable" } },
    });
  });
});

describe("Preferences browser session guards", () => {
  it("renders the loading state with protected back and existing privacy navigation", () => {
    const markup = renderToStaticMarkup(
      createElement(Preferences, { sessionId, privacyExportAvailable: false }),
    );
    expect(markup).toContain('role="status">Loading account settings');
    expect(markup).toContain('href="/app"');
    expect(markup).toContain('href="/app/family"');
    expect(markup).toContain('href="/child-privacy"');
    expect(markup).toContain("Manage profile and security");
    expect(markup).toContain("Online privacy exports are unavailable");
    expect(markup).toContain("Consent, privacy, security, recording and deletion notices");
    expect(markup).not.toMatch(/320 MB|3 adventures|Local demo mode|Synthetic Clerk profile/);
  });

  it("only offers reload when the browser and server sessions differ", () => {
    identity.sessionId = "sess_other";
    const markup = renderToStaticMarkup(
      createElement(Preferences, { sessionId, privacyExportAvailable: true }),
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Reload Preferences");
    expect(markup).not.toContain("Sign out of this session");
  });

  it("blocks duplicate in-flight actions and ignores a pending response after an account switch", async () => {
    let current = sessionId;
    const run = settingsRequest(() => current === sessionId);
    const receipt = deferred<{ ok: true; value: typeof defaultPreference }>();
    const request = vi.fn(() => receipt.promise);
    const receive = vi.fn();
    const setBusy = vi.fn();
    const pending = run(request, receive, setBusy);
    await run(request, receive, setBusy);
    current = "sess_other";
    receipt.resolve({ ok: true, value: defaultPreference });
    await pending;
    expect(request).toHaveBeenCalledTimes(1);
    expect(receive).not.toHaveBeenCalled();
    expect(setBusy.mock.calls).toEqual([[true]]);
  });

  it("returns a normalized transport error and releases the pending request for retry", async () => {
    const run = settingsRequest(() => true);
    const request = vi.fn(async () => ({ ok: true, value: defaultPreference }) as const);
    request.mockRejectedValueOnce(new Error("synthetic failure"));
    const receive = vi.fn();
    const busy = vi.fn();
    await run(request, receive, busy);
    await run(request, receive, busy);
    expect(receive.mock.calls).toEqual([
      [{ ok: false, reason: "unavailable" }],
      [{ ok: true, value: defaultPreference }],
    ]);
    expect(busy.mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it("keeps sign-out keyboard focusable during submission and after failure", () => {
    const render = (busy: boolean, failed: boolean) =>
      renderToStaticMarkup(createElement(SignOutControl, { busy, failed, onSignOut: vi.fn() }));

    const pending = render(true, false);
    const retry = render(false, true);
    for (const markup of [pending, retry]) {
      expect(markup).not.toMatch(/\sdisabled\b|tabindex="-1"|autofocus/i);
    }
    expect(pending).toContain('aria-disabled="true">Signing out…</button>');
    expect(pending).not.toContain('role="alert"');
    expect(retry).toContain('aria-disabled="false">Sign out of this session</button>');
    expect(retry).toContain('role="alert">StoryTime couldn’t sign you out. Try again.');
  });

  it("keeps sign-out failures recoverable and only signs out the displayed session", async () => {
    let current: string | null = sessionId;
    const navigate = vi.fn();
    const signOut = vi.fn(async (callback: () => void, _options: { sessionId: string }) => {
      current = null;
      callback();
    });
    signOut.mockRejectedValueOnce(new Error("private sign-out transport detail"));
    await expect(
      signOutSettingsSession(sessionId, () => current, signOut, navigate),
    ).resolves.toEqual({ ok: false, reason: "unavailable" });
    expect(navigate).not.toHaveBeenCalled();
    await expect(
      signOutSettingsSession(sessionId, () => current, signOut, navigate),
    ).resolves.toEqual({ ok: true, value: null });
    expect(signOut).toHaveBeenCalledTimes(2);
    expect(signOut).toHaveBeenCalledWith(expect.any(Function), { sessionId });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("does not sign out a replacement account or redirect it after an old sign-out resolves", async () => {
    let current = "sess_other";
    const receipt = deferred<void>();
    const signOut = vi.fn(async (callback: () => void) => {
      await receipt.promise;
      callback();
    });
    const navigate = vi.fn();
    await expect(
      signOutSettingsSession(sessionId, () => current, signOut, navigate),
    ).resolves.toEqual({ ok: false, reason: "account_changed" });
    expect(signOut).not.toHaveBeenCalled();
    current = sessionId;
    const pending = signOutSettingsSession(sessionId, () => current, signOut, navigate);
    current = "sess_other";
    receipt.resolve();
    await pending;
    expect(navigate).not.toHaveBeenCalled();
  });
});
