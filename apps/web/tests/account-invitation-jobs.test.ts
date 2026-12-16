import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  INVITED_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  type Row,
  type Tables,
  type TestContext,
  user,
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

type Claim = { jobId: string; version: number };
type Context = TestContext & {
  scheduler: {
    runAfter(
      delay: number,
      reference: Parameters<typeof getFunctionName>[0],
      claim: Claim,
    ): Promise<void>;
  };
};
type Handler<Args, Result = null> = { _handler(ctx: Context, args: Args): Promise<Result> };
const jobs = await vi.importActual<{
  recoverDue: Handler<Record<string, never>>;
  removeInventory: Handler<Claim>;
  requeueStopped: Handler<Claim, boolean>;
}>("../../../convex/accountDeletionJobs");
const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, { name: string }> };
}>("../../../convex/crons");
const { accountDeletionJobPolicy: policy } = await vi.importActual<{
  accountDeletionJobPolicy: { leaseMs: number; maxAttempts: number; retryBaseMs: number };
}>("../../../convex/lib/accountDeletionJobs");

const jobId = "invitation-reconciliation-job";
const proof = (verifiedAbsentAt: number) => ({ schemaVersion: 1, verifiedAbsentAt });
const proofs = {
  preferencesRemoval: proof(ISSUED_AT),
  devicesRemoval: { ...proof(ISSUED_AT + 1), teardownsScheduled: 2 },
  playbackRemoval: proof(ISSUED_AT + 2),
  exportsRemoval: proof(ISSUED_AT + 3),
  notificationsRemoval: proof(ISSUED_AT + 4),
  safetyAlertsRemoval: proof(ISSUED_AT + 5),
  deviceRegistrationsRemoval: proof(ISSUED_AT + 6),
};
const registrationComplete = {
  _id: jobId,
  schemaVersion: 1,
  version: 15,
  userId: INVITED_ID,
  requestId: "c8ec5818-a740-4301-8e2b-899654843be6",
  removalRequestId: "removal",
  environment: "test",
  quarantinedAt: ISSUED_AT,
  notBefore: ISSUED_AT + 7,
  status: "further_inventory_pending",
  attempt: 0,
  ...proofs,
};
const progress = { target: "pendingInvitations", cursor: "" };
let clock: number;

beforeEach(() => {
  clock = registrationComplete.notBefore;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.stubEnv("APP_ENV", "test");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function invitation(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    invitedUserId: INVITED_ID,
    invitedByUserId: OWNER_ID,
    role: "approved_adult",
    status: "pending",
    tokenHash: "a".repeat(64),
    expiresAt: ISSUED_AT + 1_000_000,
    schemaVersion: 1,
    policyVersion: 1,
    version: 3,
    createdAt: ISSUED_AT - 100,
    updatedAt: ISSUED_AT - 100,
    ...overrides,
  };
}

function setup(invitations: Row[], saved: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    users: [{ ...user(INVITED_ID, "disabled"), updatedAt: ISSUED_AT }],
    accountDeletionJobs: [registrationComplete],
    dataRemovalRequests: [
      {
        _id: "removal",
        requestedByUserId: INVITED_ID,
        scope: "account",
        status: "requested",
        requestedAt: ISSUED_AT,
      },
    ],
    auditLogs: [
      {
        _id: "quarantine-audit",
        actorUserId: INVITED_ID,
        targetType: "account_deletion_job",
        targetId: jobId,
        action: "account_deletion_quarantined",
        createdAt: ISSUED_AT,
      },
    ],
    trustedDevices: [],
    invitations,
    ...saved,
  });
  const deliveries: Claim[] = [];
  const ctx: Context = {
    ...fixture.asAdult(null),
    scheduler: {
      async runAfter(delay, reference, claim) {
        expect(delay).toBe(0);
        expect(getFunctionName(reference)).toBe("accountDeletionJobs:removeInventory");
        deliveries.push(claim);
      },
    },
  };
  const job = () => fixture.tables.accountDeletionJobs[0];
  const recover = () => {
    expect(crons.crons["recover due account deletion preferences"].name).toBe(
      "accountDeletionJobs:recoverDue",
    );
    return fixture.runMutation(() => jobs.recoverDue._handler(ctx, {}));
  };
  return {
    ...fixture,
    job,
    deliveries,
    recover,
    async claim() {
      const count = deliveries.length;
      await recover();
      expect(deliveries).toHaveLength(count + 1);
      return deliveries[count];
    },
    deliver: (claim: Claim) => fixture.runMutation(() => jobs.removeInventory._handler(ctx, claim)),
    requeue: (version: number) =>
      fixture.runMutation(() => jobs.requeueStopped._handler(ctx, { jobId, version })),
  };
}

it("resumes a saved registration proof, drains both roles in bounded pages, and stops scheduling", async () => {
  const targets = [
    ...Array.from({ length: 17 }, (_, i) =>
      invitation(`received-${i}`, i === 0 ? { expiresAt: clock } : {}),
    ),
    ...Array.from({ length: 17 }, (_, i) =>
      invitation(`issued-${i}`, { invitedUserId: OTHER_ID, invitedByUserId: INVITED_ID }),
    ),
  ];
  const untouched = [
    invitation("legacy", { environment: undefined }),
    invitation("development", { environment: "development" }),
    invitation("unrelated", { invitedUserId: OTHER_ID }),
    invitation("revoked", { status: "revoked", revokedAt: ISSUED_AT }),
  ];
  const fixture = setup([...targets, ...untouched]);
  const start = fixture.snapshot();
  const first = await fixture.claim();
  expect(fixture.db.calls.take).toContainEqual({
    table: "accountDeletionJobs",
    index: "by_environment_inventory_due",
    filters: [
      { field: "environment", op: "eq", value: "test" },
      { field: "status", op: "eq", value: "further_inventory_pending" },
      { field: "pendingInvitationsRemoval", op: "eq", value: undefined },
      { field: "notBefore", op: "lte", value: clock },
    ],
    limit: 8,
  });
  await Promise.all([fixture.deliver(first), fixture.deliver(first)]);
  expect(fixture.job()).toMatchObject({
    ...proofs,
    status: "pending",
    inventoryCleanupProgress: progress,
  });
  expect(fixture.job()).not.toHaveProperty("pendingInvitationsRemoval");
  expect(
    fixture.tables.invitations.filter(({ status }) => status === "pending").map(({ _id }) => _id),
  ).toEqual(["received-16", "issued-16", "legacy", "development", "unrelated"]);
  expect(fixture.tables.auditLogs).toHaveLength(33);
  const restarted = setup([], fixture.snapshot());
  await restarted.recover();
  expect(restarted.deliveries).toEqual([]);
  clock++;
  const second = await restarted.claim();
  const claimed = restarted.snapshot();
  await restarted.deliver(first);
  expect(restarted.snapshot()).toEqual(claimed);
  await Promise.all([restarted.deliver(second), restarted.deliver(second)]);
  expect(restarted.job()).toMatchObject({
    ...proofs,
    status: "further_inventory_pending",
    pendingInvitationsRemoval: proof(clock),
  });
  expect(restarted.job()).not.toHaveProperty("inventoryCleanupProgress");
  expect(restarted.tables.invitations.slice(targets.length)).toEqual(untouched);
  expect(restarted.tables.invitations[0]).toMatchObject({
    status: "expired",
    expiredAt: clock - 1,
    version: 4,
  });
  expect(restarted.tables.invitations.slice(1, targets.length)).toEqual(
    targets.slice(1).map((row, i) => {
      const changedAt = i === 15 || i === 32 ? clock : clock - 1;
      return { ...row, status: "revoked", version: 4, updatedAt: changedAt, revokedAt: changedAt };
    }),
  );
  expect(
    restarted.tables.auditLogs
      .slice(1)
      .map(({ targetId }) => targetId)
      .sort(),
  ).toEqual(targets.map(({ _id }) => _id).sort());
  expect(restarted.tables.dataRemovalRequests).toEqual(start.dataRemovalRequests);
  const completed = restarted.snapshot();
  clock++;
  await restarted.recover();
  expect(restarted.deliveries).toEqual([second]);
  expect(restarted.snapshot()).toEqual(completed);
});

it.each(["proof", "cursor"])(
  "rolls back invitation writes when saving the %s fails",
  async (boundary) => {
    const targets = Array.from({ length: boundary === "proof" ? 1 : 17 }, (_, i) =>
      invitation(`received-${i}`),
    );
    const fixture = setup(targets);
    const claim = await fixture.claim();
    const claimed = fixture.snapshot();
    const patch = fixture.db.patch;
    vi.spyOn(fixture.db, "patch").mockImplementation(async (id, value) => {
      await patch(id, value);
      if (id === jobId && (value.pendingInvitationsRemoval || value.inventoryCleanupProgress)) {
        throw new Error("synthetic invitation checkpoint failure");
      }
    });
    await expect(fixture.deliver(claim)).rejects.toThrow("synthetic invitation checkpoint failure");
    expect(fixture.db.calls.insert).toHaveLength(boundary === "proof" ? 1 : 16);
    expect(fixture.snapshot()).toEqual(claimed);
    const restarted = setup([], claimed);
    clock += policy.leaseMs;
    await restarted.deliver(claim);
    expect(restarted.snapshot()).toEqual(claimed);
    await restarted.recover();
    expect(restarted.job()).toMatchObject({ status: "retry_wait", failureCode: "lease_expired" });
    clock += policy.retryBaseMs - 1;
    await restarted.recover();
    expect(restarted.deliveries).toEqual([]);
    clock++;
    await restarted.deliver(await restarted.claim());
    if (boundary === "cursor") {
      expect(restarted.job().inventoryCleanupProgress).toEqual(progress);
      clock++;
      await restarted.deliver(await restarted.claim());
    }
    expect(restarted.job()).toMatchObject({ ...proofs, pendingInvitationsRemoval: proof(clock) });
    expect(restarted.tables.auditLogs).toHaveLength(targets.length + 1);
  },
);

it("spends one reviewed recovery for a saved empty-string cursor after exhausted leases", async () => {
  const targets = Array.from({ length: 17 }, (_, i) => invitation(`received-${i}`));
  const fixture = setup(targets);
  await fixture.deliver(await fixture.claim());
  expect(fixture.job().inventoryCleanupProgress).toEqual(progress);
  clock++;
  const exhaust = async (runner: ReturnType<typeof setup>) => {
    const claims: Claim[] = [];
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
      claims.push(await runner.claim());
      expect(runner.job()).toMatchObject({ status: "claimed", attempt });
      clock += policy.leaseMs;
      await runner.recover();
      clock = Number(runner.job().notBefore);
    }
    expect(runner.job()).toMatchObject({
      ...proofs,
      status: "dead_letter",
      failureCode: "lease_expired",
      inventoryCleanupProgress: progress,
    });
    return claims;
  };
  const stale = await exhaust(fixture);
  const restarted = setup([], fixture.snapshot());
  const version = Number(restarted.job().version);
  await expect(
    Promise.all([restarted.requeue(version), restarted.requeue(version)]),
  ).resolves.toEqual([true, false]);
  expect(restarted.job()).toMatchObject({
    ...proofs,
    status: "pending",
    inventoryCleanupProgress: progress,
  });
  const reviewed = setup([], restarted.snapshot());
  const fresh = await restarted.claim();
  const claimed = restarted.snapshot();
  for (const old of stale) await restarted.deliver(old);
  expect(restarted.snapshot()).toEqual(claimed);
  await restarted.deliver(fresh);
  expect(restarted.job()).toMatchObject({ ...proofs, pendingInvitationsRemoval: proof(clock) });
  expect(
    restarted.tables.auditLogs.filter(({ action }) => action === "account_deletion_requeued"),
  ).toHaveLength(1);
  expect(
    restarted.tables.auditLogs.filter(({ action }) => action === "invitation.revoked"),
  ).toHaveLength(targets.length);
  await exhaust(reviewed);
  const exhausted = reviewed.snapshot();
  await expect(reviewed.requeue(Number(reviewed.job().version))).resolves.toBe(false);
  expect(reviewed.snapshot()).toEqual(exhausted);
});

it.each([
  ["missing safety proof", { safetyAlertsRemoval: undefined }],
  ["out-of-order registration proof", { deviceRegistrationsRemoval: proof(ISSUED_AT + 4) }],
  ["future registration proof", { deviceRegistrationsRemoval: proof(ISSUED_AT + 8) }],
  ["nonempty invitation cursor", { inventoryCleanupProgress: { ...progress, cursor: "16" } }],
  [
    "invitation cursor without registration proof",
    {
      deviceRegistrationsRemoval: undefined,
      inventoryCleanupProgress: progress,
    },
  ],
  [
    "stale registration cursor",
    { inventoryCleanupProgress: { target: "deviceRegistrations", cursor: "16" } },
  ],
])("rejects %s before invitation reads", async (_name, overrides) => {
  const fixture = setup([invitation("received")], {
    accountDeletionJobs: [{ ...registrationComplete, ...overrides }],
  });
  await fixture.deliver(await fixture.claim());
  expect(fixture.job()).toMatchObject({ status: "dead_letter", failureCode: "binding_mismatch" });
  expect(fixture.job()).not.toHaveProperty("pendingInvitationsRemoval");
  expect(fixture.db.calls.take.filter(({ table }) => table === "invitations")).toEqual([]);
  expect(fixture.tables.auditLogs).toHaveLength(1);
});

it("fails closed when either role contains invalid data and preserves both roles", async () => {
  const targets = [
    invitation("received"),
    invitation("invalid-issued", {
      invitedByUserId: INVITED_ID,
      invitedUserId: OTHER_ID,
      version: Number.MAX_SAFE_INTEGER,
    }),
  ];
  const fixture = setup(targets);
  await fixture.deliver(await fixture.claim());
  expect(fixture.job()).toMatchObject({
    ...proofs,
    status: "dead_letter",
    failureCode: "binding_mismatch",
  });
  expect(fixture.job()).not.toHaveProperty("pendingInvitationsRemoval");
  expect(fixture.tables.invitations).toEqual(targets);
  expect(fixture.tables.auditLogs).toHaveLength(1);
  await expect(fixture.requeue(Number(fixture.job().version))).resolves.toBe(false);
});

it("rechecks active devices before touching pending invitations", async () => {
  const targets = [invitation("received")];
  const fixture = setup(targets);
  const claim = await fixture.claim();
  fixture.tables.trustedDevices.push({
    _id: "late-device",
    adultUserId: INVITED_ID,
    environment: "test",
    status: "active",
  });
  await fixture.deliver(claim);
  expect(fixture.job()).toMatchObject({
    ...proofs,
    status: "dead_letter",
    failureCode: "devices_present",
  });
  expect(fixture.job()).not.toHaveProperty("pendingInvitationsRemoval");
  expect(fixture.tables.invitations).toEqual(targets);
  expect(fixture.db.calls.take.filter(({ table }) => table === "invitations")).toEqual([]);
});
