import { createHash } from "node:crypto";
import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  DISABLED_ID,
  identityFor,
  INVITED_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  type Tables,
  type TestContext,
  user,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { mutationGeneric, queryGeneric, internalMutationGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    mutation: mutationGeneric,
    query: queryGeneric,
    internalMutation: internalMutationGeneric,
  };
});

const { status, request } = await vi.importActual<{
  status: {
    _handler: (ctx: TestContext, args: Record<string, never>) => Promise<unknown>;
    exportArgs: () => string;
    exportReturns: () => string;
    isPublic: boolean;
    isQuery: boolean;
  };
  request: {
    _handler: (
      ctx: TestContext,
      args: { requestId: string; recentAuthProof: string },
    ) => Promise<unknown>;
  };
}>("../../../convex/accountDeletion");
const { ensureCurrentAdult } = await vi.importActual<{
  ensureCurrentAdult: {
    _handler: (ctx: TestContext, args: Record<string, never>) => Promise<string>;
  };
}>("../../../convex/users");

const issuer = "https://synthetic.example";
const signingKey = "synthetic-status-proof-signing-key-test-only";
const sid = "sess_Original";
const requestId = "fda31c24-cfdb-4bfe-9dc5-b07d14408873";
const active = { state: "active" };
const unavailable = { state: "unavailable" };
const receipt = { state: "quarantined", version: 1 };
const reviewReceipt = { state: "review_required", version: 1 };

const disabledAdult = { ...user(INVITED_ID), status: "disabled", updatedAt: ISSUED_AT };
const removal = {
  _id: "account-removal",
  requestedByUserId: INVITED_ID,
  scope: "account",
  status: "requested",
  requestedAt: ISSUED_AT,
};
const job = {
  _id: "account-job",
  schemaVersion: 1,
  version: 1,
  userId: INVITED_ID,
  removalRequestId: removal._id,
  requestId,
  environment: "test",
  status: "pending",
  attempt: 0,
  notBefore: ISSUED_AT,
  quarantinedAt: ISSUED_AT,
};
const stoppedJob = {
  ...job,
  status: "dead_letter",
  version: 8,
  attempt: 4,
  failureCode: "lease_expired",
};

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", signingKey);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function savedAccount(overrides: Partial<Tables> = {}) {
  return createInvitationFixture({
    users: [disabledAdult],
    accountDeletionJobs: [job],
    dataRemovalRequests: [removal],
    ...overrides,
  });
}

type Fixture = ReturnType<typeof createInvitationFixture>;

async function read(fixture: Fixture, ctx = fixture.asAdult(INVITED_ID, { issuer, sid })) {
  const before = fixture.snapshot();
  const { insert, patch, replace, delete: deletes } = fixture.db.calls;
  const writeCounts = [insert.length, patch.length, replace.length, deletes.length];
  const result = await status._handler(ctx, {});
  expect(fixture.snapshot()).toEqual(before);
  expect([insert.length, patch.length, replace.length, deletes.length]).toEqual(writeCounts);
  return result;
}

it("registers a query with no client-supplied identity and reports current active adults", async () => {
  const fixture = createInvitationFixture();
  expect(status.isQuery).toBe(true);
  expect(status.isPublic).toBe(true);
  expect(JSON.parse(status.exportArgs())).toStrictEqual({ type: "object", value: {} });
  const literalField = (value: string | number) => ({
    fieldType: { type: "literal", value },
    optional: false,
  });
  expect(JSON.parse(status.exportReturns())).toStrictEqual({
    type: "union",
    value: [
      { type: "object", value: { state: literalField("active") } },
      { type: "object", value: { state: literalField("quarantined"), version: literalField(1) } },
      {
        type: "object",
        value: { state: literalField("review_required"), version: literalField(1) },
      },
      { type: "object", value: { state: literalField("unavailable") } },
    ],
  });
  // Family ownership affects eligibility, but does not change active account status.
  await expect(read(fixture, fixture.asAdult(OWNER_ID, { issuer, sid }))).resolves.toEqual(active);
});

it("preserves trusted bootstrap when the authenticated adult has no local account", async () => {
  const fixture = createInvitationFixture({ users: [] });
  const ctx = fixture.asAdult(INVITED_ID, { issuer, sid });
  await expect(read(fixture, ctx)).resolves.toEqual(unavailable);
  await fixture.runMutation(() => ensureCurrentAdult._handler(ctx, {}));
  await expect(read(fixture, ctx)).resolves.toEqual(active);
});

it("recovers the committed receipt in a fresh adult session without a proof or resubmitting", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  const fixture = createInvitationFixture();
  const proof = await issueRecentAuthProof({
    key: signingKey,
    identity: { issuer, subject: identityFor(INVITED_ID).subject, sid },
    environment: "test",
    action: "accountDeletion:request",
    payload: { requestId },
    claims: { fva: [0, -1], iat: ISSUED_AT / 1000 - 5, exp: ISSUED_AT / 1000 + 110 },
    nowMs: ISSUED_AT,
  });
  if (!proof) throw new Error("Expected a synthetic recent authentication proof");

  await fixture.runMutation(() =>
    request._handler(fixture.asAdult(INVITED_ID, { issuer, sid }), {
      requestId,
      recentAuthProof: proof,
    }),
  );

  const reopened = createInvitationFixture(fixture.snapshot());
  const reopenedCtx = reopened.asAdult(INVITED_ID, { issuer, sid: "sess_Reopened" });
  await expect(read(reopened, reopenedCtx)).resolves.toEqual(receipt);
  const beforeBootstrap = reopened.snapshot();
  await expect(
    reopened.runMutation(() => ensureCurrentAdult._handler(reopenedCtx, {})),
  ).rejects.toThrow("adult_identity_inactive");
  expect(reopened.snapshot()).toEqual(beforeBootstrap);
  await expect(read(reopened, reopenedCtx)).resolves.toEqual(receipt);
});

it.each(["pending", "claimed", "retry_wait", "further_inventory_pending"])(
  "returns only the version 1 quarantine receipt while the queue is %s",
  async (phase) => {
    const fixture = savedAccount({ accountDeletionJobs: [{ ...job, status: phase, version: 8 }] });
    await expect(read(fixture)).resolves.toEqual(receipt);
  },
);

it("returns only the review receipt to the verified adult when cleanup has stopped", async () => {
  const fixture = savedAccount({ accountDeletionJobs: [stoppedJob] });
  const ctx = fixture.asAdult(INVITED_ID, { issuer, sid: "sess_Reopened" });
  await expect(read(fixture, ctx)).resolves.toStrictEqual(reviewReceipt);
  const beforeBootstrap = fixture.snapshot();
  await expect(fixture.runMutation(() => ensureCurrentAdult._handler(ctx, {}))).rejects.toThrow(
    "adult_identity_inactive",
  );
  expect(fixture.snapshot()).toStrictEqual(beforeBootstrap);
  await expect(read(fixture, ctx)).resolves.toStrictEqual(reviewReceipt);
});

it.each([
  ["missing account", { users: [] }],
  ["duplicate account", { users: [disabledAdult, { ...disabledAdult, _id: "duplicate-user" }] }],
  ["mock account", { users: [{ ...disabledAdult, authProvider: "mock" }] }],
  ["deleted provider identity", { users: [{ ...disabledAdult, identityStatus: "deleted" }] }],
  ["disabled provider identity", { users: [{ ...disabledAdult, identityStatus: "disabled" }] }],
  ["deleted account", { users: [{ ...disabledAdult, status: "deleted" }] }],
  ["active account with deletion records", { users: [user(INVITED_ID)] }],
  [
    "active account with just a removal marker",
    { users: [user(INVITED_ID)], accountDeletionJobs: [] },
  ],
  ["missing job", { accountDeletionJobs: [] }],
  ["missing request", { dataRemovalRequests: [] }],
  ["duplicate job", { accountDeletionJobs: [job, { ...job, _id: "other-job" }] }],
  ["duplicate request", { dataRemovalRequests: [removal, { ...removal, _id: "other-removal" }] }],
  [
    "mismatched request ID",
    { accountDeletionJobs: [{ ...job, removalRequestId: "other-removal" }] },
  ],
  ["mismatched job owner", { accountDeletionJobs: [{ ...job, userId: OTHER_ID }] }],
  [
    "mismatched request owner",
    { dataRemovalRequests: [{ ...removal, requestedByUserId: OTHER_ID }] },
  ],
  ["mismatched request scope", { dataRemovalRequests: [{ ...removal, scope: "profile" }] }],
  [
    "completed request with an open job",
    { dataRemovalRequests: [{ ...removal, status: "completed", completedAt: ISSUED_AT + 1 }] },
  ],
  [
    "unexpected completion timestamp",
    { dataRemovalRequests: [{ ...removal, completedAt: ISSUED_AT }] },
  ],
  [
    "non-account resource on request",
    { dataRemovalRequests: [{ ...removal, profileId: "profile" }] },
  ],
  [
    "mismatched request timestamp",
    { dataRemovalRequests: [{ ...removal, requestedAt: ISSUED_AT + 1 }] },
  ],
  ["mismatched environment", { accountDeletionJobs: [{ ...job, environment: "development" }] }],
] satisfies [string, Partial<Tables>][])(
  "fails closed for %s",
  async (_label, overrides: Partial<Tables>) => {
    await expect(read(savedAccount(overrides))).resolves.toEqual(unavailable);
    const stoppedJobs = (overrides.accountDeletionJobs ?? [job]).map((row) => ({
      ...row,
      status: stoppedJob.status,
    }));
    await expect(
      read(savedAccount({ ...overrides, accountDeletionJobs: stoppedJobs })),
    ).resolves.toStrictEqual(unavailable);
  },
);

it("does not borrow another adult's receipt", async () => {
  const fixture = savedAccount({
    users: [disabledAdult, user(DISABLED_ID, "disabled"), user(OTHER_ID)],
    accountDeletionJobs: [stoppedJob],
  });
  await expect(read(fixture, fixture.asAdult(DISABLED_ID, { issuer, sid }))).resolves.toEqual(
    unavailable,
  );
  await expect(read(fixture, fixture.asAdult(OTHER_ID, { issuer, sid }))).resolves.toEqual(active);
});

it("withholds account state from child mode, unauthenticated sessions and untrusted claims", async () => {
  const sessionHash = createHash("sha256")
    .update(JSON.stringify([issuer, sid]))
    .digest("hex");
  const locked = savedAccount({
    childModeLocks: [{ _id: "lock", userId: INVITED_ID, sessionHash }],
    accountDeletionJobs: [stoppedJob],
  });
  await expect(read(locked)).resolves.toEqual(unavailable);

  const fixture = savedAccount({ accountDeletionJobs: [stoppedJob] });
  for (const ctx of [
    fixture.asAdult(null),
    fixture.asAdult(INVITED_ID, { issuer }),
    fixture.asAdult(INVITED_ID, { issuer: "https://other.example", sid }),
  ]) {
    await expect(read(fixture, ctx)).resolves.toEqual(unavailable);
  }
});

it("allows matching development records and withholds account state in production", async () => {
  const fixture = savedAccount({ accountDeletionJobs: [{ ...job, environment: "development" }] });
  vi.stubEnv("APP_ENV", "development");
  await expect(read(fixture)).resolves.toEqual(receipt);
  vi.stubEnv("APP_ENV", "production");
  await expect(read(fixture)).resolves.toEqual(unavailable);
});
