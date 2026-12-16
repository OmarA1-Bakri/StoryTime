import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betaContext, GRANT_END, loadBetaHandlers } from "./fixtures/betaGrants";
import { createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  ISSUED_AT,
  OWNER_ID,
  STRANGER_ID,
  type Database,
  type Row,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Context = { db: Database };
type Scope = { familyId: string; ownerUserId: string; environment: string };
type Handler<Args, Result> = {
  isInternal?: boolean;
  isPublic?: boolean;
  isQuery?: boolean;
  isMutation?: boolean;
  _handler: (ctx: Context, args: Args) => Promise<Result>;
};
const quota = await vi.importActual<{
  getQuota: Handler<{ userId: string }, Row | null>;
  setQuota: Handler<{ userId: string; usedBytes: number; limitBytes: number }, string>;
}>("../../../convex/quotaOps");
const plans = await vi.importActual<{
  upsertManualPlan: Handler<Record<string, unknown>, string>;
  getForUser: Handler<{ userId: string }, Row | null>;
}>("../../../convex/planLimits");
const credits = await vi.importActual<{
  resolveFamilyChapterEntitlement: (ctx: Context, scope: Scope, now: number) => Promise<unknown>;
}>("../../../convex/lib/chapterCredits");
const beta = await loadBetaHandlers();
const scope = { familyId: FAMILY_ID, ownerUserId: OWNER_ID, environment: "test" };
const planArgs = {
  userId: OWNER_ID,
  plan: "family",
  storageLimitBytes: 1_000_000,
  weeklyAdventureCredits: 1,
  remainingAdventureCredits: 1,
  visualTier: "basic",
};

let fixture: ReturnType<typeof createCallFixture>;
const resolve = (wanted = scope, now = ISSUED_AT) =>
  credits.resolveFamilyChapterEntitlement(fixture, wanted, now);

beforeEach(() => {
  fixture = createCallFixture();
  vi.stubEnv("APP_ENV", "test");
  vi.spyOn(Date, "now").mockReturnValue(ISSUED_AT);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("legacy quota registration", () => {
  it.each([
    ["getQuota", quota.getQuota, "isQuery"],
    ["setQuota", quota.setQuota, "isMutation"],
    ["getForUser", plans.getForUser, "isQuery"],
    ["upsertManualPlan", plans.upsertManualPlan, "isMutation"],
  ] as const)("registers %s for internal use only", (_, handler, kind) => {
    expect(handler.isInternal).toBe(true);
    expect(handler.isPublic).toBeUndefined();
    expect(handler[kind]).toBe(true);
  });

  it("does not expose a standalone credit decrement", () => {
    expect(plans).not.toHaveProperty("spendAdventureCredit");
    expect(quota).not.toHaveProperty("spendAdventureCredit");
  });
});

const quotaArgs = { userId: OWNER_ID, usedBytes: 0, limitBytes: 100 };
const setQuota = (args: typeof quotaArgs) =>
  fixture.runMutation(() => quota.setQuota._handler(fixture, args));
const upsert = (args: typeof planArgs) =>
  fixture.runMutation(() => plans.upsertManualPlan._handler(fixture, args));

async function expectNoWrites(run: () => Promise<string>, code: string) {
  const saved = structuredClone(fixture.tables);
  const { insert, patch, replace, delete: removed } = fixture.db.calls;
  const writes = () => [insert.length, patch.length, replace.length, removed.length];
  const before = writes();
  await expect(run()).rejects.toMatchObject({ code });
  expect(writes()).toEqual(before);
  expect(fixture.tables).toEqual(saved);
}

describe("legacy storage quota", () => {
  it("reads only the requested user's saved quota", async () => {
    const id = await setQuota(quotaArgs);
    expect(await quota.getQuota._handler(fixture, { userId: STRANGER_ID })).toBeNull();
    expect(await quota.getQuota._handler(fixture, { userId: OWNER_ID })).toMatchObject({
      ...quotaArgs,
      _id: id,
      lastCalculatedAt: ISSUED_AT,
      createdAt: ISSUED_AT,
      updatedAt: ISSUED_AT,
    });
  });

  it("inserts per user and updates only the matching row in place", async () => {
    const other = { ...quotaArgs, userId: STRANGER_ID, usedBytes: 5 };
    const otherId = await setQuota(other);
    const id = await setQuota(quotaArgs);
    expect(id).not.toBe(otherId);
    const update = { ...quotaArgs, usedBytes: 20, limitBytes: 200 };
    expect(await setQuota(update)).toBe(id);
    expect(fixture.tables.storageUsage).toMatchObject([
      { ...other, _id: otherId },
      { ...update, _id: id },
    ]);
  });

  it.each([
    [{ usedBytes: -1 }, "invalid_used_bytes"],
    [{ limitBytes: 0 }, "invalid_limit_bytes"],
    [{ limitBytes: -1 }, "invalid_limit_bytes"],
  ] as const)("rejects %j without writing", async (invalid, code) => {
    await setQuota(quotaArgs);
    await expectNoWrites(() => setQuota({ ...quotaArgs, ...invalid }), code);
  });
});

const denied = { canDownload: false, canCloudBackup: false, canRemaster: false };
const stale = { canDownload: true, canCloudBackup: true, canRemaster: true };

describe("legacy manual plans", () => {
  it.each(["free", "family", "pro", "vault"])(
    "preserves %s limits on insert and update without granting commercial access",
    async (plan) => {
      const other = structuredClone(fixture.tables.entitlements[0]);
      const args = { ...planArgs, userId: STRANGER_ID, plan };
      expect(await plans.getForUser._handler(fixture, { userId: STRANGER_ID })).toBeNull();
      const id = await upsert(args);
      const metadata = { _id: id, provider: "manual", active: true, updatedAt: ISSUED_AT };
      expect(fixture.tables.entitlements).toMatchObject([
        other,
        { ...args, ...metadata, ...denied },
      ]);
      Object.assign(fixture.tables.entitlements[1], stale);
      const update = {
        ...args,
        storageLimitBytes: 200,
        weeklyAdventureCredits: 3,
        remainingAdventureCredits: 0,
        visualTier: "best",
      };
      expect(await upsert(update)).toBe(id);
      const expected = { ...update, ...metadata, ...denied };
      expect(fixture.tables.entitlements).toMatchObject([other, expected]);
      expect(await plans.getForUser._handler(fixture, { userId: STRANGER_ID })).toMatchObject(
        expected,
      );
    },
  );

  it.each(["free", "family", "pro", "vault"])(
    "masks stale %s flags on both reads without modifying storage",
    async (plan) => {
      const args = { ...planArgs, plan };
      await upsert(args);
      Object.assign(fixture.tables.entitlements[0], stale);
      expect(await plans.getForUser._handler(fixture, { userId: OWNER_ID })).toMatchObject({
        ...args,
        ...denied,
      });
      expect(await resolve()).toMatchObject({ source: "legacy", available: 1, ...denied });
      expect(fixture.tables.entitlements[0]).toMatchObject(stale);
    },
  );

  it.each([
    [{ storageLimitBytes: 0 }, "invalid_storage_limit"],
    [{ storageLimitBytes: -1 }, "invalid_storage_limit"],
    [{ storageLimitBytes: 1.5 }, "invalid_storage_limit"],
    [{ weeklyAdventureCredits: -1 }, "invalid_weekly_credits"],
    [{ weeklyAdventureCredits: 0.5 }, "invalid_weekly_credits"],
    [{ remainingAdventureCredits: -1 }, "invalid_remaining_credits"],
    [{ remainingAdventureCredits: Number.MAX_SAFE_INTEGER + 1 }, "invalid_remaining_credits"],
  ] as const)("rejects %j without writing", async (invalid, code) => {
    await upsert(planArgs);
    await expectNoWrites(() => upsert({ ...planArgs, ...invalid }), code);
  });
});

describe("legacy entitlement isolation", () => {
  it("reads only an unambiguous legacy allowance and denies synthetic commercial capabilities", async () => {
    fixture.tables.entitlements[0].canDownload = true;
    fixture.tables.entitlements[0].canCloudBackup = true;
    fixture.tables.entitlements[0].canRemaster = true;
    expect(await resolve()).toMatchObject({
      source: "legacy",
      available: 1,
      canDownload: false,
      canCloudBackup: false,
      canRemaster: false,
    });
    fixture.tables.entitlements.push({ ...fixture.tables.entitlements[0], _id: "duplicate-plan" });
    expect(await resolve()).toBeNull();
    expect(await plans.getForUser._handler(fixture, { userId: OWNER_ID })).toBeNull();
    fixture.tables.entitlements.pop();
    fixture.tables.families.push({ ...fixture.tables.families[0], _id: "same-owner-family" });
    expect(await resolve()).toBeNull();
    expect(await resolve({ ...scope, familyId: "same-owner-family" })).toBeNull();
  });

  it("isolates household and environment, rejecting legacy upserts after managing a grant", async () => {
    const result = await fixture.runMutation(() =>
      beta.issue._handler(betaContext(fixture.db), {
        ...scope,
        operationId: "grant-issue-test",
        expiresAt: GRANT_END,
        credits: 1,
        storageLimitBytes: 1_000_000,
      }),
    );
    expect(result).toMatchObject({ status: "active" });
    fixture.tables.families.push({ ...fixture.tables.families[0], _id: "same-owner-family" });
    expect(await resolve()).toMatchObject({
      source: "beta",
      grantId: result?.grantId,
      available: 1,
    });
    expect(await resolve({ ...scope, familyId: "same-owner-family" })).toBeNull();
    expect(await resolve({ ...scope, environment: "development" })).toBeNull();
    expect(await resolve(scope, GRANT_END)).toBeNull();
    expect(await plans.getForUser._handler(fixture, { userId: OWNER_ID })).toBeNull();
    await expect(
      fixture.runMutation(() => plans.upsertManualPlan._handler(fixture, planArgs)),
    ).rejects.toMatchObject({ code: "managed_beta_grant" });
    expect(fixture.tables.entitlements[0].remainingAdventureCredits).toBe(1);
    fixture.tables.betaGrants.push({ ...fixture.tables.betaGrants[0], _id: "duplicate-beta" });
    expect(await resolve()).toBeNull();
  });

  it("rejects a legacy upsert that replenishes an allowance already governed by the ledger", async () => {
    fixture.tables.entitlements[0].remainingAdventureCredits = 0;
    fixture.tables.chapterCreditLedger = [{ _id: "settled-legacy", ownerUserId: OWNER_ID }];
    await expect(
      fixture.runMutation(() => plans.upsertManualPlan._handler(fixture, planArgs)),
    ).rejects.toMatchObject({ code: "legacy_credit_pool_in_use" });
    expect(fixture.tables.entitlements[0].remainingAdventureCredits).toBe(0);
  });
});
