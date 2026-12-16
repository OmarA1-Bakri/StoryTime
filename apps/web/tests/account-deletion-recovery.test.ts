import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  family,
  INVITED_ID,
  ISSUED_AT,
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
type Ref = Parameters<typeof getFunctionName>[0];
type Context = TestContext & {
  scheduler: { runAfter(delay: number, reference: Ref, claim: Claim): Promise<void> };
};
type Handler<Args, Result = null> = {
  _handler(ctx: Context, args: Args): Promise<Result>;
  isInternal: boolean;
};

const jobs = await vi.importActual<{
  requeueStopped: Handler<Claim, boolean>;
  recoverDue: Handler<Record<string, never>>;
  removePreferences: Handler<Claim>;
  removeDevices: Handler<Claim>;
  removeInventory: Handler<Claim>;
}>("../../../convex/accountDeletionJobs");
const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, { name: string }> };
}>("../../../convex/crons");
const { accountDeletionJobPolicy: policy } = await vi.importActual<{
  accountDeletionJobPolicy: { maxAttempts: number; leaseMs: number; retryBaseMs: number };
}>("../../../convex/lib/accountDeletionJobs");

const claim = { jobId: "account-job", version: 7 };
const stoppedAt = ISSUED_AT + 1000;
const stopped = {
  _id: claim.jobId,
  version: claim.version,
  schemaVersion: 1,
  userId: INVITED_ID,
  requestId: "c8ec5818-a740-4301-8e2b-899654843be6",
  removalRequestId: "account-removal",
  environment: "test",
  quarantinedAt: ISSUED_AT,
  notBefore: stoppedAt,
  status: "dead_letter",
  failureCode: "lease_expired",
  attempt: 3,
};
const quarantineAudit = {
  _id: "quarantine-audit",
  actorUserId: INVITED_ID,
  targetType: "account_deletion_job",
  targetId: claim.jobId,
  action: "account_deletion_quarantined",
  createdAt: ISSUED_AT,
};
const recoveryAudit = {
  targetType: "account_deletion_recovery",
  targetId: claim.jobId,
  action: "account_deletion_requeued",
  createdAt: stoppedAt,
};
const preference = { _id: "preference", adultUserId: INVITED_ID, environment: "test" };
const activeDevice = { ...preference, _id: "device", status: "active" };
const preferencesRemoval = { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 1 };
const devicesRemoval = {
  ...preferencesRemoval,
  verifiedAbsentAt: ISSUED_AT + 2,
  teardownsScheduled: 4,
};
const playbackRemoval = { ...preferencesRemoval, verifiedAbsentAt: ISSUED_AT + 3 };
const exportsRemoval = { ...preferencesRemoval, verifiedAbsentAt: ISSUED_AT + 4 };
const notificationComplete = {
  preferencesRemoval,
  devicesRemoval,
  playbackRemoval,
  exportsRemoval,
  notificationsRemoval: { ...preferencesRemoval, verifiedAbsentAt: ISSUED_AT + 5 },
};
let clock: number;

beforeEach(() => {
  clock = stoppedAt;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.stubEnv("APP_ENV", "test");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function setup(fields: Record<string, unknown> = {}, overrides: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    users: [{ ...user(INVITED_ID), status: "disabled", updatedAt: ISSUED_AT }],
    accountDeletionJobs: [{ ...stopped, ...fields }],
    dataRemovalRequests: [
      {
        _id: stopped.removalRequestId,
        requestedByUserId: INVITED_ID,
        scope: "account",
        status: "requested",
        requestedAt: ISSUED_AT,
      },
    ],
    auditLogs: [quarantineAudit],
    ...overrides,
  });
  const operations = new Map([
    ["accountDeletionJobs:removePreferences", jobs.removePreferences],
    ["accountDeletionJobs:removeDevices", jobs.removeDevices],
    ["accountDeletionJobs:removeInventory", jobs.removeInventory],
  ]);
  const runAfter = vi.fn(async (delay: number, reference: Ref, args: Claim) => {
    expect(delay).toBe(0);
    const name = getFunctionName(reference);
    const handler = operations.get(name);
    if (!handler) throw new Error("Unexpected delivery");
    deliveries.push({ name, args, handler });
  });
  const ctx = { ...fixture.asAdult(null), scheduler: { runAfter } };
  const deliveries: Array<{ name: string; args: Claim; handler: Handler<Claim> }> = [];
  return {
    ...fixture,
    deliveries,
    runAfter,
    requeue: (args = claim) => fixture.runMutation(() => jobs.requeueStopped._handler(ctx, args)),
    cron: () => fixture.runMutation(() => jobs.recoverDue._handler(ctx, {})),
    deliverInventory: (args: Claim) =>
      fixture.runMutation(() => jobs.removeInventory._handler(ctx, args)),
    deliver: ({ handler, args }: (typeof deliveries)[number]) =>
      fixture.runMutation(() => handler._handler(ctx, args)),
  };
}

async function expectDenied(fixture: ReturnType<typeof setup>, args = claim) {
  const before = fixture.snapshot();
  const { get: _pointReads, take: _indexedReads, ...writes } = fixture.db.calls;
  const beforeWrites = structuredClone(writes);
  const scheduled = fixture.runAfter.mock.calls.length;
  await expect(fixture.requeue(args)).resolves.toBe(false);
  expect(fixture.snapshot()).toEqual(before);
  expect(writes).toEqual(beforeWrites);
  expect(fixture.runAfter).toHaveBeenCalledTimes(scheduled);
}

it("requeues once on a concurrent request and rejects stale delivery before and after the cron claim", async () => {
  expect(jobs.requeueStopped.isInternal).toBe(true);
  expect(crons.crons["recover due account deletion preferences"].name).toBe(
    "accountDeletionJobs:recoverDue",
  );
  const fixture = setup({}, { accountNotificationPreferences: [preference] });
  const before = fixture.snapshot();
  await fixture.cron();
  expect(fixture.snapshot()).toEqual(before);
  clock += 1;
  await expect(Promise.all([fixture.requeue(), fixture.requeue()])).resolves.toEqual([true, false]);
  const { failureCode: _oldFailure, ...withoutFailure } = stopped;
  expect(fixture.tables.accountDeletionJobs).toEqual([
    { ...withoutFailure, status: "pending", version: 8, attempt: 0, notBefore: clock },
  ]);
  expect(fixture.db.calls.insert.map((write) => write.value)).toEqual([
    { ...recoveryAudit, createdAt: clock },
  ]);
  expect(fixture.tables.auditLogs[0]).toEqual(quarantineAudit);
  expect(fixture.tables.users).toEqual(before.users);
  expect(fixture.tables.dataRemovalRequests).toEqual(before.dataRemovalRequests);
  expect(fixture.tables.accountNotificationPreferences).toEqual([preference]);
  expect(fixture.runAfter).not.toHaveBeenCalled();
  await expectDenied(fixture);

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    await fixture.cron();
    expect(fixture.deliveries).toHaveLength(attempt);
    expect(fixture.deliveries[attempt - 1].name).toBe("accountDeletionJobs:removePreferences");
    await fixture.deliver({
      ...fixture.deliveries[attempt - 1],
      args: { ...claim, version: 6 },
    });
    clock += policy.leaseMs;
    await fixture.cron();
    clock += policy.retryBaseMs * 2 ** (attempt - 1);
  }
  const [job] = fixture.tables.accountDeletionJobs;
  expect(job).toMatchObject({ status: "dead_letter", failureCode: "lease_expired", attempt: 3 });
  await expectDenied(fixture, { ...claim, version: Number(job.version) });
  expect(fixture.tables.accountNotificationPreferences).toEqual([preference]);
});

it("resumes the exact inventory cursor after an active call closes", async () => {
  const progress = { target: "notifications", cursor: "8" };
  const fields = {
    failureCode: "active_session",
    attempt: 1,
    preferencesRemoval,
    devicesRemoval,
    playbackRemoval,
    exportsRemoval,
    inventoryCleanupProgress: progress,
  };
  const calls = Array.from({ length: 9 }, (_, index) => ({
    _id: `call-${index}`,
    recipientAdultId: INVITED_ID,
    open: index === 8,
    environment: "test",
    chapterId: `chapter-${index}`,
  }));
  const receipts = [0, 8].map((index): Row => ({
    _id: `receipt-${index}`,
    schemaVersion: 1,
    callId: calls[index]._id,
    chapterId: calls[index].chapterId,
    environment: "test",
    jobId: `expired-job-${index}`,
  }));
  const fixture = setup(fields, { callSessions: calls, callNotificationReceipts: receipts });
  await expectDenied(fixture);
  await fixture.db.patch(calls[8]._id, { open: false });
  await expect(fixture.requeue()).resolves.toBe(true);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    preferencesRemoval,
    devicesRemoval,
    playbackRemoval,
    exportsRemoval,
    inventoryCleanupProgress: progress,
  });
  expect(fixture.tables.callNotificationReceipts).toEqual(receipts);
  await fixture.deliverInventory({ ...claim, version: 6 });
  await fixture.cron();
  expect(fixture.deliveries).toMatchObject([
    { name: "accountDeletionJobs:removeInventory", args: { ...claim, version: 9 } },
  ]);
  await fixture.deliverInventory({ ...claim, version: 6 });
  expect(fixture.tables.callNotificationReceipts).toEqual(receipts);
  await fixture.deliver(fixture.deliveries[0]);
  expect(fixture.tables.callNotificationReceipts).toEqual([receipts[0]]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    notificationsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock },
  });
});

it("rolls back requeue when writing the recovery audit fails", async () => {
  const fixture = setup();
  const before = fixture.snapshot();
  const insert = fixture.db.insert;
  vi.spyOn(fixture.db, "insert").mockImplementationOnce(async (...args) => {
    await insert(...args);
    throw new Error("synthetic audit failure");
  });
  await expect(fixture.requeue()).rejects.toThrow("synthetic audit failure");
  expect(fixture.snapshot()).toEqual(before);
  expect(fixture.db.calls.patch).toMatchObject([
    { id: claim.jobId, value: { status: "pending", version: 8 } },
  ]);
  expect(fixture.runAfter).not.toHaveBeenCalled();
  await expect(fixture.requeue()).resolves.toBe(true);
});

it("requeues safety-alert cleanup without synchronous writes to calls", async () => {
  const progress = { target: "safetyAlerts", cursor: "" };
  const call = {
    _id: "closed-safety-call",
    schemaVersion: 1,
    callerAdultId: "another-adult",
    recipientAdultId: INVITED_ID,
    environment: "test",
    open: false,
    status: "ENDED",
    childSafetyRequested: true,
    callerSafetyAlertPending: true,
    recipientSafetyAlertPending: true,
  };
  const fixture = setup(
    { ...notificationComplete, inventoryCleanupProgress: progress },
    { callSessions: [call] },
  );
  await expect(Promise.all([fixture.requeue(), fixture.requeue()])).resolves.toEqual([true, false]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    ...notificationComplete,
    status: "pending",
    version: claim.version + 1,
    attempt: 0,
    inventoryCleanupProgress: progress,
  });
  expect(fixture.tables.callSessions).toEqual([call]);
  expect(fixture.tables.auditLogs).toMatchObject([quarantineAudit, recoveryAudit]);
  expect(fixture.runAfter).not.toHaveBeenCalled();

  await fixture.cron();
  expect(fixture.deliveries).toMatchObject([
    { name: "accountDeletionJobs:removeInventory", args: { ...claim, version: claim.version + 2 } },
  ]);
  await fixture.deliverInventory(claim);
  expect(fixture.tables.callSessions).toEqual([call]);
  await fixture.deliver(fixture.deliveries[0]);
  expect(fixture.tables.callSessions[0]).not.toHaveProperty("recipientSafetyAlertPending");
  expect(fixture.tables.callSessions[0]).toMatchObject({
    childSafetyRequested: true,
    callerSafetyAlertPending: true,
  });
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    ...notificationComplete,
    status: "further_inventory_pending",
    safetyAlertsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock },
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("inventoryCleanupProgress");
});

it.each(["production", "preview", "development", ""])("fences the test job in %j", async (env) => {
  const fixture = setup();
  vi.stubEnv("APP_ENV", env);
  await expectDenied(fixture);
});

it("accepts the development partition when APP_ENV matches", async () => {
  vi.stubEnv("APP_ENV", "development");
  await expect(setup({ environment: "development" }).requeue()).resolves.toBe(true);
});

it.each([
  ["a missing job", {}, { accountDeletionJobs: [] }],
  ["ownership conflict", {}, { families: [{ ...family(), ownerUserId: INVITED_ID }] }],
  ["reactivated account", {}, { users: [user(INVITED_ID)] }],
  ["outstanding child lock", {}, { childModeLocks: [{ _id: "lock", userId: INVITED_ID }] }],
  [
    "outstanding outbound call",
    {},
    { callSessions: [{ _id: "call", callerAdultId: INVITED_ID, open: true }] },
  ],
  [
    "duplicate quarantine audit",
    {},
    { auditLogs: [quarantineAudit, { ...quarantineAudit, _id: "duplicate" }] },
  ],
  ["spent recovery audit", {}, { auditLogs: [quarantineAudit, { ...recoveryAudit, _id: "used" }] }],
  [
    "reappeared preferences",
    { preferencesRemoval },
    { accountNotificationPreferences: [preference] },
  ],
  [
    "reappeared active device",
    { preferencesRemoval, devicesRemoval },
    { trustedDevices: [activeDevice] },
  ],
] satisfies [string, Record<string, unknown>, Partial<Tables>][])(
  "rejects %s without writes",
  async (_name, fields, overrides) => {
    await expectDenied(setup(fields, overrides));
  },
);

it.each([
  ["invalid status", { status: "retry_wait" }],
  ["ongoing lease", { heartbeatAt: ISSUED_AT }],
  ["future backoff", { notBefore: stoppedAt + 1 }],
  ["fractional time", { notBefore: ISSUED_AT + 0.5 }],
  ["backoff predating quarantine", { notBefore: ISSUED_AT - 1 }],
  ["negative attempt", { attempt: -1 }],
  ["fractional attempt", { attempt: 2.5 }],
  ["excess attempts", { attempt: 4 }],
  ["unexhausted lease", { attempt: 2 }],
  ["active session without an attempt", { failureCode: "active_session", attempt: 0 }],
  ["unknown phase", { inventoryCleanupProgress: { target: "exports", cursor: "" } }],
  [
    "device cursor before preferences",
    { deviceCleanupProgress: { cursor: "16", teardownsScheduled: 1 } },
  ],
  [
    "invalid device count",
    { preferencesRemoval, deviceCleanupProgress: { cursor: null, teardownsScheduled: -1 } },
  ],
  [
    "device progress alongside an absence proof",
    {
      preferencesRemoval,
      devicesRemoval,
      deviceCleanupProgress: { cursor: "16", teardownsScheduled: 4 },
    },
  ],
  [
    "incorrect inventory target",
    {
      preferencesRemoval,
      devicesRemoval,
      inventoryCleanupProgress: { target: "exports", cursor: "" },
    },
  ],
  [
    "invalid playback cursor",
    {
      preferencesRemoval,
      devicesRemoval,
      inventoryCleanupProgress: { target: "playback", cursor: "8" },
    },
  ],
  ["missing device proof", { preferencesRemoval, playbackRemoval }],
  ["missing playback proof", { preferencesRemoval, devicesRemoval, exportsRemoval }],
  [
    "out-of-order proof",
    { preferencesRemoval, devicesRemoval, playbackRemoval: preferencesRemoval },
  ],
  [
    "future proof",
    { preferencesRemoval: { ...preferencesRemoval, verifiedAbsentAt: stoppedAt + 1 } },
  ],
  [
    "finished inventory",
    {
      ...notificationComplete,
      safetyAlertsRemoval: notificationComplete.notificationsRemoval,
      deviceRegistrationsRemoval: notificationComplete.notificationsRemoval,
      pendingInvitationsRemoval: notificationComplete.notificationsRemoval,
    },
  ],
  [
    "future notification proof before safety alerts",
    {
      ...notificationComplete,
      notificationsRemoval: { ...preferencesRemoval, verifiedAbsentAt: stoppedAt + 1 },
    },
  ],
  [
    "notification proof out of order",
    { ...notificationComplete, notificationsRemoval: playbackRemoval },
  ],
  [
    "notification proof without an export proof",
    { ...notificationComplete, exportsRemoval: undefined },
  ],
  [
    "invalid safety alert cursor",
    { ...notificationComplete, inventoryCleanupProgress: { target: "safetyAlerts", cursor: "8" } },
  ],
  ...[
    "binding_mismatch",
    "ownership_required",
    "membership_review",
    "preferences_present",
    "devices_present",
    undefined,
  ].map((failureCode): [string, Record<string, unknown>] => [String(failureCode), { failureCode }]),
] satisfies [string, Record<string, unknown>][])(
  "rejects %s without writes",
  async (_name, fields) => {
    await expectDenied(setup(fields));
  },
);

it.each([claim.version - 1, claim.version + 1])(
  "rejects a mismatched version (%s)",
  async (version) => {
    await expectDenied(setup(), { ...claim, version });
  },
);

it.each([0, 7.5, Number.MAX_SAFE_INTEGER - 2, Number.MAX_SAFE_INTEGER, Infinity])(
  "requires an exact advanceable version (%s)",
  async (version) => {
    await expectDenied(setup({ version }), { ...claim, version });
  },
);
