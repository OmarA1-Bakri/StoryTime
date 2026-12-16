import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Scope = { environment: "development" | "test" };
type Handler<Args> = {
  _handler: (ctx: TestContext, args: Args) => Promise<unknown>;
  exportArgs: () => string;
  exportReturns: () => string;
};

const { current, register } = await vi.importActual<{
  current: Handler<Scope> & { isQuery: boolean; isPublic: boolean };
  register: Handler<Scope & { platform: "ios" }>;
}>("../../../convex/devices");

const scope = { environment: "test" } as const;
const sid = "sess_SyntheticPhone";
const issuer = "https://synthetic.clerk.example";
let db: ReturnType<typeof createInvitationFixture>;
let owner: TestContext;

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  db = createInvitationFixture({ trustedDevices: [], childModeLocks: [] });
  owner = db.asAdult(OWNER_ID, { issuer, sid });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function registerPhone(ctx = owner, environment: Scope["environment"] = "test") {
  return register._handler(ctx, { environment, platform: "ios" });
}

async function expectRepeatedRead(expected: unknown, args: Scope = scope) {
  const rowsBefore = db.snapshot();
  const { insert, patch, replace, delete: deletes } = db.db.calls;
  const countsBefore = [insert.length, patch.length, replace.length, deletes.length];

  await expect(current._handler(owner, args)).resolves.toStrictEqual(expected);
  vi.setSystemTime(ISSUED_AT + 1_000);
  await expect(current._handler(owner, args)).resolves.toStrictEqual(expected);
  expect(db.snapshot()).toStrictEqual(rowsBefore);
  expect([insert.length, patch.length, replace.length, deletes.length]).toEqual(countsBefore);
}

it("registers a public query with development/test arguments and a nullable device summary", () => {
  expect(current.isQuery).toBe(true);
  expect(current.isPublic).toBe(true);
  expect(JSON.parse(current.exportArgs())).toEqual({
    type: "object",
    value: {
      environment: {
        fieldType: {
          type: "union",
          value: [
            { type: "literal", value: "development" },
            { type: "literal", value: "test" },
          ],
        },
        optional: false,
      },
    },
  });
  expect(JSON.parse(current.exportReturns())).toEqual({
    type: "union",
    value: [JSON.parse(register.exportReturns()), { type: "null" }],
  });
});

it.each(["development", "test"] as const)(
  "returns only the current bound device summary in %s, with zero writes",
  async (environment) => {
    vi.stubEnv("APP_ENV", environment);
    await registerPhone(owner, environment);
    await registerPhone(db.asAdult(OWNER_ID, { issuer, sid: "sess_SyntheticTablet" }), environment);
    const [phone] = db.tables.trustedDevices;
    await db.db.patch(phone._id, {
      pushTokenRef: "synthetic-reference-placeholder",
      callPushDestination: {
        schemaVersion: 1,
        ciphertext: "synthetic-ciphertext-placeholder",
      },
      lastCallPushRegistrationVersion: 2,
      version: 2,
    });

    await expectRepeatedRead(
      {
        deviceId: phone._id,
        platform: "ios",
        status: "active",
        version: 2,
        hasPushReference: true,
        createdAt: ISSUED_AT,
        lastSeenAt: ISSUED_AT,
        revokedAt: null,
      },
      { environment },
    );
  },
);

it("returns null without creating a device when the session has no binding", async () => {
  await registerPhone(db.asAdult(OWNER_ID, { issuer, sid: "sess_SyntheticTablet" }));
  await expectRepeatedRead(null);
});

it("returns null without changing an existing revoked binding", async () => {
  await registerPhone();
  await db.db.patch(db.tables.trustedDevices[0]._id, {
    status: "revoked",
    revokedAt: ISSUED_AT,
    version: 2,
  });
  await expectRepeatedRead(null);
});

it("rejects a binding owned by a different adult", async () => {
  await registerPhone(db.asAdult(OTHER_ID, { issuer, sid }));
  await expect(current._handler(owner, scope)).rejects.toMatchObject({
    data: { code: "device_binding_conflict" },
  });
});

it("rejects duplicate bindings even if only one binding is active", async () => {
  await registerPhone();
  await db.db.insert("trustedDevices", { ...db.tables.trustedDevices[0], status: "revoked" });
  await expect(current._handler(owner, scope)).rejects.toMatchObject({
    data: { code: "device_binding_conflict" },
  });
});

it("rejects an unauthenticated caller or a missing verified session claim", async () => {
  await expect(current._handler(db.asAdult(null), scope)).rejects.toMatchObject({
    code: "authentication_required",
  });
  await expect(current._handler(db.asAdult(OWNER_ID), scope)).rejects.toMatchObject({
    data: { code: "device_session_required" },
  });
});

it("rejects a child-locked session with an active device", async () => {
  await registerPhone();
  await db.db.insert("childModeLocks", {
    userId: OWNER_ID,
    sessionHash: db.tables.trustedDevices[0].sessionBindingHash,
  });
  await expect(current._handler(owner, scope)).rejects.toMatchObject({
    code: "child_mode_locked",
  });
});

it("rejects a quarantined adult before device cleanup", async () => {
  await registerPhone();
  await db.db.patch(OWNER_ID, { status: "disabled", updatedAt: ISSUED_AT });
  await expect(current._handler(owner, scope)).rejects.toMatchObject({
    code: "adult_not_registered",
  });
});

it.each(["development", "preview", "production", undefined])(
  "rejects a test request when APP_ENV is %s",
  async (environment) => {
    await registerPhone();
    vi.stubEnv("APP_ENV", environment);
    await expect(current._handler(owner, scope)).rejects.toMatchObject({
      data: { code: "device_environment_mismatch" },
    });
  },
);
