import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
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
type FunctionRef = Parameters<typeof getFunctionName>[0];
type Context = TestContext & {
  scheduler: {
    runAfter(delay: number, reference: FunctionRef, claim: Claim): Promise<void>;
    runAt(timestamp: number, reference: FunctionRef, args: { deviceId: string }): Promise<void>;
  };
};
type Handler<Args, Result = null> = { _handler(ctx: Context, args: Args): Promise<Result> };

const jobs = await vi.importActual<{
  recoverDue: Handler<Record<string, never>>;
  requeueStopped: Handler<Claim, boolean>;
  removePreferences: Handler<Claim>;
  removeDevices: Handler<Claim>;
  removeInventory: Handler<Claim>;
}>("../../../convex/accountDeletionJobs");
const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, { name: string }> };
}>("../../../convex/crons");
const { accountDeletionJobPolicy: policy } = await vi.importActual<{
  accountDeletionJobPolicy: { leaseMs: number; maxAttempts: number; retryBaseMs: number };
}>("../../../convex/lib/accountDeletionJobs");

const jobId = "registration-reconciliation-job";
const removal = {
  _id: "account-removal",
  requestedByUserId: INVITED_ID,
  scope: "account",
  status: "requested",
  requestedAt: ISSUED_AT,
};
const quarantineAudit = {
  _id: "quarantine-audit",
  actorUserId: INVITED_ID,
  action: "account_deletion_quarantined",
  targetType: "account_deletion_job",
  targetId: jobId,
  createdAt: ISSUED_AT,
};
const pendingJob = {
  _id: jobId,
  version: 1,
  schemaVersion: 1,
  userId: INVITED_ID,
  requestId: "c8ec5818-a740-4301-8e2b-899654843be6",
  removalRequestId: removal._id,
  environment: "test",
  quarantinedAt: ISSUED_AT,
  notBefore: ISSUED_AT,
  status: "pending",
  attempt: 0,
};
const priorProofFields = [
  "preferencesRemoval",
  "devicesRemoval",
  "playbackRemoval",
  "exportsRemoval",
  "notificationsRemoval",
  "safetyAlertsRemoval",
] as const;
const operations = new Map([
  ["accountDeletionJobs:removePreferences", jobs.removePreferences],
  ["accountDeletionJobs:removeDevices", jobs.removeDevices],
  ["accountDeletionJobs:removeInventory", jobs.removeInventory],
]);
const memberHistory = {
  _id: "historical-member",
  adultUserId: INVITED_ID,
  environment: "test",
  familyId: "shared-family",
  role: "approvedAdult",
  status: "revoked",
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

function device(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    schemaVersion: 1,
    version: 4,
    adultUserId: INVITED_ID,
    environment: "test",
    platform: "ios",
    status: "revoked",
    createdAt: ISSUED_AT - 100,
    lastSeenAt: ISSUED_AT - 30,
    revokedAt: ISSUED_AT - 20,
    ...overrides,
  };
}

const marker = { lastCallPushRegistrationVersion: 3 };
const markedDevice = device("marker", marker);
const otherAdult = device("other-adult", { ...marker, adultUserId: OTHER_ID });
const otherEnvironment = device("other-environment", { ...marker, environment: "development" });

type Delivery = { claim: Claim; handler: Handler<Claim> };

function setup(overrides: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    users: [{ ...user(INVITED_ID), status: "disabled", updatedAt: ISSUED_AT }, user(OTHER_ID)],
    familyMembers: [memberHistory],
    accountDeletionJobs: [pendingJob],
    dataRemovalRequests: [removal],
    auditLogs: [quarantineAudit],
    trustedDevices: [markedDevice],
    ...overrides,
  });
  const deliveries: Delivery[] = [];
  const teardowns: string[] = [];
  const ctx: Context = {
    ...fixture.asAdult(null),
    scheduler: {
      async runAfter(delay, reference, claim) {
        expect(delay).toBe(0);
        const handler = operations.get(getFunctionName(reference));
        if (!handler) throw new Error("Unexpected account job delivery");
        deliveries.push({ claim, handler });
      },
      async runAt(timestamp, reference, { deviceId }) {
        expect(timestamp).toBe(clock);
        expect(getFunctionName(reference)).toBe("chapterShutdown:enqueueDeviceLoss");
        teardowns.push(deviceId);
      },
    },
  };
  const job = () => fixture.tables.accountDeletionJobs[0];
  const cron = () => {
    const cronEntry = crons.crons["recover due account deletion preferences"];
    expect(cronEntry.name).toBe("accountDeletionJobs:recoverDue");
    return fixture.runMutation(() => jobs.recoverDue._handler(ctx, {}));
  };
  const claim = async () => {
    const before = deliveries.length;
    await cron();
    expect(deliveries).toHaveLength(before + 1);
    return deliveries[before];
  };
  const deliver = ({ handler, claim }: Delivery) =>
    fixture.runMutation(() => handler._handler(ctx, claim));
  return {
    ...fixture,
    job,
    teardowns,
    deliveries,
    cron,
    claim,
    deliver,
    requeue: () =>
      fixture.runMutation(() =>
        jobs.requeueStopped._handler(ctx, { jobId, version: Number(job().version) }),
      ),
    async pages(count: number) {
      for (let page = 0; page < count; page++) {
        await deliver(await claim());
        clock++;
      }
    },
  };
}

it.each([
  ["device cursor", 2, "deviceCleanupProgress"],
  ["device proof", 3, "devicesRemoval"],
  ["safety-alert proof", 7, "safetyAlertsRemoval"],
] as const)("reconciles registration metadata from a saved %s", async (_name, pages, field) => {
  const active = Array.from({ length: 16 }, (_, i) =>
    device(`active-${i}`, { status: "active", revokedAt: undefined }),
  );
  const initial = setup({
    trustedDevices: [device(markedDevice._id), ...active, otherAdult, otherEnvironment],
  });
  await initial.pages(pages);
  expect(initial.job()).toHaveProperty(field);
  expect(initial.job()).not.toHaveProperty("deviceRegistrationsRemoval");
  const snapshot = initial.snapshot();
  // Model the carried-forward marker from a legacy writer on a row already visited by the scan.
  Object.assign(snapshot.trustedDevices[0], marker);
  const resumed = setup(snapshot);
  await resumed.pages(7 - pages);
  for (const proof of priorProofFields) {
    expect(resumed.job()).toHaveProperty(proof);
    if (snapshot.accountDeletionJobs[0][proof]) {
      expect(resumed.job()[proof]).toEqual(snapshot.accountDeletionJobs[0][proof]);
    }
  }
  expect(resumed.job().devicesRemoval).toMatchObject({ teardownsScheduled: active.length });
  expect([...initial.teardowns, ...resumed.teardowns]).toEqual(active.map(({ _id }) => _id));
  expect(resumed.tables.trustedDevices[0]).toEqual(markedDevice);
  expect(resumed.job()).not.toHaveProperty("deviceCleanupProgress");
  expect(resumed.job()).not.toHaveProperty("inventoryCleanupProgress");

  const registrationStart = clock;
  const first = await resumed.claim();
  await resumed.deliver(first);
  expect(resumed.job().inventoryCleanupProgress).toMatchObject({
    target: "deviceRegistrations",
    cursor: expect.any(String),
  });
  expect(resumed.job()).not.toHaveProperty("deviceRegistrationsRemoval");
  expect(resumed.tables.trustedDevices[0]).toEqual(device(markedDevice._id, { version: 5 }));
  clock++;
  const restarted = setup(resumed.snapshot());
  const last = await restarted.claim();
  const claimed = restarted.snapshot();
  await restarted.deliver(first);
  expect(restarted.snapshot()).toEqual(claimed);
  await Promise.all([restarted.deliver(last), restarted.deliver(last)]);
  expect(restarted.job()).toMatchObject({
    status: "further_inventory_pending",
    deviceRegistrationsRemoval: { schemaVersion: 1, verifiedAbsentAt: registrationStart + 1 },
  });
  for (const proof of priorProofFields)
    expect(restarted.job()[proof]).toEqual(claimed.accountDeletionJobs[0][proof]);
  expect(restarted.job()).not.toHaveProperty("inventoryCleanupProgress");
  expect(
    restarted.tables.auditLogs.filter(({ targetId }) => targetId === markedDevice._id),
  ).toMatchObject([
    {
      actorUserId: INVITED_ID,
      action: "device.push_reference_changed",
      targetType: "trusted_device",
      targetId: markedDevice._id,
      createdAt: registrationStart,
    },
  ]);
  expect(restarted.tables.trustedDevices.slice(-2)).toEqual([otherAdult, otherEnvironment]);
  expect(restarted.tables.familyMembers).toEqual([memberHistory]);
  expect(restarted.tables.dataRemovalRequests).toEqual([removal]);
  expect(restarted.tables.users[0]).toMatchObject({ status: "disabled", updatedAt: ISSUED_AT });
  expect(restarted.teardowns).toEqual([]);
  expect(restarted.job()).not.toHaveProperty("pendingInvitationsRemoval");
  const proven = restarted.snapshot();
  clock++;
  await restarted.pages(1);
  expect(restarted.job()).toMatchObject({
    deviceRegistrationsRemoval: proven.accountDeletionJobs[0].deviceRegistrationsRemoval,
    pendingInvitationsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock - 1 },
  });
  const completed = restarted.snapshot();
  await restarted.cron();
  expect(restarted.deliveries).toHaveLength(2);
  expect(restarted.deliveries[0]).toEqual(last);
  expect(restarted.snapshot()).toEqual(completed);
});

async function safetyProven() {
  const initial = setup({ trustedDevices: [] });
  await initial.pages(6);
  expect(initial.job()).toHaveProperty("safetyAlertsRemoval");
  return setup({ ...initial.snapshot(), trustedDevices: [markedDevice] });
}

it.each(["device patch", "proof patch", "cursor patch"])(
  "rolls back registration effects after a failed %s and reschedules after the original lease",
  async (boundary) => {
    const fixture = await safetyProven();
    if (boundary === "cursor patch") {
      fixture.tables.trustedDevices.push(
        ...Array.from({ length: 16 }, (_, i) => device(`device-${i}`)),
      );
    }
    const interrupted = await fixture.claim();
    const claimed = fixture.snapshot();
    const patchStart = fixture.db.calls.patch.length;
    const auditStart = fixture.db.calls.insert.length;
    const patch = fixture.db.patch;
    vi.spyOn(fixture.db, "patch").mockImplementation(async (id, value) => {
      await patch(id, value);
      if (
        (boundary === "device patch" && id === markedDevice._id) ||
        (id === jobId &&
          (boundary === "proof patch"
            ? value.deviceRegistrationsRemoval
            : value.inventoryCleanupProgress))
      ) {
        throw new Error("synthetic registration write failure");
      }
    });
    await expect(fixture.deliver(interrupted)).rejects.toThrow(
      "synthetic registration write failure",
    );
    expect(fixture.db.calls.patch.slice(patchStart)).toMatchObject([
      { id: markedDevice._id, value: { lastCallPushRegistrationVersion: undefined, version: 5 } },
      ...(boundary === "device patch" ? [] : [{ id: jobId }]),
    ]);
    expect(fixture.db.calls.insert.slice(auditStart)).toHaveLength(
      boundary === "device patch" ? 0 : 1,
    );
    expect(fixture.snapshot()).toEqual(claimed);

    const restarted = setup(claimed);
    clock += policy.leaseMs;
    await restarted.deliver(interrupted);
    expect(restarted.snapshot()).toEqual(claimed);
    await restarted.cron();
    expect(restarted.job()).toMatchObject({ status: "retry_wait", failureCode: "lease_expired" });
    clock += policy.retryBaseMs;
    await restarted.pages(boundary === "cursor patch" ? 2 : 1);
    expect(restarted.job()).toMatchObject({
      safetyAlertsRemoval: claimed.accountDeletionJobs[0].safetyAlertsRemoval,
      deviceRegistrationsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock - 1 },
    });
    expect(restarted.tables.trustedDevices[0]).toEqual(device(markedDevice._id, { version: 5 }));
    expect(restarted.tables.auditLogs).toHaveLength(2);
  },
);

it.each([
  ["missing prerequisite", { notificationsRemoval: undefined }],
  [
    "nonchronological safety proof",
    { safetyAlertsRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT } },
  ],
  [
    "future safety proof",
    { safetyAlertsRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 7 } },
  ],
  [
    "fractional safety proof",
    { safetyAlertsRemoval: { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT + 5.5 } },
  ],
  ["stale safety cursor", { inventoryCleanupProgress: { target: "safetyAlerts", cursor: "" } }],
  [
    "registration cursor without safety proof",
    {
      safetyAlertsRemoval: undefined,
      inventoryCleanupProgress: { target: "deviceRegistrations", cursor: "16" },
    },
  ],
  [
    "empty registration cursor",
    { inventoryCleanupProgress: { target: "deviceRegistrations", cursor: "" } },
  ],
])("rejects %s before reconciliation writes", async (_name, fields) => {
  const fixture = await safetyProven();
  Object.assign(fixture.job(), fields);
  await fixture.pages(1);
  expect(fixture.job()).toMatchObject({ status: "dead_letter", failureCode: "binding_mismatch" });
  expect(fixture.job()).not.toHaveProperty("deviceRegistrationsRemoval");
  expect(fixture.tables.trustedDevices).toEqual([markedDevice]);
  expect(fixture.tables.auditLogs).toEqual([quarantineAudit]);
});

it("denies registration cleanup if an active device reappears after the claim", async () => {
  const fixture = await safetyProven();
  const claim = await fixture.claim();
  const active = device("late-active", { status: "active", revokedAt: undefined });
  fixture.tables.trustedDevices.push(active);
  await fixture.deliver(claim);
  expect(fixture.job()).toMatchObject({ status: "dead_letter", failureCode: "devices_present" });
  expect(fixture.job()).not.toHaveProperty("deviceRegistrationsRemoval");
  expect(fixture.tables.trustedDevices).toEqual([markedDevice, active]);
  expect(fixture.tables.auditLogs).toEqual([quarantineAudit]);
  expect(fixture.teardowns).toEqual([]);
});

it("preserves the registration cursor and spends only one requeue after exhausted leases", async () => {
  const fixture = await safetyProven();
  fixture.tables.trustedDevices.unshift(
    ...Array.from({ length: 16 }, (_, i) => device(`device-${i}`)),
  );
  await fixture.pages(1);
  const progress = fixture.job().inventoryCleanupProgress;
  const safety = fixture.job().safetyAlertsRemoval;
  expect(progress).toMatchObject({ target: "deviceRegistrations", cursor: expect.any(String) });

  const exhaustLeases = async (runner: ReturnType<typeof setup>) => {
    let expired: Delivery | undefined;
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
      expired = await runner.claim();
      expect(runner.job()).toMatchObject({ status: "claimed", attempt });
      clock += policy.leaseMs;
      await runner.cron();
      clock = Number(runner.job().notBefore);
    }
    expect(runner.job()).toMatchObject({
      status: "dead_letter",
      failureCode: "lease_expired",
      safetyAlertsRemoval: safety,
      inventoryCleanupProgress: progress,
    });
    if (!expired) throw new Error("Expected an exhausted lease");
    return expired;
  };

  const expired = await exhaustLeases(fixture);
  const beforeRequeue = fixture.snapshot();
  const resumed = setup(beforeRequeue);
  await expect(Promise.all([resumed.requeue(), resumed.requeue()])).resolves.toEqual([true, false]);
  expect(resumed.job()).toMatchObject({
    status: "pending",
    attempt: 0,
    safetyAlertsRemoval: safety,
    inventoryCleanupProgress: progress,
  });
  expect(resumed.tables.trustedDevices).toEqual(beforeRequeue.trustedDevices);
  expect(resumed.tables.auditLogs).toMatchObject([
    quarantineAudit,
    {
      targetType: "account_deletion_recovery",
      targetId: jobId,
      action: "account_deletion_requeued",
      createdAt: clock,
    },
  ]);
  const fork = setup(resumed.snapshot());
  const fresh = await resumed.claim();
  const claimed = resumed.snapshot();
  await resumed.deliver(expired);
  expect(resumed.snapshot()).toEqual(claimed);
  await resumed.deliver(fresh);
  expect(resumed.job()).toMatchObject({
    status: "further_inventory_pending",
    safetyAlertsRemoval: safety,
    deviceRegistrationsRemoval: { schemaVersion: 1, verifiedAbsentAt: clock },
  });
  expect(resumed.tables.trustedDevices.at(-1)).toEqual(device(markedDevice._id, { version: 5 }));
  expect(resumed.teardowns).toEqual([]);

  await exhaustLeases(fork);
  const denied = fork.snapshot();
  await expect(fork.requeue()).resolves.toBe(false);
  expect(fork.snapshot()).toEqual(denied);
});
