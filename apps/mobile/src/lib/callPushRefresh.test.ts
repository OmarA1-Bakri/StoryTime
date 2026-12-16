import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import type { Device } from "./accountSettings";
import { createCallPushRefresh, createCallPushSerial, type CallPushWrite } from "./callPushRefresh";
import type { CallPushPermission } from "./callPushRegistration";

const optedIn: Device = {
  deviceId: "synthetic_device" as Device["deviceId"],
  platform: "ios",
  status: "active",
  version: 3,
  hasPushReference: true,
  createdAt: 1,
  lastSeenAt: 2,
  revokedAt: null,
};
const syntheticToken = "ExpoPushToken[synthetic]";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function harness(available = true) {
  let device: Device | null = optedIn;
  let active = true;
  let permission: CallPushPermission = "allowed";
  const foreground = new Set<(active: boolean) => void>();
  const rotations = new Set<(token: string) => void>();
  const pending = new Set<Promise<void>>();
  const enqueue = createCallPushSerial();
  const readDevice = vi.fn(async () => device);
  const readPermission = vi.fn(async () => permission);
  const getExpoToken = vi.fn(async (_token?: string) => syntheticToken);
  const askPermission = vi.fn(async () => {
    permission = "allowed";
  });
  const prepareChannel = vi.fn(async () => {});
  const update = vi.fn(async ({ device: target, token }: CallPushWrite, current: () => boolean) => {
    const checked = await readPermission();
    if (!current()) return null;
    if (token !== null && checked !== "allowed") {
      return { kind: "permission", permission: checked } as const;
    }
    if (device?.version !== target?.version)
      throw new ConvexError({ code: "device_version_conflict" });
    device = {
      ...(target ?? optedIn),
      version: (target?.version ?? 0) + 1,
      hasPushReference: token !== null,
    };
    return { kind: "saved", device } as const;
  });
  const owner = createCallPushRefresh({
    platform: "ios",
    available,
    active: () => active,
    serialize(work) {
      const job = enqueue(work);
      pending.add(job);
      void job.finally(() => pending.delete(job));
      return job;
    },
    watchForeground(listener) {
      foreground.add(listener);
      return () => {
        foreground.delete(listener);
      };
    },
    watchRotation(listener) {
      rotations.add(listener);
      return () => {
        rotations.delete(listener);
      };
    },
    readDevice,
    readPermission,
    update,
    getExpoToken,
    askPermission,
    prepareChannel,
  });
  return {
    owner,
    foreground,
    rotations,
    readDevice,
    readPermission,
    update,
    getExpoToken,
    askPermission,
    prepareChannel,
    setPermission(value: CallPushPermission) {
      permission = value;
    },
    setDevice(value: Device | null) {
      device = value;
    },
    setActive(value: boolean) {
      active = value;
    },
    rotate(token: string) {
      rotations.forEach((listener) => listener(token));
    },
    transition(value: boolean) {
      active = value;
      foreground.forEach((listener) => listener(value));
    },
    async flush() {
      while (pending.size) await Promise.all(pending);
    },
  };
}

describe("mounted call push owner", () => {
  it("refreshes on entry, rotation and foreground resume without Settings mounted", async () => {
    const h = harness();
    const close = h.owner.mount();
    await h.flush();
    const unsubscribeSettings = h.owner.subscribe(vi.fn());
    unsubscribeSettings();
    h.rotate("synthetic_rotation");
    await h.flush();
    h.transition(false);
    h.rotate("ignored_rotation");
    h.transition(true);
    h.transition(true);
    await h.flush();
    expect(h.getExpoToken.mock.calls).toEqual([[undefined], ["synthetic_rotation"], [undefined]]);
    expect(h.update.mock.calls.map(([write]) => [write.intent, write.device?.version])).toEqual([
      ["refresh", 3],
      ["refresh", 4],
      ["refresh", 5],
    ]);
    expect(h.askPermission).not.toHaveBeenCalled();
    close();
    expect(h.foreground.size).toBe(0);
    expect(h.rotations.size).toBe(0);
  });

  it.each([
    ["missing", null],
    ["opted out", { ...optedIn, hasPushReference: false }],
    ["revoked", { ...optedIn, status: "revoked" as const }],
    ["wrong platform", { ...optedIn, platform: "android" as const }],
  ])("does not prepare or update a %s device", async (_, device) => {
    const h = harness();
    h.setDevice(device);
    const close = h.owner.mount();
    h.rotate("synthetic_rotation");
    await h.flush();
    expect(h.prepareChannel).not.toHaveBeenCalled();
    expect(h.askPermission).not.toHaveBeenCalled();
    expect(h.getExpoToken).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    close();
  });

  it.each(["ask", "denied"] as const)(
    "does not prompt or fetch a token when permission is %s",
    async (permission) => {
      const h = harness();
      h.setPermission(permission);
      const close = h.owner.mount();
      await h.flush();
      expect(h.askPermission).not.toHaveBeenCalled();
      expect(h.getExpoToken).not.toHaveBeenCalled();
      expect(h.update).not.toHaveBeenCalled();
      close();
    },
  );

  it("prioritizes explicit opt-out over a pending token and ignores queued rotations after opt-out", async () => {
    const h = harness();
    const entered = deferred<void>();
    const token = deferred<string>();
    h.getExpoToken.mockImplementationOnce(() => {
      entered.resolve();
      return token.promise;
    });
    const close = h.owner.mount();
    await entered.promise;
    h.rotate("queued");
    h.owner.run("disable", () => true);
    token.resolve(syntheticToken);
    await h.flush();
    expect(h.update.mock.calls.map(([write]) => [write.intent, write.token])).toEqual([
      ["disable", null],
    ]);
    expect(h.owner.snapshot()).toMatchObject({
      kind: "ready",
      device: { hasPushReference: false },
    });
    close();
  });

  it("leaves an explicit enable and prompt available when the current device is missing", async () => {
    const h = harness();
    h.setDevice(null);
    h.setPermission("ask");
    const close = h.owner.mount();
    await h.flush();
    h.owner.run("enable", () => true);
    await h.flush();
    expect(h.askPermission).toHaveBeenCalledTimes(1);
    expect(h.update.mock.calls[0]?.[0]).toEqual({
      intent: "enable",
      device: null,
      token: syntheticToken,
    });
    close();
  });

  it("reports unavailable without a project ID and still permits explicit disable", async () => {
    const h = harness(false);
    const close = h.owner.mount();
    await h.flush();
    expect(h.rotations.size).toBe(0);
    expect(h.owner.snapshot()).toMatchObject({ kind: "ready", permission: "unavailable" });
    h.owner.run("disable", () => true);
    await h.flush();
    expect(h.update.mock.calls[0]?.[0]).toMatchObject({ intent: "disable", token: null });
    expect(h.getExpoToken).not.toHaveBeenCalled();
    close();
  });

  it.each(["foreground", "adult authority", "unmount"])(
    "drops a token completed after losing %s",
    async (transition) => {
      const h = harness();
      const entered = deferred<void>();
      const token = deferred<string>();
      h.getExpoToken.mockImplementationOnce(() => {
        entered.resolve();
        return token.promise;
      });
      const close = h.owner.mount();
      await entered.promise;
      if (transition === "foreground") h.transition(false);
      if (transition === "adult authority") h.setActive(false);
      if (transition === "unmount") close();
      token.resolve(syntheticToken);
      await h.flush();
      expect(h.update).not.toHaveBeenCalled();
      close();
    },
  );

  it("uses only the latest queued rotation during work", async () => {
    const h = harness();
    const entered = deferred<void>();
    const token = deferred<string>();
    h.getExpoToken.mockImplementationOnce(() => {
      entered.resolve();
      return token.promise;
    });
    const close = h.owner.mount();
    await entered.promise;
    h.rotate("first");
    h.rotate("second");
    token.resolve(syntheticToken);
    await h.flush();
    expect(h.getExpoToken.mock.calls).toEqual([[undefined], ["second"]]);
    close();
  });

  it("drops queued rotations on background and reacquires from the device on resume", async () => {
    const h = harness();
    const entered = deferred<void>();
    const token = deferred<string>();
    h.getExpoToken.mockImplementationOnce(() => {
      entered.resolve();
      return token.promise;
    });
    const close = h.owner.mount();
    await entered.promise;
    h.rotate("before_background");
    h.transition(false);
    h.transition(true);
    token.resolve(syntheticToken);
    await h.flush();
    expect(h.getExpoToken.mock.calls).toEqual([[undefined], [undefined]]);
    expect(h.update).toHaveBeenCalledTimes(1);
    close();
  });

  it("waits for a dispatched update to finish before a remount reads the device", async () => {
    const h = harness();
    const sent = deferred<void>();
    const response = deferred<{ kind: "saved"; device: Device }>();
    h.update.mockImplementationOnce(() => {
      sent.resolve();
      return response.promise;
    });
    const first = h.owner.mount();
    await sent.promise;
    first();
    const second = h.owner.mount();
    expect(h.foreground.size).toBe(1);
    expect(h.rotations.size).toBe(1);
    expect(h.readDevice).toHaveBeenCalledTimes(1);
    const updated = { ...optedIn, version: 4 };
    h.setDevice(updated);
    response.resolve({ kind: "saved", device: updated });
    await h.flush();
    expect(h.update.mock.calls.map(([write]) => write.device?.version)).toEqual([3, 4]);
    second();
  });

  it("abandons an explicit enable when its Settings view closes mid-flight", async () => {
    const h = harness();
    h.setDevice(null);
    const close = h.owner.mount();
    await h.flush();
    const entered = deferred<void>();
    const token = deferred<string>();
    h.getExpoToken.mockImplementationOnce(() => {
      entered.resolve();
      return token.promise;
    });
    let settingsOpen = true;
    h.owner.run("enable", () => settingsOpen);
    await entered.promise;
    settingsOpen = false;
    token.resolve(syntheticToken);
    await h.flush();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.owner.snapshot()).toMatchObject({ kind: "ready", device: null });
    close();
  });

  it("uses the read version and leaves a concurrent remote opt-out intact", async () => {
    const h = harness();
    h.getExpoToken.mockImplementationOnce(async () => {
      h.setDevice({ ...optedIn, hasPushReference: false, version: optedIn.version + 1 });
      return syntheticToken;
    });
    const close = h.owner.mount();
    await h.flush();
    expect(h.update.mock.calls[0]?.[0]).toMatchObject({ device: { version: optedIn.version } });
    expect(h.owner.snapshot()).toEqual({ kind: "failure", reason: "stale" });
    h.owner.run("refresh", () => true);
    await h.flush();
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.owner.snapshot()).toMatchObject({
      kind: "ready",
      device: { hasPushReference: false },
    });
    close();
  });

  it("shows a changed permission at write time and permits retry after it is restored", async () => {
    const h = harness();
    h.getExpoToken.mockImplementationOnce(async () => {
      h.setPermission("denied");
      return syntheticToken;
    });
    const close = h.owner.mount();
    await h.flush();
    expect(h.owner.snapshot()).toMatchObject({
      kind: "ready",
      permission: "denied",
      device: { version: 3 },
    });
    h.setPermission("allowed");
    h.owner.run("refresh", () => true);
    await h.flush();
    expect(h.owner.snapshot()).toMatchObject({
      kind: "ready",
      permission: "allowed",
      device: { version: 4 },
    });
    close();
  });
});
