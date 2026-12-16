import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeviceDb } from "./fixtures/deviceDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Handler<Args, Result> = {
  _handler: (ctx: DeviceTestContext, args: Args) => Promise<Result>;
  isInternal?: boolean;
  exportArgs: () => string;
};

type Environment = { environment: "test" | "preview" | "production" };
type Versioned = Environment & { expectedVersion: number };
type Targeted = Versioned & { deviceId: string };
type Platform = "web" | "ios" | "android";
type Summary = {
  deviceId: string;
  platform: Platform;
  status: "active" | "revoked";
  version: number;
  hasPushReference: boolean;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
};

const { register, list, markSeen, revoke, setPushReference } = await vi.importActual<{
  register: Handler<Environment & { platform: Platform }, Summary>;
  list: Handler<
    Environment & { paginationOpts: { cursor: string | null; numItems: number } },
    { page: Summary[]; isDone: boolean; continueCursor: string }
  >;
  markSeen: Handler<Versioned, Summary>;
  revoke: Handler<Targeted, Summary>;
  setPushReference: Handler<Targeted & { pushTokenRef: string | null }, Summary>;
}>("../../../convex/devices");

const firstTime = Date.UTC(2026, 0, 1);
const scope = { environment: "test" } as const;
const registerArgs = { ...scope, platform: "ios" } as const;
const listArgs = { ...scope, paginationOpts: { cursor: null, numItems: 10 } };
const pushRef = `pushref_${"a".repeat(32)}`;
const nextPushRef = `pushref_${"b".repeat(32)}`;

function createSessionAwareDeviceDb() {
  const devices = createDeviceDb();
  const childModeLocks: { sessionHash: unknown; userId: string; releasedAt?: number }[] = [];
  const indexes = {
    by_session_release: ["sessionHash", "releasedAt"],
    by_user_release: ["userId", "releasedAt"],
  } as const;

  return {
    ...devices,
    childModeLocks,
    asAdult(...args: Parameters<typeof devices.asAdult>) {
      const context = devices.asAdult(...args);
      type DeviceTable = Parameters<typeof context.db.query>[0];
      type IndexRange = { eq: (field: string, value: unknown) => IndexRange };

      return {
        ...context,
        db: {
          ...context.db,
          query(table: DeviceTable | "childModeLocks") {
            if (table !== "childModeLocks") return context.db.query(table);

            return {
              withIndex(index: keyof typeof indexes, configure: (range: IndexRange) => unknown) {
                const fields = indexes[index];
                const values: unknown[] = [];
                const range: IndexRange = {
                  eq(field, value) {
                    expect(field).toBe(fields[values.length]);
                    values.push(value);
                    return range;
                  },
                };
                configure(range);
                expect(values).toHaveLength(fields.length);
                const matches = childModeLocks.filter((lock) =>
                  fields.every((field, position) => lock[field] === values[position]),
                );
                return {
                  async first() {
                    return matches[0] ?? null;
                  },
                  async unique() {
                    if (matches.length > 1) throw new Error("Expected a single child mode lock");
                    return matches[0] ?? null;
                  },
                };
              },
            };
          },
        },
      };
    },
  };
}

type DeviceTestContext = ReturnType<ReturnType<typeof createSessionAwareDeviceDb>["asAdult"]>;
let fixture: ReturnType<typeof createSessionAwareDeviceDb>;
let anna: DeviceTestContext;

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(firstTime);
  fixture = createSessionAwareDeviceDb();
  anna = fixture.asAdult("anna", "sess_Anna1");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("trusted device handlers", () => {
  it("registers one device from the verified session and audits it once on retry", async () => {
    const registered = await register._handler(anna, registerArgs);
    vi.setSystemTime(firstTime + 1_000);
    expect(await register._handler(anna, registerArgs)).toEqual(registered);
    expect(registered).toEqual({
      deviceId: "trustedDevices:1",
      platform: "ios",
      status: "active",
      version: 1,
      hasPushReference: false,
      createdAt: firstTime,
      lastSeenAt: firstTime,
      revokedAt: null,
    });
    const [stored] = fixture.tables.trustedDevices;
    expect(stored).toMatchObject({
      adultUserId: "users:anna",
      environment: "test",
      sessionBindingHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(stored)).not.toContain("sess_Anna1");
    expect(fixture.tables.auditLogs).toEqual([
      {
        _id: "auditLogs:1",
        actorUserId: "users:anna",
        action: "device.registered",
        targetType: "trusted_device",
        targetId: registered.deviceId,
        createdAt: firstTime,
      },
    ]);
  });

  it("denies unauthenticated, unregistered, disabled, mock and unbound adults", async () => {
    const attempts = [
      [fixture.asAdult(null), { code: "authentication_required" }],
      [fixture.asAdult("missing", "sess_Missing"), { code: "adult_not_registered" }],
      [fixture.asAdult("disabled", "sess_Disabled"), { code: "adult_not_registered" }],
      [fixture.asAdult("mock", "sess_Mock"), { data: { code: "device_session_required" } }],
      [fixture.asAdult("anna"), { data: { code: "device_session_required" } }],
    ] as const;
    for (const [context, error] of attempts) {
      await expect(register._handler(context, registerArgs)).rejects.toMatchObject(error);
    }
    await expect(markSeen._handler(anna, { ...scope, expectedVersion: 1 })).rejects.toMatchObject({
      data: { code: "device_unavailable" },
    });
    expect(fixture.tables.trustedDevices).toHaveLength(0);
    expect(fixture.tables.auditLogs).toHaveLength(0);
  });

  it("blocks a locked session until release and preserves access from a separate bound session", async () => {
    const registered = await register._handler(anna, registerArgs);
    const otherSession = fixture.asAdult("anna", "sess_Anna2");
    const otherDevice = await register._handler(otherSession, registerArgs);
    const lock = {
      sessionHash: fixture.tables.trustedDevices[0].sessionBindingHash,
      userId: "users:anna",
    };
    fixture.childModeLocks.push(lock);

    await expect(markSeen._handler(anna, { ...scope, expectedVersion: 1 })).rejects.toMatchObject({
      code: "child_mode_locked",
    });
    await expect(list._handler(fixture.asAdult("anna"), listArgs)).rejects.toMatchObject({
      code: "child_mode_session_unavailable",
    });
    expect((await list._handler(otherSession, listArgs)).page).toEqual([otherDevice, registered]);

    vi.setSystemTime(firstTime + 1_000);
    fixture.childModeLocks[0] = { ...lock, releasedAt: Date.now() };
    await expect(markSeen._handler(anna, { ...scope, expectedVersion: 1 })).resolves.toEqual({
      ...registered,
      version: 2,
      lastSeenAt: Date.now(),
    });
    await expect(list._handler(fixture.asAdult("anna"), listArgs)).rejects.toMatchObject({
      data: { code: "device_session_required" },
    });
  });

  it("rejects cross-adult binding takeover and platform changes", async () => {
    await register._handler(anna, registerArgs);
    await expect(
      register._handler(fixture.asAdult("ben", "sess_Anna1"), registerArgs),
    ).rejects.toMatchObject({ data: { code: "device_binding_conflict" } });
    await expect(
      register._handler(anna, { ...registerArgs, platform: "web" }),
    ).rejects.toMatchObject({
      data: { code: "device_binding_conflict" },
    });
    expect(Object.keys(JSON.parse(register.exportArgs()).value)).toEqual([
      "environment",
      "platform",
    ]);
    expect(fixture.tables.trustedDevices).toHaveLength(1);
  });

  it("validates deployment environment and isolates both listing and revocation", async () => {
    const initial = await register._handler(anna, registerArgs);
    await expect(
      register._handler(anna, { ...registerArgs, environment: "preview" }),
    ).rejects.toMatchObject({ data: { code: "device_environment_mismatch" } });
    vi.stubEnv("APP_ENV", "preview");
    const preview = await register._handler(anna, { ...registerArgs, environment: "preview" });
    expect(preview.deviceId).not.toBe(initial.deviceId);
    const { page } = await list._handler(anna, { ...listArgs, environment: "preview" });
    expect(page).toEqual([preview]);
    await expect(
      revoke._handler(anna, {
        environment: "preview",
        deviceId: initial.deviceId,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ data: { code: "device_unavailable" } });
    vi.stubEnv("APP_ENV", undefined);
    await expect(list._handler(anna, listArgs)).rejects.toMatchObject({
      data: { code: "device_environment_mismatch" },
    });
  });

  it("lists a safe, paginated view of the adult's devices and denies cross-adult revocation", async () => {
    const first = await register._handler(anna, registerArgs);
    const second = await register._handler(fixture.asAdult("anna", "sess_Anna2"), {
      ...registerArgs,
      platform: "android",
    });
    const ben = fixture.asAdult("ben", "sess_Ben1");
    const foreign = await register._handler(ben, registerArgs);
    const target = { ...scope, deviceId: first.deviceId, expectedVersion: 1 };
    await expect(revoke._handler(ben, target)).rejects.toMatchObject({
      data: { code: "device_unavailable" },
    });
    expect((await list._handler(ben, listArgs)).page).toEqual([foreign]);
    const pageOne = await list._handler(anna, {
      ...scope,
      paginationOpts: { cursor: null, numItems: 1 },
    });
    expect(pageOne.page).toEqual([second]);
    expect(pageOne.isDone).toBe(false);
    const pageTwo = await list._handler(anna, {
      ...scope,
      paginationOpts: { cursor: pageOne.continueCursor, numItems: 1 },
    });
    expect(pageTwo.page).toEqual([first]);
    expect(pageTwo.isDone).toBe(true);
  });

  it("updates only the current device's last-seen time, coalesces retries and rejects stale writes", async () => {
    const first = await register._handler(anna, registerArgs);
    const otherSession = fixture.asAdult("anna", "sess_Anna2");
    const second = await register._handler(otherSession, registerArgs);
    vi.setSystemTime(firstTime + 1_000);
    const request = { ...scope, expectedVersion: 1 };
    const seen = await markSeen._handler(anna, request);
    expect(seen).toEqual({ ...first, version: 2, lastSeenAt: firstTime + 1_000 });
    vi.setSystemTime(firstTime + 2_000);
    expect(await markSeen._handler(anna, request)).toEqual(seen);
    expect((await list._handler(otherSession, listArgs)).page).toEqual([second, seen]);
    await expect(
      revoke._handler(otherSession, { ...request, deviceId: first.deviceId }),
    ).rejects.toMatchObject({ data: { code: "device_version_conflict" } });
    vi.setSystemTime(firstTime);
    expect(await markSeen._handler(anna, { ...scope, expectedVersion: 2 })).toMatchObject({
      version: 3,
      lastSeenAt: seen.lastSeenAt,
    });
    await expect(markSeen._handler(anna, request)).rejects.toMatchObject({
      data: { code: "device_version_conflict" },
    });
  });

  it("allows only the bound session through the internal push reference handler", async () => {
    expect(setPushReference.isInternal).toBe(true);
    const first = await register._handler(anna, registerArgs);
    const otherSession = fixture.asAdult("anna", "sess_Anna2");
    const second = await register._handler(otherSession, registerArgs);
    const target = {
      ...scope,
      deviceId: first.deviceId,
      expectedVersion: 1,
      pushTokenRef: pushRef,
    };
    await expect(setPushReference._handler(otherSession, target)).rejects.toMatchObject({
      data: { code: "device_unavailable" },
    });
    await expect(
      setPushReference._handler(anna, { ...target, pushTokenRef: "raw-token" }),
    ).rejects.toMatchObject({ data: { code: "device_push_reference_invalid" } });
    const added = await setPushReference._handler(anna, target);
    expect(added).toEqual({ ...first, version: 2, hasPushReference: true });
    expect(await setPushReference._handler(anna, target)).toEqual(added);
    await expect(
      setPushReference._handler(otherSession, { ...target, deviceId: second.deviceId }),
    ).rejects.toMatchObject({ data: { code: "device_push_reference_conflict" } });
    const rotated = await setPushReference._handler(anna, {
      ...target,
      expectedVersion: 2,
      pushTokenRef: nextPushRef,
    });
    expect(rotated).toEqual({ ...first, version: 3, hasPushReference: true });
    await expect(setPushReference._handler(anna, target)).rejects.toMatchObject({
      data: { code: "device_version_conflict" },
    });
    const listed = await list._handler(anna, listArgs);
    expect(listed.page).toEqual([second, rotated]);
    expect(JSON.stringify(listed)).not.toContain(nextPushRef);
    const removed = await setPushReference._handler(anna, {
      ...target,
      expectedVersion: 3,
      pushTokenRef: null,
    });
    expect(removed).toEqual({ ...first, version: 4, hasPushReference: false });
    expect(fixture.tables.trustedDevices[0]).not.toHaveProperty("pushTokenRef");
    expect(JSON.stringify(fixture.tables.auditLogs)).not.toMatch(/pushref_|sess_Anna/);
    expect(fixture.tables.auditLogs.map((row) => row.action)).toEqual([
      "device.registered",
      "device.registered",
      "device.push_reference_changed",
      "device.push_reference_changed",
      "device.push_reference_changed",
    ]);
  });

  it("revokes and clears push once, rejects reuse and preserves the revoked device in the list", async () => {
    const first = await register._handler(anna, registerArgs);
    const manager = fixture.asAdult("anna", "sess_Anna2");
    const second = await register._handler(manager, registerArgs);
    await setPushReference._handler(anna, {
      ...scope,
      deviceId: first.deviceId,
      expectedVersion: 1,
      pushTokenRef: pushRef,
    });
    const target = { ...scope, deviceId: first.deviceId, expectedVersion: 2 };
    vi.setSystemTime(firstTime + 1_000);
    const revoked = await revoke._handler(manager, target);
    expect(revoked).toEqual({
      ...first,
      status: "revoked",
      version: 3,
      revokedAt: firstTime + 1_000,
    });
    expect(await revoke._handler(manager, target)).toEqual(revoked);
    expect(await revoke._handler(anna, target)).toEqual(revoked);
    expect((await list._handler(manager, listArgs)).page).toEqual([second, revoked]);
    await expect(
      revoke._handler(anna, { ...target, deviceId: second.deviceId }),
    ).rejects.toMatchObject({
      data: { code: "device_revoked" },
    });
    await expect(register._handler(anna, registerArgs)).rejects.toMatchObject({
      data: { code: "device_revoked" },
    });
    await expect(markSeen._handler(anna, target)).rejects.toMatchObject({
      data: { code: "device_revoked" },
    });
    await expect(list._handler(anna, listArgs)).rejects.toMatchObject({
      data: { code: "device_revoked" },
    });
    await expect(
      setPushReference._handler(anna, { ...target, pushTokenRef: pushRef }),
    ).rejects.toMatchObject({ data: { code: "device_revoked" } });
    expect(fixture.tables.trustedDevices[0]).not.toHaveProperty("pushTokenRef");
    expect(fixture.tables.auditLogs.filter((row) => row.action === "device.revoked")).toHaveLength(
      1,
    );
  });
});
