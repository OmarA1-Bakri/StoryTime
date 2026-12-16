import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  family,
  INVITED_ID,
  ISSUED_AT,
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

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

type Claim = { jobId: string; version: number };
type Ref = Parameters<typeof getFunctionName>[0];
type Context = TestContext & {
  scheduler: { runAfter(delay: number, reference: Ref, claim: Claim): Promise<void> };
};
type Handler<Args> = { _handler(ctx: Context, args: Args): Promise<unknown> };

const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, { name: string }> };
}>("../../../convex/crons");
const handlers = await vi.importActual<{
  recoverDue: Handler<Record<string, never>>;
  removeInventory: Handler<Claim>;
}>("../../../convex/accountDeletionJobs");
const { accountDeletionJobPolicy: policy } = await vi.importActual<{
  accountDeletionJobPolicy: { batchPerStatus: number; leaseMs: number; retryBaseMs: number };
}>("../../../convex/lib/accountDeletionJobs");
const { accountPlaybackBatchSize: playbackBatch } = await vi.importActual<{
  accountPlaybackBatchSize: number;
}>("../../../convex/lib/accountPlaybackCleanup");
const { accountExportBatchSize: exportBatch } = await vi.importActual<{
  accountExportBatchSize: number;
}>("../../../convex/lib/accountExportCleanup");

const jobId = "account-job";
const absence = { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT };
const devices = { ...absence, teardownsScheduled: 2 };
const legacyJob = {
  _id: jobId,
  schemaVersion: 1,
  version: 7,
  status: "further_inventory_pending",
  environment: "test",
  attempt: 1,
  notBefore: ISSUED_AT,
  quarantinedAt: ISSUED_AT,
  userId: INVITED_ID,
  removalRequestId: "account-request",
  requestId: "c8ec5818-a740-4301-8e2b-899654843be6",
  preferencesRemoval: absence,
  devicesRemoval: devices,
};
const exportedJob = { ...legacyJob, playbackRemoval: absence, exportsRemoval: absence };
const notifiedJob = { ...exportedJob, notificationsRemoval: absence };
const safetyAlert = {
  _id: "closed-safety-call",
  schemaVersion: 1,
  environment: "test",
  callerAdultId: INVITED_ID,
  recipientAdultId: OTHER_ID,
  status: "ENDED",
  open: false,
  childSafetyRequested: true,
  callerSafetyAlertPending: true,
  recipientSafetyAlertPending: true,
};
const removal = {
  _id: legacyJob.removalRequestId,
  requestedByUserId: INVITED_ID,
  scope: "account",
  status: "requested",
  requestedAt: ISSUED_AT,
};
const audit = {
  _id: "quarantine-audit",
  actorUserId: INVITED_ID,
  action: "account_deletion_quarantined",
  targetType: "account_deletion_job",
  targetId: jobId,
  createdAt: ISSUED_AT,
};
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

function setup(overrides: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    users: [{ ...user(INVITED_ID), status: "disabled", updatedAt: ISSUED_AT }, user(OTHER_ID)],
    accountDeletionJobs: [legacyJob],
    dataRemovalRequests: [removal],
    auditLogs: [audit],
    ...overrides,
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
  const deliver = (claim: Claim) =>
    fixture.runMutation(() => handlers.removeInventory._handler(ctx, claim));
  const recover = () => {
    const cron = crons.crons["recover due account deletion preferences"];
    expect(cron.name).toBe("accountDeletionJobs:recoverDue");
    return fixture.runMutation(() => handlers.recoverDue._handler(ctx, {}));
  };
  const claimNext = async () => {
    const before = deliveries.length;
    await recover();
    expect(deliveries).toHaveLength(before + 1);
    return deliveries[before];
  };
  return {
    ...fixture,
    deliveries,
    deliver,
    recover,
    claimNext,
    async page() {
      const claim = await claimNext();
      await deliver(claim);
      clock += 1;
      return claim;
    },
  };
}

function grant(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    schemaVersion: 1,
    adultUserId: INVITED_ID,
    environment: "test",
    deviceId: "revoked-device",
    memberId: "historical-member",
    audience: "ios",
    ...overrides,
  };
}

const revokedDevice = {
  _id: "revoked-device",
  schemaVersion: 1,
  version: 1,
  adultUserId: INVITED_ID,
  environment: "test",
  platform: "ios",
  status: "revoked",
};

function exportRows(id: string, overrides: Partial<Row> = {}) {
  const request = {
    _id: id,
    version: 2,
    status: "ready",
    requestedByUserId: INVITED_ID,
    environment: "test",
    createdAt: ISSUED_AT,
    ...overrides,
  };
  const job = {
    _id: `job-${id}`,
    environment: request.environment,
    kind: "PRIVACY_EXPORT",
    idempotencyKey: `privacy-export:${id}`,
    payload: { requestId: id },
    // The in-memory fixture reads indexed keys directly.
    "payload.requestId": id,
    version: 3,
    status: "CLAIMED",
    lease: { expiresAt: ISSUED_AT + 60_000 },
  };
  return { request, job, archive: { _id: `archive-${id}`, exportRequestId: id } };
}

it("runs multiple real playback and export pages before verifying notifications", async () => {
  const playback = Array.from({ length: playbackBatch + 1 }, (_, i) => grant(`grant-${i}`));
  const exports = Array.from({ length: exportBatch + 1 }, (_, i) => exportRows(`export-${i}`));
  const otherGrants = [
    grant("other-user", { adultUserId: OTHER_ID }),
    grant("other-environment", { environment: "development" }),
  ];
  const otherExports = [
    exportRows("other-user-export", { requestedByUserId: OTHER_ID }),
    exportRows("other-environment-export", { environment: "development" }),
  ];
  const storageJob = {
    _id: "shared-storage-job",
    kind: "RECONCILE_STORAGE",
    status: "CLAIMED",
    idempotencyKey: exports[0].job.idempotencyKey,
  };
  const replay = { _id: "shared-replay", familyId: "shared-family" };
  const allExports = [...exports, ...otherExports];
  const extraArchives = Array.from({ length: 8 }, (_, i) => ({
    _id: `extra-archive-${i}`,
    exportRequestId: exports[0].request._id,
  }));
  const fixture = setup({
    trustedDevices: [revokedDevice],
    chapterPlaybackGrants: [...playback, ...otherGrants],
    chapterReplayPublications: [replay],
    privacyExportRequests: allExports.map(({ request }) => request),
    privacyExportArchives: [...allExports.map(({ archive }) => archive), ...extraArchives],
    jobs: [...allExports.map(({ job }) => job), storageJob],
  });

  const first = await fixture.claimNext();
  await Promise.all([fixture.deliver(first), fixture.deliver(first)]);
  expect(fixture.db.calls.delete).toEqual(playback.slice(0, playbackBatch).map((row) => row._id));
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    preferencesRemoval: absence,
    devicesRemoval: devices,
    inventoryCleanupProgress: { target: "playback", cursor: "" },
  });
  expect(fixture.tables.privacyExportRequests[0]).toEqual(exports[0].request);
  clock += 1;

  const restarted = setup(fixture.snapshot());
  await restarted.deliver(first);
  expect(restarted.db.calls.delete).toEqual([]);
  await restarted.page();
  expect(restarted.tables.chapterPlaybackGrants).toEqual(otherGrants);
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    playbackRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 1 },
  });

  const exportFirst = await restarted.page();
  expect(restarted.tables.privacyExportRequests[0]).toMatchObject({
    status: "expired",
    version: 3,
  });
  expect(restarted.tables.jobs[0]).toMatchObject({ status: "CANCELLED", version: 4 });
  expect(restarted.tables.jobs[0]).not.toHaveProperty("lease");
  expect(restarted.tables.privacyExportRequests[exportBatch]).toEqual(exports.at(-1)?.request);
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    inventoryCleanupProgress: { target: "exports", cursor: "" },
  });
  await restarted.page();
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    inventoryCleanupProgress: { target: "exports", cursor: expect.stringMatching(/.+/) },
  });

  const resumed = setup(restarted.snapshot());
  const last = await resumed.page();
  await resumed.deliver(exportFirst);
  await resumed.deliver(last);
  expect(resumed.tables.privacyExportArchives).toEqual(otherExports.map(({ archive }) => archive));
  expect(resumed.tables.jobs.slice(exportBatch + 1)).toEqual([
    ...otherExports.map(({ job }) => job),
    storageJob,
  ]);
  expect(resumed.tables.privacyExportRequests.slice(exportBatch + 1)).toEqual(
    otherExports.map(({ request }) => request),
  );
  expect(
    resumed.tables.jobs.slice(0, exportBatch + 1).map(({ status, version }) => [status, version]),
  ).toEqual(exports.map(() => ["CANCELLED", 4]));
  expect(
    resumed.tables.auditLogs.filter((row) => row.action === "privacy.export.expired"),
  ).toHaveLength(exportBatch + 1);
  expect(resumed.tables.chapterReplayPublications).toEqual([replay]);
  expect(resumed.tables.trustedDevices).toEqual([revokedDevice]);
  expect(resumed.tables.dataRemovalRequests).toEqual([removal]);
  expect(resumed.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    preferencesRemoval: absence,
    devicesRemoval: devices,
    playbackRemoval: { verifiedAbsentAt: ISSUED_AT + 1 },
    exportsRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 4 },
  });
  expect(resumed.tables.accountDeletionJobs[0]).not.toHaveProperty("inventoryCleanupProgress");
  expect(resumed.tables.accountDeletionJobs[0]).not.toHaveProperty("notificationsRemoval");
  await resumed.page();
  expect(resumed.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    notificationsRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 5 },
  });
  expect(resumed.tables.dataRemovalRequests).toEqual([removal]);
  await resumed.page();
  expect(resumed.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    safetyAlertsRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 6 },
  });
  await resumed.page();
  expect(resumed.tables.accountDeletionJobs[0]).toMatchObject({
    deviceRegistrationsRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 7 },
  });
  await resumed.page();
  expect(resumed.tables.accountDeletionJobs[0]).toMatchObject({
    pendingInvitationsRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 8 },
  });
  const proven = resumed.snapshot();
  await resumed.recover();
  expect(resumed.deliveries).toHaveLength(5);
  expect(resumed.snapshot()).toEqual(proven);
});

it("rolls back export effects and preserves the committed playback proof across lease recovery", async () => {
  const { request, job, archive } = exportRows("export");
  const fixture = setup({
    chapterPlaybackGrants: [grant("grant")],
    privacyExportRequests: [request],
    privacyExportArchives: [archive],
    jobs: [job],
  });
  await fixture.page();
  const interrupted = await fixture.claimNext();
  const claimed = fixture.snapshot();
  const patch = fixture.db.patch;
  fixture.db.patch = async (id, values) => {
    if (id === jobId && values.exportsRemoval) throw new Error("synthetic checkpoint interruption");
    await patch(id, values);
  };
  await expect(fixture.deliver(interrupted)).rejects.toThrow("synthetic checkpoint interruption");
  expect(fixture.db.calls.delete).toContain(archive._id);
  expect(fixture.snapshot()).toEqual(claimed);

  const restarted = setup(claimed);
  clock += policy.leaseMs;
  await restarted.deliver(interrupted);
  expect(restarted.snapshot()).toEqual(claimed);
  await restarted.recover();
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    status: "retry_wait",
    failureCode: "lease_expired",
    playbackRemoval: absence,
  });
  clock += policy.retryBaseMs - 1;
  await restarted.recover();
  expect(restarted.deliveries).toEqual([]);
  clock += 1;
  const resumed = await restarted.claimNext();
  await restarted.deliver(interrupted);
  expect(restarted.tables.privacyExportArchives).toEqual([archive]);
  await restarted.deliver(resumed);
  expect(restarted.db.calls.delete).toEqual([archive._id]);
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    playbackRemoval: absence,
    exportsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock },
  });
});

it("resumes a legacy notification cursor after restart and rolls back interrupted receipt and job deletion", async () => {
  const calls = Array.from({ length: 9 }, (_, i) => ({
    _id: `closed-call-${i}`,
    chapterId: `chapter-${i}`,
    recipientAdultId: INVITED_ID,
    environment: "test",
    open: false,
    expiresAt: ISSUED_AT - 1,
  }));
  const [firstCall, lastCall] = [calls[0], calls[8]];
  const job = {
    _id: "last-notification-job",
    kind: "CALL_NOTIFICATION",
    schemaVersion: 1,
    payloadVersion: 1,
    environment: "test",
    payload: { callId: lastCall._id, deviceId: "old-device", expiresAt: lastCall.expiresAt },
    "payload.callId": lastCall._id,
    idempotencyKey: `call_notification:${lastCall._id}:old-device`,
  };
  const receipts = [
    {
      _id: "first-receipt",
      jobId: "purged-job",
      callId: firstCall._id,
      chapterId: firstCall.chapterId,
    },
    { _id: "last-receipt", jobId: job._id, callId: lastCall._id, chapterId: lastCall.chapterId },
  ].map((row) => ({ ...row, schemaVersion: 1, environment: "test" }));
  const fixture = setup({
    accountDeletionJobs: [exportedJob],
    callSessions: calls,
    callNotificationReceipts: receipts,
    jobs: [job],
  });
  const first = await fixture.page();
  expect(fixture.tables.callNotificationReceipts).toEqual([receipts[1]]);
  expect(fixture.tables.jobs).toEqual([job]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "pending",
    inventoryCleanupProgress: { target: "notifications", cursor: expect.stringMatching(/.+/) },
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("notificationsRemoval");

  const restarted = setup(fixture.snapshot());
  await restarted.deliver(first);
  expect(restarted.db.calls.delete).toEqual([]);
  const interrupted = await restarted.claimNext();
  const savedClaim = restarted.snapshot();
  const patch = restarted.db.patch;
  restarted.db.patch = async (id, values) => {
    if (id === jobId && values.notificationsRemoval)
      throw new Error("synthetic notification checkpoint interruption");
    await patch(id, values);
  };
  await expect(restarted.deliver(interrupted)).rejects.toThrow(
    "synthetic notification checkpoint interruption",
  );
  expect(restarted.db.calls.delete).toEqual([receipts[1]._id, job._id]);
  expect(restarted.snapshot()).toEqual(savedClaim);

  const recovered = setup(savedClaim);
  clock += policy.leaseMs;
  await recovered.deliver(interrupted);
  await recovered.recover();
  expect(recovered.tables.accountDeletionJobs[0]).toMatchObject({
    status: "retry_wait",
    failureCode: "lease_expired",
  });
  clock += policy.retryBaseMs;
  const final = await recovered.claimNext();
  await recovered.deliver(interrupted);
  expect(recovered.db.calls.delete).toEqual([]);
  await Promise.all([recovered.deliver(final), recovered.deliver(final)]);
  expect(recovered.db.calls.delete).toEqual([receipts[1]._id, job._id]);
  expect(recovered.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    exportsRemoval: absence,
    notificationsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock },
  });
  expect(recovered.tables.accountDeletionJobs[0]).not.toHaveProperty("inventoryCleanupProgress");
  expect(recovered.tables.callSessions).toEqual(calls);
  expect(recovered.tables.auditLogs).toEqual([audit]);
  expect(recovered.tables.dataRemovalRequests).toEqual([removal]);
  clock += 1;
  const alerts = await recovered.page();
  expect(recovered.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    safetyAlertsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock - 1 },
  });
  const registration = await recovered.page();
  expect(recovered.tables.accountDeletionJobs[0]).toMatchObject({
    deviceRegistrationsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock - 1 },
  });
  const invitations = await recovered.page();
  expect(recovered.tables.accountDeletionJobs[0]).toMatchObject({
    pendingInvitationsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock - 1 },
  });
  const proven = recovered.snapshot();
  await recovered.recover();
  expect(recovered.deliveries).toEqual([final, alerts, registration, invitations]);
  expect(recovered.snapshot()).toEqual(proven);
});

it.each([
  [
    "removal status",
    "binding_mismatch",
    { dataRemovalRequests: [{ ...removal, status: "completed" }] },
  ],
  [
    "completion timestamp",
    "binding_mismatch",
    { dataRemovalRequests: [{ ...removal, completedAt: ISSUED_AT }] },
  ],
  ["child lock", "active_session", { childModeLocks: [{ _id: "child-lock", userId: INVITED_ID }] }],
  [
    "family ownership",
    "ownership_required",
    { families: [{ ...family(), ownerUserId: INVITED_ID }] },
  ],
  [
    "active device",
    "devices_present",
    { trustedDevices: [{ ...revokedDevice, status: "active" }] },
  ],
] satisfies [string, string, Partial<Tables>][])(
  "rechecks %s after the export lease is granted",
  async (_name, failureCode, lateRows) => {
    const { request, job, archive } = exportRows("export");
    const fixture = setup({
      privacyExportRequests: [request],
      privacyExportArchives: [archive],
      jobs: [job],
    });
    await fixture.page();
    const claim = await fixture.claimNext();
    Object.assign(fixture.tables, structuredClone(lateRows));
    await fixture.deliver(claim);
    expect(fixture.tables.privacyExportRequests).toEqual([request]);
    expect(fixture.tables.privacyExportArchives).toEqual([archive]);
    expect(fixture.tables.jobs).toEqual([job]);
    expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
      status: "dead_letter",
      failureCode,
      playbackRemoval: absence,
    });
    expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("exportsRemoval");
  },
);

it("blocks a conflicted playback page before deleting even its valid rows", async () => {
  const conflictingDevice = { ...revokedDevice, adultUserId: OTHER_ID };
  const grants = [grant("valid", { deviceId: "missing-historical-device" }), grant("conflict")];
  const fixture = setup({ chapterPlaybackGrants: grants, trustedDevices: [conflictingDevice] });
  const claim = await fixture.claimNext();
  const claimed = fixture.snapshot();
  for (const environment of ["production", "preview", "development"]) {
    vi.stubEnv("APP_ENV", environment);
    await fixture.deliver(claim);
    await fixture.recover();
    expect(fixture.snapshot()).toEqual(claimed);
  }
  vi.stubEnv("APP_ENV", "test");
  await fixture.deliver(claim);
  expect(fixture.tables.chapterPlaybackGrants).toEqual(grants);
  expect(fixture.db.calls.delete).toEqual([]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "dead_letter",
    failureCode: "binding_mismatch",
  });
});

it("blocks a conflicting export job binding without expiring valid requests on the page", async () => {
  const valid = exportRows("valid");
  const conflict = exportRows("conflict");
  const jobs = [valid.job, { ...conflict.job, environment: "development" }];
  const requests = [valid.request, conflict.request];
  const archives = [valid.archive, conflict.archive];
  const fixture = setup({ jobs, privacyExportRequests: requests, privacyExportArchives: archives });
  await fixture.page();
  await fixture.page();
  expect(fixture.tables.privacyExportRequests).toEqual(requests);
  expect(fixture.tables.privacyExportArchives).toEqual(archives);
  expect(fixture.tables.jobs).toEqual(jobs);
  expect(fixture.tables.auditLogs).toEqual([audit]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "dead_letter",
    failureCode: "binding_mismatch",
    playbackRemoval: absence,
  });
});

it("uses distinct bounded quotas for retries and unproven legacy inventory", async () => {
  const proven = Array.from({ length: policy.batchPerStatus + 1 }, (_, i) => ({
    ...notifiedJob,
    _id: `proven-${i}`,
    notBefore: ISSUED_AT - 2,
    safetyAlertsRemoval: absence,
    deviceRegistrationsRemoval: absence,
    pendingInvitationsRemoval: absence,
  }));
  const backlog = Array.from({ length: policy.batchPerStatus }, (_, i) => ({
    ...legacyJob,
    _id: `backlog-${i}`,
    notBefore: ISSUED_AT - 1,
  }));
  const retry = { ...legacyJob, _id: "retry", status: "retry_wait" };
  const future = { ...legacyJob, _id: "future", notBefore: ISSUED_AT + 1 };
  const fixture = setup({
    accountDeletionJobs: [...proven, ...backlog, notifiedJob, retry, future],
  });
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(policy.batchPerStatus + 1);
  expect(fixture.deliveries.map(({ jobId }) => jobId)).toEqual([
    retry._id,
    ...backlog.map(({ _id }) => _id),
  ]);
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(policy.batchPerStatus + 2);
  expect(fixture.deliveries.at(-1)).toEqual({ jobId, version: exportedJob.version + 1 });
  expect(fixture.tables.accountDeletionJobs.slice(0, proven.length)).toEqual(proven);
  expect(fixture.tables.accountDeletionJobs.at(-1)).toEqual(future);
});

it.each([
  ["missing playback proof", { playbackRemoval: undefined }],
  ["exports before playback", { exportsRemoval: { ...absence, verifiedAbsentAt: ISSUED_AT - 1 } }],
  ["future export proof", { exportsRemoval: { ...absence, verifiedAbsentAt: ISSUED_AT + 1 } }],
  ["cursor from another stage", { inventoryCleanupProgress: { target: "exports", cursor: "" } }],
])("dead-letters legacy notification inventory with %s", async (_name, overrides) => {
  const fixture = setup({ accountDeletionJobs: [{ ...exportedJob, ...overrides }] });
  await fixture.page();
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "dead_letter",
    failureCode: "binding_mismatch",
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("notificationsRemoval");
  expect(fixture.db.calls.delete).toEqual([]);
});

it("resumes a notification-complete job and clears both roles over bounded pages after restart", async () => {
  const callers = Array.from({ length: 33 }, (_, index) => ({
    ...safetyAlert,
    _id: `caller-${index}`,
  }));
  const recipients = callers.map((row, index) => ({
    ...row,
    _id: `recipient-${index}`,
    callerAdultId: OTHER_ID,
    recipientAdultId: INVITED_ID,
  }));
  const untouched = [
    { ...safetyAlert, _id: "other-environment", environment: "development" },
    { ...safetyAlert, _id: "other-adults", callerAdultId: "third-adult" },
  ];
  const fixture = setup({
    accountDeletionJobs: [notifiedJob],
    callSessions: [...callers, ...recipients, ...untouched],
  });
  const first = await fixture.claimNext();
  await Promise.all([fixture.deliver(first), fixture.deliver(first)]);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "pending",
    attempt: 0,
    notificationsRemoval: absence,
    inventoryCleanupProgress: { target: "safetyAlerts", cursor: "" },
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("safetyAlertsRemoval");
  expect(fixture.db.calls.patch.some(({ id }) => id.startsWith("caller-"))).toBe(true);
  expect(
    fixture.tables.callSessions.filter(
      (row) =>
        row.callerAdultId === INVITED_ID &&
        row.environment === "test" &&
        row.callerSafetyAlertPending === true,
    ),
  ).toHaveLength(17);
  expect(
    fixture.tables.callSessions.filter(
      (row) =>
        row.recipientAdultId === INVITED_ID &&
        row.environment === "test" &&
        row.recipientSafetyAlertPending === true,
    ),
  ).toHaveLength(17);

  clock += 1;
  const restarted = setup(fixture.snapshot());
  const next = await restarted.claimNext();
  const beforeStale = restarted.snapshot();
  await restarted.deliver(first);
  expect(restarted.snapshot()).toEqual(beforeStale);
  await restarted.deliver(next);
  clock += 1;
  expect(restarted.tables.accountDeletionJobs[0]).not.toHaveProperty("safetyAlertsRemoval");
  await restarted.page();
  expect(restarted.tables.callSessions).toEqual([
    ...callers.map(({ callerSafetyAlertPending: _removed, ...row }) => row),
    ...recipients.map(({ recipientSafetyAlertPending: _removed, ...row }) => row),
    ...untouched,
  ]);
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    attempt: 0,
    notificationsRemoval: absence,
    safetyAlertsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock - 1 },
  });
  expect(restarted.tables.accountDeletionJobs[0]).not.toHaveProperty("inventoryCleanupProgress");
  expect(restarted.tables.dataRemovalRequests).toEqual([removal]);
  expect(restarted.tables.auditLogs).toEqual([audit]);
  await restarted.page();
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    deviceRegistrationsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock - 1 },
  });
  await restarted.page();
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    pendingInvitationsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock - 1 },
  });
  const proven = restarted.snapshot();
  const deliveryCount = restarted.deliveries.length;
  await restarted.recover();
  expect(restarted.deliveries).toHaveLength(deliveryCount);
  expect(restarted.snapshot()).toEqual(proven);
});

it("rolls back call patches when proof commit fails and retries after the original lease expires", async () => {
  const fixture = setup({ accountDeletionJobs: [notifiedJob], callSessions: [safetyAlert] });
  const interrupted = await fixture.claimNext();
  const claimed = fixture.snapshot();
  const patch = fixture.db.patch;
  vi.spyOn(fixture.db, "patch").mockImplementation(async (id, value) => {
    await patch(id, value);
    if (id === jobId && value.safetyAlertsRemoval) throw new Error("synthetic alert proof failure");
  });
  await expect(fixture.deliver(interrupted)).rejects.toThrow("synthetic alert proof failure");
  expect(fixture.db.calls.patch).toContainEqual({
    id: safetyAlert._id,
    value: expect.objectContaining({ callerSafetyAlertPending: undefined }),
  });
  expect(fixture.snapshot()).toEqual(claimed);

  const restarted = setup(claimed);
  clock += policy.leaseMs;
  await restarted.deliver(interrupted);
  expect(restarted.snapshot()).toEqual(claimed);
  await restarted.recover();
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    status: "retry_wait",
    failureCode: "lease_expired",
    notificationsRemoval: absence,
  });
  clock += policy.retryBaseMs;
  const retry = await restarted.claimNext();
  await restarted.deliver(interrupted);
  expect(restarted.tables.callSessions).toEqual([safetyAlert]);
  await restarted.deliver(retry);
  expect(restarted.tables.callSessions[0]).not.toHaveProperty("callerSafetyAlertPending");
  expect(restarted.tables.callSessions[0]).toMatchObject({
    childSafetyRequested: true,
    recipientSafetyAlertPending: true,
  });
  expect(restarted.tables.accountDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    safetyAlertsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock },
  });
});

it.each([
  ["missing export proof", { exportsRemoval: undefined }],
  [
    "notification proof before exports",
    { notificationsRemoval: { ...absence, verifiedAbsentAt: ISSUED_AT - 1 } },
  ],
  [
    "future notification proof",
    { notificationsRemoval: { ...absence, verifiedAbsentAt: ISSUED_AT + 2 } },
  ],
  [
    "fractional notification proof",
    { notificationsRemoval: { ...absence, verifiedAbsentAt: ISSUED_AT + 0.5 } },
  ],
  ["previous-stage cursor", { inventoryCleanupProgress: { target: "notifications", cursor: "" } }],
  [
    "nonempty safety-alert cursor",
    { inventoryCleanupProgress: { target: "safetyAlerts", cursor: "8" } },
  ],
])("dead-letters safety-alert work with %s before patching calls", async (_name, overrides) => {
  clock += 1;
  const fixture = setup({
    accountDeletionJobs: [{ ...notifiedJob, ...overrides }],
    callSessions: [safetyAlert],
  });
  await fixture.page();
  expect(fixture.tables.callSessions).toEqual([safetyAlert]);
  expect(fixture.db.calls.patch.every(({ id }) => id === jobId)).toBe(true);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "dead_letter",
    failureCode: "binding_mismatch",
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("safetyAlertsRemoval");
});

it.each([
  [true, "active_session"],
  [false, "binding_mismatch"],
])("refuses a nonterminal call with open=%s during a safety-alert claim", async (open, code) => {
  const fixture = setup({ accountDeletionJobs: [notifiedJob], callSessions: [safetyAlert] });
  const claim = await fixture.claimNext();
  const lateCall = { ...safetyAlert, _id: "late-active-call", status: "ACTIVE", open };
  fixture.tables.callSessions.push(lateCall);
  await fixture.deliver(claim);
  expect(fixture.tables.callSessions).toEqual([safetyAlert, lateCall]);
  expect(fixture.db.calls.patch.every(({ id }) => id === jobId)).toBe(true);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "dead_letter",
    failureCode: code,
    notificationsRemoval: absence,
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("safetyAlertsRemoval");
});

it("rechecks the active-call fence before running a legacy notification claim", async () => {
  const call = { _id: "late-call", recipientAdultId: INVITED_ID, environment: "test", open: true };
  const fixture = setup({ accountDeletionJobs: [exportedJob] });
  const claim = await fixture.claimNext();
  fixture.tables.callSessions = [call];
  await fixture.deliver(claim);
  expect(fixture.tables.accountDeletionJobs[0]).toMatchObject({
    status: "dead_letter",
    failureCode: "active_session",
    exportsRemoval: absence,
  });
  expect(fixture.tables.accountDeletionJobs[0]).not.toHaveProperty("notificationsRemoval");
  expect(fixture.tables.callSessions).toEqual([call]);
  expect(fixture.db.calls.delete).toEqual([]);
});
