import { issueRecentAuthProof } from "@storytime/validators";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  DISABLED_ID,
  identityFor,
  INVITED_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    action: convex.actionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Environment = "development" | "test" | "preview" | "production";
type Scope = { environment: Environment };
type Platform = "ios" | "android" | "web";
type Target = Scope & { deviceId: string; expectedVersion: number };
type PrivateTarget = Scope & { pushTokenRef: string };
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
type Sealed = {
  pushTokenRef: string;
  destination: { schemaVersion: 1; tokenDigest: string; nonce: string; ciphertext: string };
};
type Commit = Target & { sealed: Sealed | null };
type Handler<Ctx, Args, Result> = {
  _handler: (ctx: Ctx, args: Args) => Promise<Result>;
  isInternal?: boolean;
  isPublic?: boolean;
  exportArgs: () => string;
};
type ActionContext = ReturnType<typeof actionContext>;
type Ref = Parameters<typeof getFunctionName>[0];
type Claim = { jobId: string; version: number };
type JobContext = TestContext & {
  scheduler: {
    runAfter: (delay: number, ref: Ref, claim: Claim) => Promise<void>;
    runAt: (time: number, ref: Ref, args: { deviceId: string }) => Promise<void>;
  };
};

const push = await vi.importActual<{
  update: Handler<ActionContext, Target & { expoPushToken: string | null }, Summary>;
  authorize: Handler<TestContext, Target, null>;
  commit: Handler<TestContext, Commit, Summary>;
  readCurrent: Handler<
    TestContext,
    PrivateTarget,
    {
      deviceId: string;
      destination: Sealed["destination"];
    } | null
  >;
  resolve: Handler<ActionContext, PrivateTarget, (Scope & { token: string }) | null>;
  compareClear: Handler<TestContext, PrivateTarget, boolean>;
}>("../../../convex/callPushRegistration");
const devices = await vi.importActual<{
  register: Handler<TestContext, Scope & { platform: Platform }, Summary>;
  revoke: Handler<TestContext, Target, Summary>;
  setPushReference: Handler<TestContext, Target & { pushTokenRef: string | null }, Summary>;
  list: Handler<
    TestContext,
    Scope & { paginationOpts: { cursor: null; numItems: number } },
    { page: Summary[] }
  >;
}>("../../../convex/devices");
const deletion = await vi.importActual<{
  request: Handler<TestContext, { requestId: string; recentAuthProof: string }, unknown>;
}>("../../../convex/accountDeletion");
const jobs = await vi.importActual<{
  recoverDue: Handler<JobContext, Record<string, never>, null>;
  removePreferences: Handler<JobContext, Claim, null>;
  removeDevices: Handler<JobContext, Claim, null>;
}>("../../../convex/accountDeletionJobs");
const { revokeAccountDevicePage } = await vi.importActual<{
  revokeAccountDevicePage: (
    ctx: TestContext & {
      scheduler: { runAt: (time: number, ref: Ref, args: { deviceId: string }) => Promise<void> };
    },
    job: Scope & { userId: string },
    now: number,
  ) => Promise<{ state: string; teardownsScheduled: number }>;
}>("../../../convex/lib/accountDeviceCleanup");

const scope = { environment: "test" } as const;
const issuer = "https://synthetic.clerk.example";
const key = "5a".repeat(32);
const tokenA = "ExpoPushToken[synthetic_destination_a]";
const tokenB = "ExponentPushToken[synthetic_destination_b]";
let db: ReturnType<typeof createInvitationFixture>;
let owner: TestContext;
let phone: Summary;

function asAdult(userId: string | null, sid?: string) {
  return db.asAdult(userId, { issuer, sid });
}

function actionContext(actor: TestContext, beforeCommit?: (args: Commit) => void | Promise<void>) {
  return {
    async runQuery(ref: Ref, args: Target | PrivateTarget) {
      if ("pushTokenRef" in args) {
        expect(getFunctionName(ref)).toBe("callPushRegistration:readCurrent");
        return push.readCurrent._handler(actor, args);
      }
      expect(getFunctionName(ref)).toBe("callPushRegistration:authorize");
      return push.authorize._handler(actor, args);
    },
    async runMutation(ref: Ref, args: Commit) {
      expect(getFunctionName(ref)).toBe("callPushRegistration:commit");
      expect(args).not.toHaveProperty("expoPushToken");
      if (beforeCommit) await beforeCommit(args);
      return db.runMutation(() => push.commit._handler(actor, args));
    },
  };
}

function register(
  actor: TestContext,
  platform: Platform = "ios",
  environment: Environment = "test",
) {
  return db.runMutation(() => devices.register._handler(actor, { environment, platform }));
}

function target(device = phone, expectedVersion = device.version): Target {
  return { ...scope, deviceId: device.deviceId, expectedVersion };
}

function update(expoPushToken: string | null, device = target(), actor = owner) {
  return push.update._handler(actionContext(actor), { ...device, expoPushToken });
}

function privateTarget(device = phone): PrivateTarget {
  const pushTokenRef = db.tables.trustedDevices.find(
    (row) => row._id === device.deviceId,
  )?.pushTokenRef;
  if (typeof pushTokenRef !== "string") throw new Error("Expected a destination reference");
  return { ...scope, pushTokenRef };
}

function resolve(target: PrivateTarget) {
  return push.resolve._handler(actionContext(asAdult(null)), target);
}

function clear(target: PrivateTarget) {
  return db.runMutation(() => push.compareClear._handler(asAdult(null), target));
}

beforeEach(async () => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CALL_PUSH_REGISTRATION_KEY", key);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  db = createInvitationFixture({ trustedDevices: [], childModeLocks: [] });
  const patch = db.db.patch;
  db.db.patch = (id, values) => {
    // The in-memory fixture resolves index paths by flat keys.
    if (!Object.hasOwn(values, "callPushDestination")) return patch(id, values);
    const destination = values.callPushDestination as Sealed["destination"] | undefined;
    return patch(id, { ...values, "callPushDestination.tokenDigest": destination?.tokenDigest });
  };
  owner = asAdult(OWNER_ID, "sess_Owner1");
  phone = await register(owner);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("restricts updates to the current active unlocked native adult and matching environment", async () => {
  expect(push.update.isPublic).toBe(true);
  for (const handler of [
    push.authorize,
    push.commit,
    push.readCurrent,
    push.resolve,
    push.compareClear,
  ]) {
    expect(handler.isInternal).toBe(true);
  }
  expect(Object.keys(JSON.parse(push.update.exportArgs()).value).sort()).toEqual([
    "deviceId",
    "environment",
    "expectedVersion",
    "expoPushToken",
  ]);
  const alternateSession = asAdult(OWNER_ID, "sess_Owner2");
  await register(alternateSession, "android");
  await register(asAdult(OTHER_ID, "sess_Other1"));
  const browser = asAdult(OWNER_ID, "sess_Browser1");
  const browserDevice = await register(browser, "web");
  const rejected = [
    [asAdult(null), target(), "authentication_required"],
    [asAdult(OWNER_ID), target(), "device_session_required"],
    [asAdult(DISABLED_ID, "sess_Disabled1"), target(), "adult_not_registered"],
    [alternateSession, target(), "device_unavailable"],
    [asAdult(OTHER_ID, "sess_Other1"), target(), "device_unavailable"],
    [browser, target(browserDevice), "call_push_native_device_required"],
    [owner, { ...target(), environment: "development" }, "device_environment_mismatch"],
  ] as const;
  const before = db.snapshot();
  for (const [actor, args, code] of rejected) {
    await expect(update(tokenA, args, actor)).rejects.toMatchObject({ data: { code } });
    await expect(update(null, args, actor)).rejects.toMatchObject({ data: { code } });
  }
  for (const environment of ["preview", "production"] as const) {
    vi.stubEnv("APP_ENV", environment);
    await expect(update(tokenA, { ...target(), environment })).rejects.toMatchObject({
      data: { code: "device_environment_mismatch" },
    });
  }
  expect(db.snapshot()).toEqual(before);
});

it("returns the exact summary, seals token material, rotates the reference and fences replay", async () => {
  const first = await update(tokenA);
  expect(first).toEqual({ ...phone, version: 2, hasPushReference: true });
  const original = privateTarget();
  expect(original.pushTokenRef).toMatch(/^pushref_[a-f0-9]{32}$/);
  expect(await resolve(original)).toEqual({ ...scope, token: tokenA });
  const stored = db.snapshot();
  expect(await update(tokenA)).toEqual(first);
  expect(await update(tokenA, target(first))).toEqual(first);
  expect(db.snapshot()).toEqual(stored);

  const second = await update(tokenB, target(first));
  const rotated = privateTarget();
  expect(second).toEqual({ ...first, version: 3 });
  expect(rotated.pushTokenRef).not.toBe(original.pushTokenRef);
  expect(await resolve(original)).toBeNull();
  expect(await clear(original)).toBe(false);
  expect(await resolve(rotated)).toEqual({ ...scope, token: tokenB });
  await expect(update(tokenA)).rejects.toMatchObject({ data: { code: "device_version_conflict" } });
  await expect(update(tokenA, target(first))).rejects.toMatchObject({
    data: { code: "device_version_conflict" },
  });

  const summary = await devices.list._handler(owner, {
    ...scope,
    paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(summary.page).toEqual([second]);
  expect(JSON.stringify(summary)).not.toMatch(/pushref_|tokenDigest|ciphertext|sessionBindingHash/);
  expect(db.storedJson()).not.toMatch(/synthetic_destination|sess_Owner1/);
  expect(JSON.stringify(db.db.calls)).not.toMatch(/synthetic_destination|sess_Owner1/);
  expect(JSON.stringify(db.tables.auditLogs)).not.toMatch(/pushref_|ciphertext|tokenDigest/);

  vi.stubEnv("CALL_PUSH_REGISTRATION_KEY", "");
  const removed = await update(null, target(second));
  expect(removed).toEqual({ ...second, version: 4, hasPushReference: false });
  expect(await update(null, target(second))).toEqual(removed);
  expect(await resolve(rotated)).toBeNull();
  expect(db.tables.trustedDevices[0]).not.toHaveProperty("callPushDestination");
});

it("deduplicates destination handles across devices and enforces environment isolation", async () => {
  const alternate = asAdult(OTHER_ID, "sess_Other1");
  const other = await register(alternate, "android");
  const results = await Promise.allSettled([
    update(tokenA),
    update(tokenA.replace("Expo", "Exponent"), target(other), alternate),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results).toContainEqual({
    status: "rejected",
    reason: expect.objectContaining({ data: { code: "call_push_token_conflict" } }),
  });
  const winner = results.find((result) => result.status === "fulfilled");
  if (!winner) throw new Error("Expected a registered device");
  const registered = winner.value;
  const reference = privateTarget(registered);

  vi.stubEnv("APP_ENV", "development");
  const devDevice = await register(owner, "ios", "development");
  const devTarget = { ...target(devDevice), environment: "development" } as const;
  expect(await resolve(reference)).toBeNull();
  expect(await resolve({ ...reference, environment: "development" })).toBeNull();
  expect(await clear(reference)).toBe(false);
  await expect(update(tokenA, devTarget)).rejects.toMatchObject({
    data: { code: "call_push_token_conflict" },
  });
  expect(await update(tokenB, devTarget)).toMatchObject({ hasPushReference: true });

  vi.stubEnv("APP_ENV", "test");
  expect(await clear(reference)).toBe(true);
  expect(await clear(reference)).toBe(false);
  const released = registered.deviceId === phone.deviceId ? other : phone;
  expect(
    await update(
      tokenA,
      target(released),
      released.deviceId === phone.deviceId ? owner : alternate,
    ),
  ).toMatchObject({ hasPushReference: true });
});

it("rejects malformed input, fails closed on crypto errors and rolls back a failed swap", async () => {
  await expect(update("ExpoPushToken[invalid input] ")).rejects.toMatchObject({
    data: { code: "call_push_token_invalid" },
  });
  const first = await update(tokenA);
  const reference = privateTarget();
  const before = db.snapshot();
  vi.stubEnv("CALL_PUSH_REGISTRATION_KEY", "invalid");
  await expect(update(tokenB, target(first))).rejects.toMatchObject({
    data: { code: "call_push_unavailable" },
  });
  await expect(resolve(reference)).rejects.toMatchObject({
    data: { code: "call_push_unavailable" },
  });
  vi.stubEnv("CALL_PUSH_REGISTRATION_KEY", key);

  vi.spyOn(db.db, "insert").mockRejectedValueOnce(new Error("synthetic audit failure"));
  await expect(update(tokenB, target(first))).rejects.toThrow("synthetic audit failure");
  expect(db.snapshot()).toEqual(before);
  expect(await resolve(reference)).toEqual({ ...scope, token: tokenA });

  const secondDevice = await register(asAdult(OWNER_ID, "sess_Owner2"));
  const destination = db.tables.trustedDevices[0].callPushDestination;
  await db.db.patch(phone.deviceId, { callPushDestination: undefined, pushTokenRef: undefined });
  await db.db.patch(secondDevice.deviceId, {
    callPushDestination: destination,
    pushTokenRef: reference.pushTokenRef,
  });
  await expect(resolve(reference)).rejects.toMatchObject({
    data: { code: "call_push_unavailable" },
  });
});

it("rechecks adult authority at commit and withholds a destination while child mode is active", async () => {
  const registered = await update(tokenA);
  const reference = privateTarget();
  const lock = () => {
    db.tables.childModeLocks.push({
      _id: "synthetic-lock",
      userId: OWNER_ID,
      sessionHash: db.tables.trustedDevices[0].sessionBindingHash,
    });
  };
  await expect(
    push.update._handler(actionContext(owner, lock), {
      ...target(registered),
      expoPushToken: tokenB,
    }),
  ).rejects.toMatchObject({ data: { code: "child_mode_locked" } });
  await expect(update(null, target(registered))).rejects.toMatchObject({
    data: { code: "child_mode_locked" },
  });
  expect(await resolve(reference)).toBeNull();
  db.tables.childModeLocks.length = 0;
  expect(await resolve(reference)).toEqual({ ...scope, token: tokenA });
});

it("removes sealed data on device revoke and account cleanup without touching other accounts", async () => {
  const registered = await update(tokenA);
  const reference = privateTarget();
  const revoked = await db.runMutation(() => devices.revoke._handler(owner, target(registered)));
  expect(await resolve(reference)).toBeNull();
  expect(await clear(reference)).toBe(false);
  expect(db.tables.trustedDevices[0]).not.toHaveProperty("callPushDestination");
  expect(db.tables.trustedDevices[0]).not.toHaveProperty("lastCallPushRegistrationVersion");
  await expect(update(tokenA, target(registered))).rejects.toMatchObject({
    data: { code: "device_revoked" },
  });
  await expect(update(null, target(registered))).rejects.toMatchObject({
    data: { code: "device_revoked" },
  });
  expect(await db.runMutation(() => devices.revoke._handler(owner, target(registered)))).toEqual(
    revoked,
  );

  const tablet = asAdult(OWNER_ID, "sess_Owner2");
  const tabletDevice = await register(tablet, "android");
  await update(tokenA, target(tabletDevice), tablet);
  const tabletRef = privateTarget(tabletDevice);
  const alternate = asAdult(OTHER_ID, "sess_Other1");
  const other = await register(alternate);
  await update(tokenB, target(other), alternate);
  const otherRef = privateTarget(other);
  await db.db.patch(OWNER_ID, { status: "disabled" });
  expect(await resolve(tabletRef)).toBeNull();
  const scheduler = { runAt: vi.fn(async () => {}) };
  const job = { ...scope, userId: OWNER_ID };
  const cleanup = () =>
    db.runMutation(() => revokeAccountDevicePage({ ...asAdult(null), scheduler }, job, ISSUED_AT));
  expect(await cleanup()).toEqual({ state: "verified", teardownsScheduled: 1 });
  expect(await cleanup()).toEqual({ state: "verified", teardownsScheduled: 0 });
  expect(scheduler.runAt).toHaveBeenCalledTimes(1);
  expect(await clear(tabletRef)).toBe(false);
  expect(await db.db.get(tabletDevice.deviceId)).not.toHaveProperty("callPushDestination");
  expect(await resolve(otherRef)).toEqual({ ...scope, token: tokenB });
});

it("rejects a registration sealed before account quarantine and denies writes after device cleanup proof", async () => {
  const sid = "sess_Deletion";
  const adult = asAdult(INVITED_ID, sid);
  const device = await register(adult);
  const previous = await update(tokenA, target(device), adult);
  const reference = privateTarget(device);
  const other = await update(tokenB);
  const otherReference = privateTarget(other);
  vi.stubEnv("APP_ENV", "development");
  const devDevice = await register(adult, "ios", "development");
  await update(
    "ExpoPushToken[synthetic_destination_dev]",
    { ...target(devDevice), environment: "development" },
    adult,
  );
  vi.stubEnv("APP_ENV", "test");
  const untouched = await Promise.all([db.db.get(other.deviceId), db.db.get(devDevice.deviceId)]);

  const signingKey = "synthetic-account-proof-signing-key-test-only";
  const requestId = "fda31c24-cfdb-4bfe-9dc5-b07d14408873";
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", signingKey);
  const recentAuthProof = await issueRecentAuthProof({
    key: signingKey,
    identity: { issuer, subject: identityFor(INVITED_ID).subject, sid },
    ...scope,
    action: "accountDeletion:request",
    payload: { requestId },
    claims: { fva: [0, -1], iat: ISSUED_AT / 1000 - 5, exp: ISSUED_AT / 1000 + 110 },
    nowMs: ISSUED_AT,
  });
  if (!recentAuthProof) throw new Error("Expected a synthetic recent authentication proof");
  const quarantine = vi.fn(async (pending: Commit) => {
    expect(pending.sealed?.pushTokenRef).toMatch(/^pushref_[a-f0-9]{32}$/);
    const before = await db.db.get(device.deviceId);
    expect(await resolve(reference)).toEqual({ ...scope, token: tokenA });
    expect(
      await db.runMutation(() => deletion.request._handler(adult, { requestId, recentAuthProof })),
    ).toEqual({ state: "quarantined", version: 1 });
    expect(await db.db.get(device.deviceId)).toEqual(before);
    expect(await resolve(reference)).toBeNull();
  });
  const denied = { data: { code: "adult_not_registered" } };
  await expect(
    push.update._handler(actionContext(adult, quarantine), {
      ...target(previous),
      expoPushToken: "ExpoPushToken[synthetic_destination_pending]",
    }),
  ).rejects.toMatchObject(denied);
  expect(quarantine).toHaveBeenCalledTimes(1);
  expect(await db.db.get(device.deviceId)).toMatchObject({
    status: "active",
    version: previous.version,
    pushTokenRef: reference.pushTokenRef,
  });

  const scheduler = {
    runAfter: vi.fn<JobContext["scheduler"]["runAfter"]>().mockResolvedValue(undefined),
    runAt: vi.fn<JobContext["scheduler"]["runAt"]>().mockResolvedValue(undefined),
  };
  const jobContext = { ...asAdult(null), scheduler };
  for (const operation of ["removePreferences", "removeDevices"] as const) {
    await db.runMutation(() => jobs.recoverDue._handler(jobContext, {}));
    const scheduled = scheduler.runAfter.mock.lastCall;
    if (!scheduled) throw new Error(`Expected a scheduled ${operation} claim`);
    const [delay, ref, claim] = scheduled;
    expect(delay).toBe(0);
    expect(getFunctionName(ref)).toBe(`accountDeletionJobs:${operation}`);
    await db.runMutation(() => jobs[operation]._handler(jobContext, claim));
    if (operation === "removePreferences") vi.setSystemTime(ISSUED_AT + 1);
  }
  expect(scheduler.runAfter).toHaveBeenCalledTimes(2);
  expect(scheduler.runAt).toHaveBeenCalledTimes(1);
  expect(db.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    devicesRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 1, teardownsScheduled: 1 },
  });
  const revoked = await db.db.get(device.deviceId);
  expect(revoked).toMatchObject({ status: "revoked", version: previous.version + 1 });
  for (const field of ["pushTokenRef", "callPushDestination", "lastCallPushRegistrationVersion"]) {
    expect(revoked).not.toHaveProperty(field);
  }

  const afterProof = db.snapshot();
  const [[sealedCommit]] = quarantine.mock.calls;
  await expect(
    db.runMutation(() => push.commit._handler(adult, sealedCommit)),
  ).rejects.toMatchObject(denied);
  const currentTarget = target(previous, previous.version + 1);
  await expect(update(tokenA, currentTarget, adult)).rejects.toMatchObject(denied);
  await expect(update(null, currentTarget, adult)).rejects.toMatchObject(denied);
  await expect(register(asAdult(INVITED_ID, "sess_NewAfterProof"))).rejects.toMatchObject({
    code: "adult_not_registered",
  });
  expect(await resolve(reference)).toBeNull();
  expect(await clear(reference)).toBe(false);
  expect(await resolve(otherReference)).toEqual({ ...scope, token: tokenB });
  expect(await Promise.all([db.db.get(other.deviceId), db.db.get(devDevice.deviceId)])).toEqual(
    untouched,
  );
  expect(db.snapshot()).toEqual(afterProof);
});

it("keeps legacy opaque references unreadable and permits safe replacement and removal", async () => {
  const legacy = { ...scope, pushTokenRef: `pushref_${"b".repeat(32)}` };
  const added = await db.runMutation(() =>
    devices.setPushReference._handler(owner, { ...target(), pushTokenRef: legacy.pushTokenRef }),
  );
  expect(await resolve(legacy)).toBeNull();
  expect(await clear(legacy)).toBe(false);
  const addedPrivate = await update(tokenA, target(added));
  const reference = privateTarget();
  expect(await resolve(reference)).toEqual({ ...scope, token: tokenA });
  await db.runMutation(() =>
    devices.setPushReference._handler(owner, { ...target(addedPrivate), pushTokenRef: null }),
  );
  expect(await resolve(reference)).toBeNull();
  expect(db.tables.trustedDevices[0]).not.toHaveProperty("callPushDestination");
});
