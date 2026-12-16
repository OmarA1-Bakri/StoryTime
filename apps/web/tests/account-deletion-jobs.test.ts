import { issueRecentAuthProof } from "@storytime/validators";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  family,
  identityFor,
  INVITED_ID,
  ISSUED_AT,
  legacyGrant,
  membership,
  OTHER_ID,
  profile,
  type Row,
  type Tables,
  type TestContext,
  user,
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

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

type NoArgs = Record<string, never>;
type Claim = { jobId: string; version: number };
type ScheduledContext = TestContext & {
  scheduler: {
    runAfter: (
      delay: number,
      ref: Parameters<typeof getFunctionName>[0],
      args: Claim,
    ) => Promise<void>;
  };
};
type Handler<Args, Ctx = TestContext> = {
  _handler: (ctx: Ctx, args: Args) => Promise<unknown>;
  isInternal?: boolean;
};

const jobs = await vi.importActual<{
  recoverDue: Handler<NoArgs, ScheduledContext>;
  removePreferences: Handler<Claim>;
  removeDevices: Handler<Claim>;
  removeInventory: Handler<Claim>;
}>("../../../convex/accountDeletionJobs");
const { accountDeletionJobPolicy: policy } = await vi.importActual<{
  accountDeletionJobPolicy: {
    batchPerStatus: number;
    preferenceBatch: number;
    leaseMs: number;
    retryBaseMs: number;
    maxAttempts: number;
  };
}>("../../../convex/lib/accountDeletionJobs");
const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, { name: string; schedule: unknown }> };
}>("../../../convex/crons");
const deletion = await vi.importActual<{
  request: Handler<{ requestId: string; recentAuthProof: string }>;
  status: Handler<NoArgs>;
}>("../../../convex/accountDeletion");
const settings = await vi.importActual<{
  updateNotifications: Handler<{
    environment: "test";
    expectedVersion: number;
    storyReminders: boolean;
  }>;
}>("../../../convex/accountSettings");

const requestId = "c8ec5818-a740-4301-8e2b-899654843be6";
const issuer = "https://synthetic.example";
const sid = "sess_accountCleanup";
const signingKey = "synthetic account cleanup proof signing key";
const receipt = { state: "quarantined", version: 1 };
let clock: number;

beforeEach(() => {
  clock = ISSUED_AT;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", signingKey);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function preference(id: string, adultUserId = INVITED_ID, environment = "test"): Row {
  return { _id: id, adultUserId, environment, schemaVersion: 1, version: 1, storyReminders: true };
}

function pendingAccount(adultId = INVITED_ID, environment = "test", due = ISSUED_AT) {
  const jobId = `job-${adultId}`;
  const removalId = `removal-${adultId}`;
  return {
    user: { ...user(adultId), status: "disabled", updatedAt: ISSUED_AT },
    job: {
      _id: jobId,
      schemaVersion: 1,
      version: 1,
      environment,
      status: "pending",
      requestId,
      userId: adultId,
      removalRequestId: removalId,
      attempt: 0,
      notBefore: due,
      quarantinedAt: ISSUED_AT,
    },
    removal: {
      _id: removalId,
      requestedByUserId: adultId,
      scope: "account",
      status: "requested",
      requestedAt: ISSUED_AT,
    },
    audit: {
      _id: `audit-${adultId}`,
      targetType: "account_deletion_job",
      targetId: jobId,
      action: "account_deletion_quarantined",
      actorUserId: adultId,
      createdAt: ISSUED_AT,
    },
  };
}

function setup(accounts = [pendingAccount()], overrides: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    ...(accounts.length ? { users: accounts.map((account) => account.user) } : {}),
    accountDeletionJobs: accounts.map((account) => account.job),
    dataRemovalRequests: accounts.map((account) => account.removal),
    auditLogs: accounts.map((account) => account.audit),
    accountNotificationPreferences: accounts.map((account) =>
      preference(`pref-${account.user._id}`, account.user._id, account.job.environment),
    ),
    ...overrides,
  });
  const ctx = fixture.asAdult(null);
  const deliveries: Claim[] = [];
  const operations = {
    "accountDeletionJobs:removePreferences": jobs.removePreferences,
    "accountDeletionJobs:removeDevices": jobs.removeDevices,
    "accountDeletionJobs:removeInventory": jobs.removeInventory,
  } satisfies Record<string, Handler<Claim>>;
  const handlers = new Map<Claim, Handler<Claim>>();
  const runAfter = vi.fn(async (delay, ref, claim) => {
    expect(delay).toBe(0);
    const operation = operations[getFunctionName(ref) as keyof typeof operations];
    if (!operation) throw new Error("Unexpected account deletion delivery");
    handlers.set(claim, operation);
    deliveries.push(claim);
  });
  return {
    ...fixture,
    deliveries,
    runAfter,
    recover: () =>
      fixture.runMutation(() => jobs.recoverDue._handler({ ...ctx, scheduler: { runAfter } }, {})),
    deliver: (claim: Claim) =>
      fixture.runMutation(() => {
        const handler = handlers.get(claim);
        if (!handler) throw new Error("Missing account deletion delivery");
        return handler._handler(ctx, claim);
      }),
  };
}

it("registers a one-minute recovery cron and limits all entry points to internal calls", () => {
  expect(crons.crons["recover due account deletion preferences"]).toMatchObject({
    name: "accountDeletionJobs:recoverDue",
    schedule: { type: "interval", minutes: 1 },
  });
  expect(jobs.recoverDue.isInternal).toBe(true);
  expect(jobs.removePreferences.isInternal).toBe(true);
  expect(jobs.removeDevices.isInternal).toBe(true);
  expect(jobs.removeInventory.isInternal).toBe(true);
});

it("leaves an unscheduled pending job claimable if scheduling fails", async () => {
  const fixture = setup();
  const before = fixture.snapshot();
  fixture.runAfter.mockRejectedValueOnce(new Error("synthetic dispatch failure"));
  await expect(fixture.recover()).rejects.toThrow("synthetic dispatch failure");
  expect(fixture.snapshot()).toEqual(before);
  await fixture.recover();
  expect(fixture.deliveries).toEqual([{ jobId: pendingAccount().job._id, version: 2 }]);
});

it("recovers legacy pending v1 and verifies scoped absence through duplicate delivery", async () => {
  const account = pendingAccount();
  const foreign = preference("foreign", INVITED_ID, "development");
  const neighbor = preference("neighbor", OTHER_ID);
  const fixture = setup([account], {
    accountNotificationPreferences: [preference("target"), foreign, neighbor],
    trustedDevices: [{ _id: "device", adultUserId: INVITED_ID }],
    chapterReplayPublications: [{ _id: "shared-replay", familyId: "family" }],
  });
  const before = fixture.snapshot();
  await Promise.all([fixture.recover(), fixture.recover()]);
  expect(fixture.deliveries).toEqual([{ jobId: account.job._id, version: 2 }]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "claimed",
    heartbeatAt: clock,
    notBefore: clock + policy.leaseMs,
    attempt: 1,
  });
  const claim = fixture.deliveries[0];
  clock += 1;
  await Promise.all([fixture.deliver(claim), fixture.deliver(claim)]);
  expect(fixture.db.calls.delete).toEqual(["target"]);
  expect(fixture.tables.accountNotificationPreferences).toEqual([foreign, neighbor]);
  expect(fixture.tables.accountDeletionJobs[0]).toEqual({
    ...account.job,
    version: 3,
    attempt: 0,
    status: "pending",
    notBefore: clock + 1,
    preferencesRemoval: { schemaVersion: 1, verifiedAbsentAt: clock },
  });
  for (const [name, rows] of Object.entries(before)) {
    if (name !== "accountDeletionJobs" && name !== "accountNotificationPreferences") {
      expect(fixture.tables[name]).toEqual(rows);
    }
  }
  clock += policy.leaseMs;
  await fixture.recover();
  expect(fixture.runAfter).toHaveBeenCalledTimes(2);
  await fixture.deliver(fixture.deliveries[1]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    devicesRemoval: { verifiedAbsentAt: clock, teardownsScheduled: 0 },
  });
  await fixture.recover();
  expect(fixture.runAfter).toHaveBeenCalledTimes(3);
});

it("resumes after rollback between deletion and verification and rejects the old lease after restart", async () => {
  const fixture = setup();
  await fixture.recover();
  const first = fixture.deliveries[0];
  const before = fixture.snapshot();
  const query = fixture.db.query;
  let reads = 0;
  fixture.db.query = (name) => {
    if (name === "accountNotificationPreferences" && ++reads === 2) {
      throw new Error("synthetic transaction interruption before verification");
    }
    return query(name);
  };
  await expect(fixture.deliver(first)).rejects.toThrow("synthetic transaction interruption");
  expect(fixture.snapshot()).toEqual(before);
  fixture.db.query = query;

  clock += policy.leaseMs;
  await fixture.deliver(first);
  expect(fixture.snapshot()).toEqual(before);
  await fixture.recover();
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "retry_wait",
    version: 3,
    attempt: 1,
    notBefore: clock + policy.retryBaseMs,
    failureCode: "lease_expired",
  });
  clock += policy.retryBaseMs - 1;
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(1);
  clock += 1;
  await fixture.recover();
  const second = fixture.deliveries[1];
  expect(second).toEqual({ jobId: first.jobId, version: 4 });
  await fixture.deliver(first);
  expect(fixture.tables.accountNotificationPreferences).toHaveLength(1);
  await fixture.deliver(second);
  expect(fixture.tables.accountNotificationPreferences).toEqual([]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "pending",
    version: 5,
    attempt: 0,
    preferencesRemoval: { verifiedAbsentAt: clock },
  });
});

it("dead-letters repeated lost deliveries after bounded backoff", async () => {
  const fixture = setup();
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    await fixture.recover();
    expect(fixture.deliveries).toHaveLength(attempt);
    clock += policy.leaseMs;
    await fixture.recover();
    clock += policy.retryBaseMs * 2 ** (attempt - 1);
  }
  await fixture.recover();
  await fixture.deliver(fixture.deliveries.at(-1)!);
  expect(fixture.deliveries).toHaveLength(policy.maxAttempts);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "dead_letter",
    attempt: policy.maxAttempts,
    failureCode: "lease_expired",
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("preferencesRemoval");
  expect(fixture.db.calls.delete).toEqual([]);
});

it("bounds backlog claims, gives retry work a quota, and defers large preference batches", async () => {
  const retry = pendingAccount("retry-account");
  const busy = pendingAccount();
  const backlog = Array.from({ length: policy.batchPerStatus }, (_, i) =>
    pendingAccount(`backlog-${i}`),
  );
  const future = pendingAccount("not-yet-due", "test", ISSUED_AT + 10_000);
  const rows = Array.from({ length: policy.preferenceBatch + 1 }, (_, i) =>
    preference(`target-${i}`),
  );
  const fixture = setup([busy, ...backlog, retry, future], {
    accountNotificationPreferences: rows,
  });
  await fixture.db.patch(retry.job._id, { status: "retry_wait", attempt: 1, version: 3 });
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(policy.batchPerStatus + 1);
  expect(fixture.deliveries[0]).toEqual({ jobId: retry.job._id, version: 4 });
  await fixture.deliver(fixture.deliveries[0]);
  expect(fixture.tables.accountDeletionJobs.find((job) => job._id === retry.job._id)).toMatchObject(
    {
      status: "pending",
      preferencesRemoval: { verifiedAbsentAt: clock },
    },
  );
  await fixture.deliver(fixture.deliveries[1]);
  expect(fixture.db.calls.delete).toHaveLength(policy.preferenceBatch);
  expect(fixture.tables.accountNotificationPreferences).toHaveLength(1);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "pending",
    notBefore: clock + 1,
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("preferencesRemoval");

  clock += 1;
  await fixture.recover();
  expect(fixture.deliveries.slice(-2)).toEqual([
    { jobId: busy.job._id, version: 4 },
    { jobId: retry.job._id, version: 6 },
  ]);
  await fixture.deliver(fixture.deliveries.at(-2)!);
  expect(fixture.tables.accountNotificationPreferences).toEqual([]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "pending",
    preferencesRemoval: { verifiedAbsentAt: clock },
  });
  expect(fixture.tables.accountDeletionJobs.at(-1)).toEqual(future.job);
});

const target = pendingAccount();
it.each([
  ["reactivated account", "binding_mismatch", { users: [user(INVITED_ID)] }],
  [
    "requester mismatch",
    "binding_mismatch",
    { dataRemovalRequests: [{ ...target.removal, requestedByUserId: OTHER_ID }] },
  ],
  [
    "request ID mismatch",
    "binding_mismatch",
    { accountDeletionJobs: [{ ...target.job, removalRequestId: "another-removal" }] },
  ],
  [
    "intent format",
    "binding_mismatch",
    { accountDeletionJobs: [{ ...target.job, requestId: "invalid" }] },
  ],
  [
    "removal scope mismatch",
    "binding_mismatch",
    { dataRemovalRequests: [{ ...target.removal, scope: "profile" }] },
  ],
  [
    "quarantine time mismatch",
    "binding_mismatch",
    { dataRemovalRequests: [{ ...target.removal, requestedAt: ISSUED_AT - 1 }] },
  ],
  [
    "quarantine actor mismatch",
    "binding_mismatch",
    { auditLogs: [{ ...target.audit, actorUserId: OTHER_ID }] },
  ],
  [
    "duplicate job binding",
    "binding_mismatch",
    {
      accountDeletionJobs: [
        target.job,
        { ...target.job, _id: "duplicate-job", environment: "development" },
      ],
    },
  ],
  [
    "duplicate account request",
    "binding_mismatch",
    { dataRemovalRequests: [target.removal, { ...target.removal, _id: "duplicate-removal" }] },
  ],
  [
    "owned family",
    "ownership_required",
    { families: [{ ...family(), ownerUserId: INVITED_ID, status: "ownership_pending" }] },
  ],
  [
    "ownership resolution",
    "ownership_required",
    {
      familyOwnershipResolutions: [
        { _id: "unresolved", priorOwnerUserId: INVITED_ID, status: "pending" },
      ],
    },
  ],
  [
    "owned archived profile",
    "ownership_required",
    { profiles: [{ ...profile(), ownerUserId: INVITED_ID, status: "archived" }] },
  ],
  [
    "provisional slot",
    "ownership_required",
    { provisionalChildSlots: [{ _id: "slot", ownerUserId: INVITED_ID, expiresAt: ISSUED_AT + 1 }] },
  ],
  [
    "active family membership",
    "membership_review",
    {
      familyMembers: [membership({ id: "late-member", adultUserId: INVITED_ID, role: "guardian" })],
    },
  ],
  [
    "active legacy grant",
    "membership_review",
    { accessGrants: [{ ...legacyGrant(), adultUserId: INVITED_ID }] },
  ],
  [
    "open call",
    "active_session",
    { callSessions: [{ _id: "call", recipientAdultId: INVITED_ID, open: true }] },
  ],
  [
    "unreleased child lock",
    "active_session",
    { childModeLocks: [{ _id: "lock", userId: INVITED_ID }] },
  ],
] satisfies [string, string, Partial<Tables>][])(
  "denies %s before deleting preferences",
  async (_name, code, overrides: Partial<Tables>) => {
    const { accountDeletionJobs, ...lateRows } = overrides;
    const fixture = setup([target], accountDeletionJobs ? { accountDeletionJobs } : {});
    await fixture.recover();
    // Subject and authority bindings may change after the durable claim, before its delivery.
    Object.assign(fixture.tables, structuredClone(lateRows));
    await fixture.deliver(fixture.deliveries[0]);
    expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
      status: "dead_letter",
      failureCode: code,
    });
    expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("preferencesRemoval");
    expect(fixture.db.calls.delete).toEqual([]);
  },
);

it.each(["production", "preview", "", "development"])(
  "fences an existing test lease in %j",
  async (environment) => {
    const fixture = setup();
    await fixture.recover();
    const before = fixture.snapshot();
    vi.stubEnv("APP_ENV", environment);
    await fixture.deliver(fixture.deliveries[0]);
    clock += policy.leaseMs;
    await fixture.recover();
    expect(fixture.snapshot()).toEqual(before);
    expect(fixture.runAfter).toHaveBeenCalledTimes(1);
  },
);

it("uses the development partition independently", async () => {
  const development = pendingAccount(OTHER_ID, "development");
  const fixture = setup([target, development], { accessGrants: [] });
  vi.stubEnv("APP_ENV", "development");
  await fixture.recover();
  expect(fixture.deliveries).toEqual([{ jobId: development.job._id, version: 2 }]);
  await fixture.deliver(fixture.deliveries[0]);
  expect(fixture.tables.accountNotificationPreferences).toEqual([preference(`pref-${INVITED_ID}`)]);
  expect(fixture.tables.accountDeletionJobs[0]).toEqual(target.job);
});

it("preserves v1 receipt replay and quarantine after the automatic cleanup phases", async () => {
  const revokedDevice = {
    _id: "registered-device",
    adultUserId: INVITED_ID,
    environment: "test",
    schemaVersion: 1,
    version: 4,
    status: "revoked",
    platform: "ios",
    createdAt: ISSUED_AT - 3,
    lastSeenAt: ISSUED_AT - 2,
    revokedAt: ISSUED_AT - 1,
  };
  const fixture = setup([], {
    accountNotificationPreferences: [preference("target")],
    trustedDevices: [{ ...revokedDevice, lastCallPushRegistrationVersion: 3 }],
  });
  const identity = { ...identityFor(INVITED_ID), issuer, sid };
  const adult = fixture.asAdult(INVITED_ID, { issuer, sid });
  const request = async () => {
    const epochSeconds = Math.floor(clock / 1_000);
    const proof = await issueRecentAuthProof({
      key: signingKey,
      identity,
      action: "accountDeletion:request",
      payload: { requestId },
      environment: "test",
      claims: { fva: [0, -1], iat: epochSeconds - 5, exp: epochSeconds + 60 },
      nowMs: clock,
    });
    if (!proof) throw new Error("Expected synthetic recent authentication proof");
    return fixture.runMutation(() =>
      deletion.request._handler(adult, { requestId, recentAuthProof: proof }),
    );
  };
  const write = (expectedVersion: number) =>
    fixture.runMutation(() =>
      settings.updateNotifications._handler(adult, {
        expectedVersion,
        environment: "test",
        storyReminders: expectedVersion === 0,
      }),
    );
  await expect(request()).resolves.toEqual(receipt);
  await expect(write(1)).rejects.toMatchObject({ code: "adult_not_registered" });
  await fixture.recover();
  await fixture.deliver(fixture.deliveries[0]);
  await expect(write(0)).rejects.toMatchObject({ code: "adult_not_registered" });
  // Device, playback, export, notifications, safety alerts, registrations and invitations.
  for (const delivery of [1, 2, 3, 4, 5, 6, 7]) {
    clock += 1;
    await fixture.recover();
    await fixture.deliver(fixture.deliveries[delivery]);
  }
  clock += 1_000;
  await expect(request()).resolves.toEqual(receipt);
  await expect(deletion.status._handler(adult, {})).resolves.toEqual(receipt);
  await expect(write(0)).rejects.toMatchObject({ code: "adult_not_registered" });
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(8);
  expect(fixture.tables.accountNotificationPreferences).toEqual([]);
  expect(fixture.tables.accountDeletionJobs).toHaveLength(1);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    version: 17,
    preferencesRemoval: { verifiedAbsentAt: ISSUED_AT },
    devicesRemoval: { verifiedAbsentAt: ISSUED_AT + 1, teardownsScheduled: 0 },
    playbackRemoval: { verifiedAbsentAt: ISSUED_AT + 2 },
    exportsRemoval: { verifiedAbsentAt: ISSUED_AT + 3 },
    notificationsRemoval: { verifiedAbsentAt: ISSUED_AT + 4 },
    safetyAlertsRemoval: { verifiedAbsentAt: ISSUED_AT + 5 },
    deviceRegistrationsRemoval: { verifiedAbsentAt: ISSUED_AT + 6 },
    pendingInvitationsRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 7 },
  });
  expect(fixture.tables.dataRemovalRequests[0]).toMatchObject({
    scope: "account",
    status: "requested",
  });
  expect(fixture.tables.trustedDevices).toEqual([{ ...revokedDevice, version: 5 }]);
  expect(
    fixture.tables.auditLogs.filter(({ targetId }) => targetId === revokedDevice._id),
  ).toMatchObject([{ action: "device.push_reference_changed", createdAt: ISSUED_AT + 1 }]);
});
