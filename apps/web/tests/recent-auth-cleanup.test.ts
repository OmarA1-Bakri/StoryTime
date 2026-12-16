import { issueRecentAuthProof, type RecentAuthAction } from "@storytime/validators";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  identityFor,
  ISSUED_AT,
  OWNER_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: internalMutationGeneric };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, unknown> };
}>("../../../convex/crons");
const { recentAuthReceiptCleanupLimit, recentAuthReceiptRetentionMs, requireRecentAuthentication } =
  await vi.importActual<{
    recentAuthReceiptCleanupLimit: number;
    recentAuthReceiptRetentionMs: number;
    requireRecentAuthentication: (
      ctx: TestContext,
      timestamp: number,
      command: { action: RecentAuthAction; payload: Record<string, unknown>; proof: string },
    ) => Promise<void>;
  }>("../../../convex/lib/recentAuth");

const cronName = "purge expired verification receipts";
const deadline = ISSUED_AT + recentAuthReceiptRetentionMs;
const issuer = "https://test-clerk.example";
const sid = "sess_synthetic";
const key = "synthetic-cleanup-fixture-key-at-least-32-bytes";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function receipt(id: string, expiresAt: number) {
  return { _id: id, digest: `synthetic-${id}`, expiresAt, createdAt: ISSUED_AT };
}

async function setup(...receipts: ReturnType<typeof receipt>[]) {
  const { purgeExpired } = await vi.importActual<{
    purgeExpired: {
      _handler(ctx: TestContext, args: Record<string, never>): Promise<void>;
      exportArgs(): string;
      isInternal: boolean;
    };
  }>("../../../convex/recentAuthCleanup");
  const fixture = createInvitationFixture({ recentAuthReceipts: receipts });
  return {
    ...fixture,
    purgeExpired,
    runCron: () => fixture.runMutation(() => purgeExpired._handler(fixture.asAdult(null), {})),
  };
}

it("registers a one-minute cron targeting an internal mutation with empty arguments", async () => {
  expect(crons.crons[cronName]).toEqual({
    name: "recentAuthCleanup:purgeExpired",
    args: [{}],
    schedule: { type: "interval", minutes: 1 },
  });
  const { purgeExpired } = await setup();
  expect(purgeExpired.isInternal).toBe(true);
  expect(JSON.parse(purgeExpired.exportArgs())).toEqual({ type: "object", value: {} });
});

it.each(["test", "development"])("expires an idle receipt at its deadline in %s", async (env) => {
  vi.stubEnv("APP_ENV", env);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", undefined);
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", undefined);
  const due = receipt("due", deadline);
  const future = receipt("future", deadline + 1);
  const fixture = await setup(due, future);

  vi.setSystemTime(deadline - 1);
  await fixture.runCron();
  expect(fixture.tables.recentAuthReceipts).toEqual([due, future]);

  vi.setSystemTime(deadline);
  await fixture.runCron();
  await fixture.runCron();
  expect(fixture.tables.recentAuthReceipts).toEqual([future]);
  expect(fixture.db.calls.delete).toEqual([due._id]);
});

it("drains only one oldest batch per delivery and leaves future rows alone", async () => {
  const overflow = receipt("overflow", deadline);
  const future = receipt("future", deadline + 1);
  const older = Array.from({ length: recentAuthReceiptCleanupLimit }, (_, index) =>
    receipt(`older-${index}`, deadline - index - 1),
  );
  const fixture = await setup(overflow, future, ...older);
  vi.setSystemTime(deadline);

  await fixture.runCron();
  expect(fixture.db.calls.delete).toEqual(older.map((row) => row._id).reverse());
  expect(fixture.tables.recentAuthReceipts).toEqual([overflow, future]);

  await fixture.runCron();
  expect(fixture.tables.recentAuthReceipts).toEqual([future]);
});

it("rolls back a partial batch and retries the same expired receipts", async () => {
  const first = receipt("first", deadline - 1);
  const second = receipt("second", deadline);
  const fixture = await setup(first, second);
  const deleteReceipt = fixture.db.delete;
  const failure = vi.spyOn(fixture.db, "delete").mockImplementation(async (id) => {
    if (id === second._id) throw new Error("synthetic receipt deletion failure");
    await deleteReceipt(id);
  });
  vi.setSystemTime(deadline);

  await expect(fixture.runCron()).rejects.toThrow("synthetic receipt deletion failure");
  expect(fixture.db.calls.delete).toEqual([first._id]);
  expect(fixture.tables.recentAuthReceipts).toEqual([first, second]);

  failure.mockRestore();
  await fixture.runCron();
  expect(fixture.tables.recentAuthReceipts).toEqual([]);
});

it("preserves the receipt that denies replay of an unexpired proof", async () => {
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  const action = "consentOps:begin";
  const payload = {
    familyId: FAMILY_ID,
    noticeVersion: "notice-1",
    privacyPolicyVersion: "privacy-1",
    termsVersion: "terms-1",
    scopes: ["child_session"],
    requestId: "begin-1",
  };
  const proof = await issueRecentAuthProof({
    key,
    identity: { issuer, subject: identityFor(OWNER_ID).subject, sid },
    environment: "test",
    action,
    payload,
    claims: { fva: [0, -1], iat: ISSUED_AT / 1000 - 10, exp: ISSUED_AT / 1000 + 110 },
    nowMs: ISSUED_AT,
  });
  if (proof === null) throw new Error("Synthetic proof issuance unexpectedly failed");
  const fixture = await setup(receipt("other", ISSUED_AT + 1));
  const consume = () =>
    fixture.runMutation(() =>
      requireRecentAuthentication(fixture.asAdult(OWNER_ID, { issuer, sid }), Date.now(), {
        action,
        payload,
        proof,
      }),
    );

  await consume();
  vi.setSystemTime(ISSUED_AT + 1);
  await fixture.runCron();
  expect(fixture.tables.recentAuthReceipts).toEqual([
    expect.objectContaining({ expiresAt: deadline }),
  ]);
  await expect(consume()).rejects.toMatchObject({ code: "recent_authentication_required" });
});

it.each(["production", "preview", undefined])("refuses cleanup in APP_ENV=%s", async (env) => {
  vi.stubEnv("APP_ENV", env);
  const due = receipt("due", deadline);
  const fixture = await setup(due);
  const query = vi.spyOn(fixture.db, "query");
  vi.setSystemTime(deadline);

  await fixture.runCron();
  expect(query).not.toHaveBeenCalled();
  expect(fixture.tables.recentAuthReceipts).toEqual([due]);
});
