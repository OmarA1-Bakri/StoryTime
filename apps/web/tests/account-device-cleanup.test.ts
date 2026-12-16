import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  INVITED_ID,
  ISSUED_AT,
  membership,
  OTHER_ID,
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

type Claim = { jobId: string; version: number };
type Ref = Parameters<typeof getFunctionName>[0];
type JobContext = TestContext & {
  scheduler: {
    runAfter: (delay: number, ref: Ref, claim: Claim) => Promise<void>;
    runAt: (time: number, ref: Ref, args: { deviceId: string }) => Promise<void>;
  };
};
type Handler<Args> = { _handler: (ctx: JobContext, args: Args) => Promise<unknown> };
const jobs = await vi.importActual<{
  recoverDue: Handler<Record<string, never>>;
  removeDevices: Handler<Claim>;
  removeInventory: Handler<Claim>;
}>("../../../convex/accountDeletionJobs");
const { accountDeletionJobPolicy: policy } = await vi.importActual<{
  accountDeletionJobPolicy: { leaseMs: number; retryBaseMs: number };
}>("../../../convex/lib/accountDeletionJobs");
const { accountDeviceBatchSize: batch } = await vi.importActual<{
  accountDeviceBatchSize: number;
}>("../../../convex/lib/accountDeviceCleanup");

let clock: number;
beforeEach(() => {
  clock = ISSUED_AT;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.stubEnv("APP_ENV", "test");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const jobId = "account-job";
const removal = {
  _id: "account-request",
  requestedByUserId: INVITED_ID,
  scope: "account",
  status: "requested",
  requestedAt: ISSUED_AT,
};
const legacyJob = {
  _id: jobId,
  schemaVersion: 1,
  environment: "test",
  version: 3,
  attempt: 3,
  notBefore: ISSUED_AT,
  quarantinedAt: ISSUED_AT,
  userId: INVITED_ID,
  removalRequestId: removal._id,
  requestId: "c8ec5818-a740-4301-8e2b-899654843be6",
  status: "further_inventory_pending",
  preferencesRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT },
};
const quarantineAudit = {
  _id: "quarantine-audit",
  actorUserId: INVITED_ID,
  action: "account_deletion_quarantined",
  targetType: "account_deletion_job",
  targetId: jobId,
  createdAt: ISSUED_AT,
};

function device(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    adultUserId: INVITED_ID,
    environment: "test",
    platform: "ios",
    sessionBindingHash: "synthetic-binding",
    schemaVersion: 1,
    status: "active",
    version: 2,
    lastSeenVersion: 2,
    createdAt: ISSUED_AT - 2,
    lastSeenAt: ISSUED_AT - 1,
    ...overrides,
  };
}

function setup(overrides: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    users: [{ ...user(INVITED_ID), status: "disabled", updatedAt: ISSUED_AT }, user(OTHER_ID)],
    accountDeletionJobs: [legacyJob],
    dataRemovalRequests: [removal],
    auditLogs: [quarantineAudit],
    ...overrides,
  });
  const claims: Claim[] = [];
  const inventoryClaims: Claim[] = [];
  const committedTeardowns: string[] = [];
  const queueTeardown = vi.fn<(deviceId: string) => Promise<void>>().mockResolvedValue(undefined);
  const run = async (handler: (ctx: JobContext) => Promise<unknown>) => {
    const stagedClaims: Claim[] = [];
    const stagedInventory: Claim[] = [];
    const stagedTeardowns: string[] = [];
    await fixture.runMutation(() =>
      handler({
        ...fixture.asAdult(null),
        scheduler: {
          async runAfter(delay, ref, claim) {
            expect(delay).toBe(0);
            if (getFunctionName(ref) === "accountDeletionJobs:removeInventory") {
              stagedInventory.push(claim);
            } else {
              expect(getFunctionName(ref)).toBe("accountDeletionJobs:removeDevices");
              stagedClaims.push(claim);
            }
          },
          async runAt(time, ref, { deviceId }) {
            expect(time).toBe(clock);
            expect(getFunctionName(ref)).toBe("chapterShutdown:enqueueDeviceLoss");
            await queueTeardown(deviceId);
            stagedTeardowns.push(deviceId);
          },
        },
      }),
    );
    claims.push(...stagedClaims);
    inventoryClaims.push(...stagedInventory);
    committedTeardowns.push(...stagedTeardowns);
  };
  return {
    ...fixture,
    claims,
    inventoryClaims,
    committedTeardowns,
    queueTeardown,
    recover: () => run((ctx) => jobs.recoverDue._handler(ctx, {})),
    deliver: (claim: Claim) => run((ctx) => jobs.removeDevices._handler(ctx, claim)),
    deliverInventory: (claim: Claim) => run((ctx) => jobs.removeInventory._handler(ctx, claim)),
  };
}

it("paginates legacy backlog; revokes only scoped bindings and clears stale push registration data once", async () => {
  const active = Array.from({ length: batch }, (_, i) =>
    device(`active-${i}`, { pushTokenRef: `synthetic-${i}` }),
  );
  const stale = device("stale-revoked", {
    status: "revoked",
    revokedAt: ISSUED_AT - 1,
    pushTokenRef: "stale-synthetic-ref",
    callPushDestination: { schemaVersion: 1, tokenDigest: "0", nonce: "0", ciphertext: "0" },
    lastCallPushRegistrationVersion: 2,
  });
  const markerOnly = device("marker-only-revoked", {
    status: "revoked",
    revokedAt: ISSUED_AT - 1,
    lastCallPushRegistrationVersion: 2,
  });
  const clean = device("clean-revoked", { status: "revoked", revokedAt: ISSUED_AT - 1 });
  const otherAdult = { ...markerOnly, _id: "other-adult", adultUserId: OTHER_ID };
  const otherEnv = { ...markerOnly, _id: "other-environment", environment: "development" };
  const sharedReplay = { _id: "shared-replay", familyId: "unrelated-family" };
  const historicalCall = { _id: "historic-call", callerDeviceId: active[0]._id, open: false };
  const unrelatedMembership = membership({
    id: "neighbor",
    adultUserId: OTHER_ID,
    role: "guardian",
  });
  const unrelatedLock = { _id: "other-lock", userId: OTHER_ID, deviceId: otherAdult._id };
  const fixture = setup({
    trustedDevices: [...active, stale, markerOnly, clean, otherAdult, otherEnv],
    callSessions: [historicalCall],
    childModeLocks: [unrelatedLock],
    familyMembers: [unrelatedMembership],
    chapterReplayPublications: [sharedReplay],
  });
  await fixture.recover();
  const first = fixture.claims[0];
  expect(first).toEqual({ jobId, version: 4 });
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({ status: "claimed", attempt: 1 });
  await fixture.deliver(first);
  await fixture.deliver(first);
  expect(fixture.committedTeardowns).toEqual(active.map((row) => row._id));
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "pending",
    deviceCleanupProgress: { teardownsScheduled: batch },
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("devicesRemoval");
  expect(await fixture.db.get(stale._id)).toEqual(stale);
  expect(await fixture.db.get(markerOnly._id)).toEqual(markerOnly);

  clock += 1;
  await fixture.recover();
  const second = fixture.claims[1];
  await fixture.deliver(second);
  const afterProof = fixture.snapshot();
  await fixture.deliver(second);
  expect(fixture.snapshot()).toEqual(afterProof);
  for (const row of active) {
    const { pushTokenRef, ...historical } = row;
    expect(await fixture.db.get(row._id)).toEqual({
      ...historical,
      status: "revoked",
      revokedAt: ISSUED_AT,
      version: 3,
    });
  }
  for (const row of [stale, markerOnly]) {
    const { pushTokenRef, callPushDestination, lastCallPushRegistrationVersion, ...history } = row;
    expect(await fixture.db.get(row._id)).toEqual({ ...history, version: 3 });
    expect(fixture.tables.auditLogs.filter((audit) => audit.targetId === row._id)).toEqual([
      expect.objectContaining({
        actorUserId: INVITED_ID,
        action: "device.push_reference_changed",
        targetType: "trusted_device",
        createdAt: clock,
      }),
    ]);
  }
  expect(await fixture.db.get(clean._id)).toEqual(clean);
  expect(await fixture.db.get(otherAdult._id)).toEqual(otherAdult);
  expect(await fixture.db.get(otherEnv._id)).toEqual(otherEnv);
  expect(fixture.committedTeardowns).toHaveLength(batch);
  expect(fixture.tables.auditLogs).toHaveLength(batch + 3);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    preferencesRemoval: legacyJob.preferencesRemoval,
    devicesRemoval: { schemaVersion: 1, verifiedAbsentAt: clock, teardownsScheduled: batch },
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("deviceCleanupProgress");
  expect(fixture.tables.dataRemovalRequests).toEqual([removal]);
  expect(fixture.tables.callSessions).toEqual([historicalCall]);
  expect(fixture.tables.childModeLocks).toEqual([unrelatedLock]);
  expect(fixture.tables.familyMembers).toEqual([unrelatedMembership]);
  expect(fixture.tables.chapterReplayPublications).toEqual([sharedReplay]);
  await fixture.recover();
  expect(fixture.claims).toHaveLength(2);
  expect(fixture.inventoryClaims).toHaveLength(1);
  await fixture.deliverInventory(fixture.inventoryClaims[0]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    devicesRemoval: { schemaVersion: 1, verifiedAbsentAt: clock, teardownsScheduled: batch },
    playbackRemoval: { schemaVersion: 1, verifiedAbsentAt: clock },
  });
  expect(fixture.committedTeardowns).toHaveLength(batch);
});

it("rolls back a failing device page and resumes its cursor after lease expiry and restart", async () => {
  const rows = Array.from({ length: batch + 2 }, (_, i) => device(`device-${i}`));
  const fixture = setup({ trustedDevices: rows });
  await fixture.recover();
  await fixture.deliver(fixture.claims[0]);
  clock += 1;
  await fixture.recover();
  const interrupted = fixture.claims[1];
  const before = fixture.snapshot();
  fixture.queueTeardown.mockResolvedValueOnce(undefined);
  fixture.queueTeardown.mockRejectedValueOnce(new Error("synthetic scheduler failure"));
  await expect(fixture.deliver(interrupted)).rejects.toThrow("synthetic scheduler failure");
  expect(fixture.snapshot()).toEqual(before);
  expect(fixture.committedTeardowns).toHaveLength(batch);

  const restarted = setup(before);
  clock += policy.leaseMs;
  await restarted.deliver(interrupted);
  expect(restarted.snapshot()).toEqual(before);
  await restarted.recover();
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    status: "retry_wait",
    failureCode: "lease_expired",
    deviceCleanupProgress: { teardownsScheduled: batch },
  });
  clock += policy.retryBaseMs;
  await restarted.recover();
  await restarted.deliver(interrupted);
  expect(restarted.committedTeardowns).toEqual([]);
  await restarted.deliver(restarted.claims[0]);
  expect(restarted.committedTeardowns).toEqual(rows.slice(batch).map((row) => row._id));
  expect(restarted.tables.trustedDevices.every((row) => row.status === "revoked")).toBe(true);
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    devicesRemoval: { verifiedAbsentAt: clock, teardownsScheduled: batch + 2 },
  });
});

it.each([
  ["account reactivated", "binding_mismatch", { users: [user(INVITED_ID)] }],
  ["removal changed", "binding_mismatch", { dataRemovalRequests: [] }],
  [
    "late membership",
    "membership_review",
    { familyMembers: [membership({ id: "late", adultUserId: INVITED_ID, role: "guardian" })] },
  ],
  [
    "late child lock",
    "active_session",
    { childModeLocks: [{ _id: "late-lock", userId: INVITED_ID }] },
  ],
  [
    "preferences reappeared",
    "preferences_present",
    {
      accountNotificationPreferences: [
        { _id: "pref", adultUserId: INVITED_ID, environment: "test" },
      ],
    },
  ],
] satisfies [string, string, Partial<Tables>][])(
  "fences the next batch when %s",
  async (_name, code, lateRows) => {
    const rows = Array.from({ length: batch + 1 }, (_, i) => device(`device-${i}`));
    const fixture = setup({ trustedDevices: rows });
    await fixture.recover();
    await fixture.deliver(fixture.claims[0]);
    clock += 1;
    await fixture.recover();
    Object.assign(fixture.tables, structuredClone(lateRows));
    await fixture.deliver(fixture.claims[1]);
    expect(await fixture.db.get(rows[batch]._id)).toEqual(rows[batch]);
    expect(fixture.committedTeardowns).toHaveLength(batch);
    expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
      status: "dead_letter",
      failureCode: code,
    });
    expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("devicesRemoval");
  },
);

it("rejects an invalid legacy proof and delivery in other environments", async () => {
  const target = device("target");
  const fixture = setup({
    trustedDevices: [target],
    accountDeletionJobs: [{ ...legacyJob, preferencesRemoval: undefined }],
  });
  await fixture.recover();
  const before = fixture.snapshot();
  for (const environment of ["production", "preview", "development"]) {
    vi.stubEnv("APP_ENV", environment);
    await fixture.deliver(fixture.claims[0]);
    await fixture.recover();
    expect(fixture.snapshot()).toEqual(before);
  }
  vi.stubEnv("APP_ENV", "test");
  await fixture.deliver(fixture.claims[0]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "dead_letter",
    failureCode: "binding_mismatch",
  });
  expect(await fixture.db.get(target._id)).toEqual(target);
  expect(fixture.committedTeardowns).toEqual([]);
});
