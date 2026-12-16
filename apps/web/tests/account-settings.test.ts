import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betaContext, GRANT_END, loadBetaHandlers } from "./fixtures/betaGrants";
import { CALLER_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  DISABLED_ID,
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  OWNER_MEMBERSHIP_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { queryGeneric, mutationGeneric, internalMutationGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    query: queryGeneric,
    mutation: mutationGeneric,
    internalMutation: internalMutationGeneric,
  };
});

type Handler<Args, Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
  exportArgs: () => string;
  exportReturns: () => string;
};
type EnvironmentArgs = { environment: "test" | "preview" | "production" };
type Preferences = { version: number; storyReminders: boolean };
type UpdateArgs = EnvironmentArgs & { expectedVersion: number; storyReminders: boolean };
type CreditSummary = { source: "beta" | "legacy"; available: number; expiresAt: number | null };

const { notifications, updateNotifications, credits } = await vi.importActual<{
  notifications: Handler<EnvironmentArgs, Preferences>;
  updateNotifications: Handler<UpdateArgs, Preferences>;
  credits: Handler<{ familyId: string }, CreditSummary | null>;
}>("../../../convex/accountSettings");
const beta = await loadBetaHandlers();
const family = { familyId: FAMILY_ID };
const testEnv = { environment: "test" } as const;
const defaultPreferences = { version: 0, storyReminders: false };
const optedIn = { version: 1, storyReminders: true };

let fixture: ReturnType<typeof createCallFixture>;

beforeEach(() => {
  fixture = createCallFixture();
  vi.stubEnv("APP_ENV", "test");
  vi.spyOn(Date, "now").mockReturnValue(ISSUED_AT);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function update(args: UpdateArgs, ctx = fixture.caller) {
  return fixture.runMutation(() => updateNotifications._handler(ctx, args));
}

describe("adult notification preferences", () => {
  it("defaults to opt-out without writing, and can read back an opt-in from another adult session", async () => {
    expect(await notifications._handler(fixture.caller, testEnv)).toEqual(defaultPreferences);
    expect(await update({ ...testEnv, expectedVersion: 0, storyReminders: false })).toEqual(
      defaultPreferences,
    );
    expect(fixture.db.calls.insert).toEqual([]);

    const command = { ...testEnv, expectedVersion: 0, storyReminders: true };
    expect(await update(command)).toEqual(optedIn);
    expect(await notifications._handler(fixture.bind(OWNER_ID, "sess_Second"), testEnv)).toEqual(
      optedIn,
    );
    expect(fixture.db.calls.insert).toEqual([
      expect.objectContaining({
        table: "accountNotificationPreferences",
        value: { adultUserId: OWNER_ID, environment: "test", schemaVersion: 1, ...optedIn },
      }),
    ]);
  });

  it("applies a duplicate first write once and rejects different or older stale commands", async () => {
    const enable = { ...testEnv, expectedVersion: 0, storyReminders: true };
    expect(await Promise.all([update(enable), update(enable)])).toEqual([optedIn, optedIn]);
    expect(fixture.tables.accountNotificationPreferences).toHaveLength(1);
    await expect(update({ ...enable, storyReminders: false })).rejects.toMatchObject({
      data: { code: "notification_version_conflict" },
    });

    const disable = { ...testEnv, expectedVersion: 1, storyReminders: false };
    const optedOut = { version: 2, storyReminders: false };
    expect(await update(disable)).toEqual(optedOut);
    expect(await update(disable)).toEqual(optedOut);
    expect(await update({ ...disable, expectedVersion: 2 })).toEqual(optedOut);
    await expect(update(enable)).rejects.toMatchObject({
      data: { code: "notification_version_conflict" },
    });
    expect(fixture.db.calls.patch).toHaveLength(1);
    expect(await notifications._handler(fixture.caller, testEnv)).toEqual(optedOut);

    const optedInAgain = { version: 3, storyReminders: true };
    expect(await update({ ...enable, expectedVersion: 2 })).toEqual(optedInAgain);
    await expect(update(enable)).rejects.toMatchObject({
      data: { code: "notification_version_conflict" },
    });
    expect(await notifications._handler(fixture.caller, testEnv)).toEqual(optedInAgain);
  });

  it.each([-1, 0.5, 1, Number.NaN, Infinity])(
    "rejects invalid or future version %s",
    async (version) => {
      await expect(
        update({ ...testEnv, expectedVersion: version, storyReminders: true }),
      ).rejects.toMatchObject({
        data: { code: "notification_version_conflict" },
      });
      expect(fixture.db.calls.insert).toEqual([]);
    },
  );

  it("isolates preferences by authenticated adult and deployment environment", async () => {
    await update({ ...testEnv, expectedVersion: 0, storyReminders: true });
    expect(await notifications._handler(fixture.recipient, testEnv)).toEqual(defaultPreferences);
    const preview = { environment: "preview" } as const;
    await expect(notifications._handler(fixture.caller, preview)).rejects.toMatchObject({
      data: { code: "notification_environment_mismatch" },
    });
    await expect(
      update({ ...preview, expectedVersion: 0, storyReminders: true }),
    ).rejects.toMatchObject({ data: { code: "notification_environment_mismatch" } });

    vi.stubEnv("APP_ENV", "preview");
    expect(await notifications._handler(fixture.caller, preview)).toEqual(defaultPreferences);
    expect(await update({ ...preview, expectedVersion: 0, storyReminders: true })).toEqual(optedIn);
    vi.stubEnv("APP_ENV", "test");
    expect(await notifications._handler(fixture.caller, testEnv)).toEqual(optedIn);
    expect(
      fixture.tables.accountNotificationPreferences.map(({ environment }) => environment),
    ).toEqual(["test", "preview"]);
  });

  it("exposes only the optional preference and limits opt-out writes to its own row", async () => {
    const args = JSON.parse(updateNotifications.exportArgs());
    expect(args).toMatchObject({
      type: "object",
      value: { storyReminders: { fieldType: { type: "boolean" } } },
    });
    expect(Object.keys(args.value).sort()).toEqual([
      "environment",
      "expectedVersion",
      "storyReminders",
    ]);
    expect(Object.keys(JSON.parse(notifications.exportReturns()).value).sort()).toEqual([
      "storyReminders",
      "version",
    ]);

    await update({ ...testEnv, expectedVersion: 0, storyReminders: true });
    const {
      accountNotificationPreferences: [row],
      ...before
    } = fixture.snapshot();
    expect(await update({ ...testEnv, expectedVersion: 1, storyReminders: false })).toEqual({
      version: 2,
      storyReminders: false,
    });
    const {
      accountNotificationPreferences: [stored],
      ...after
    } = fixture.snapshot();
    // Mandatory consent, privacy, security, recording and deletion decisions have no settings flag.
    expect(after).toEqual(before);
    expect(stored).toEqual({ ...row, version: 2, storyReminders: false });
  });

  it("honors the child-mode lock for all settings operations", async () => {
    fixture.tables.childModeLocks = [
      {
        _id: "settings-child-mode-lock",
        userId: OWNER_ID,
        sessionHash: createHash("sha256")
          .update(JSON.stringify(["https://synthetic.example", CALLER_SESSION]))
          .digest("hex"),
      },
    ];
    await expect(notifications._handler(fixture.caller, testEnv)).rejects.toMatchObject({
      code: "child_mode_locked",
    });
    await expect(
      update({ ...testEnv, expectedVersion: 0, storyReminders: true }),
    ).rejects.toMatchObject({ code: "child_mode_locked" });
    await expect(credits._handler(fixture.caller, family)).rejects.toMatchObject({
      code: "child_mode_locked",
    });
    await expect(notifications._handler(fixture.asAdult(OWNER_ID), testEnv)).rejects.toMatchObject({
      code: "child_mode_session_unavailable",
    });
    expect(fixture.db.calls.insert).toEqual([]);
    expect(await notifications._handler(fixture.bind(OWNER_ID, "sess_Second"), testEnv)).toEqual(
      defaultPreferences,
    );
  });

  it.each([
    [null, "authentication_required"],
    [DISABLED_ID, "adult_not_registered"],
  ])("denies unauthorized settings calls for %s", async (actor, code) => {
    const ctx = fixture.asAdult(actor);
    await expect(notifications._handler(ctx, testEnv)).rejects.toMatchObject({ code });
    await expect(
      updateNotifications._handler(ctx, { ...testEnv, expectedVersion: 0, storyReminders: true }),
    ).rejects.toMatchObject({ code });
    await expect(credits._handler(ctx, family)).rejects.toMatchObject({ code });
    expect(fixture.db.calls.insert).toEqual([]);
  });
});

describe("family owner credit summary", () => {
  it("accepts only a family ID and denies guardians, unrelated adults and inactive owners", async () => {
    expect(Object.keys(JSON.parse(credits.exportArgs()).value)).toEqual(["familyId"]);
    const denial = { data: { code: "account_settings_owner_required" } };
    for (const actor of [GUARDIAN_ID, OTHER_ID]) {
      await expect(credits._handler(fixture.asAdult(actor), family)).rejects.toMatchObject(denial);
    }
    await expect(credits._handler(fixture.caller, { familyId: "missing" })).rejects.toMatchObject(
      denial,
    );
    await fixture.db.patch(OWNER_MEMBERSHIP_ID, { status: "revoked" });
    await expect(credits._handler(fixture.caller, family)).rejects.toMatchObject(denial);
  });

  it("reports legacy availability net of holds and returns null for an inactive legacy plan", async () => {
    expect(await credits._handler(fixture.caller, family)).toEqual({
      source: "legacy",
      available: 1,
      expiresAt: null,
    });
    await fixture.db.insert("chapterCreditAccounts", {
      ownerUserId: OWNER_ID,
      reserved: 1,
      consumed: 0,
      released: 0,
      refunded: 0,
    });
    expect(await credits._handler(fixture.caller, family)).toEqual({
      source: "legacy",
      available: 0,
      expiresAt: null,
    });
    await fixture.db.patch("entitlement-owner", { active: false });
    expect(await credits._handler(fixture.caller, family)).toBeNull();
  });

  it("uses the beta balance and expiry and gives no legacy fallback at the expiry boundary", async () => {
    const grant = await fixture.runMutation(() =>
      beta.issue._handler(betaContext(fixture.db), {
        ...family,
        ...testEnv,
        ownerUserId: OWNER_ID,
        operationId: "synthetic-settings-beta",
        credits: 3,
        storageLimitBytes: 1_000_000,
        expiresAt: GRANT_END,
      }),
    );
    if (!grant) throw new Error("Expected a synthetic beta grant");
    await fixture.db.patch(grant.grantId, { reserved: 1 });
    const before = fixture.snapshot();
    expect(await credits._handler(fixture.caller, family)).toEqual({
      source: "beta",
      available: 2,
      expiresAt: GRANT_END,
    });
    vi.stubEnv("APP_ENV", "production");
    expect(await credits._handler(fixture.caller, family)).toBeNull();
    vi.stubEnv("APP_ENV", "test");
    vi.mocked(Date.now).mockReturnValue(GRANT_END);
    expect(await credits._handler(fixture.caller, family)).toBeNull();
    expect(fixture.snapshot()).toEqual(before);
  });
});
