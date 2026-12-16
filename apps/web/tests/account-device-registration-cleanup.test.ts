import { afterEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  DISABLED_ID,
  ISSUED_AT,
  OTHER_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

type Scope = { userId: string; environment: "test" };
type Removal = { state: "pending"; cursor: string } | { state: "verified" } | { state: "blocked" };

const { removeAccountDeviceRegistrationPage } = await vi.importActual<{
  removeAccountDeviceRegistrationPage: (
    ctx: TestContext,
    job: Scope,
    timestamp: number,
    cursor: string | null,
  ) => Promise<Removal>;
}>("../../../convex/lib/accountDeviceRegistrationCleanup");

const scope = { userId: DISABLED_ID, environment: "test" } as const;
const verified = { state: "verified" };
const blocked = { state: "blocked" };
const otherTimestamp = ISSUED_AT + 500;
const earlierProof = { schemaVersion: 1, verifiedAbsentAt: ISSUED_AT - 1 };
const legacyJob = {
  ...scope,
  _id: "synthetic-account-job",
  schemaVersion: 1,
  version: 12,
  attempt: 0,
  notBefore: ISSUED_AT - 1,
  quarantinedAt: ISSUED_AT - 10,
  removalRequestId: "synthetic-removal-request",
  requestId: "synthetic-request",
  status: "further_inventory_pending",
  preferencesRemoval: earlierProof,
  devicesRemoval: { ...earlierProof, teardownsScheduled: 0 },
  playbackRemoval: earlierProof,
  exportsRemoval: earlierProof,
  notificationsRemoval: earlierProof,
  safetyAlertsRemoval: earlierProof,
};

function device(index: number, overrides: Partial<Row> = {}): Row {
  return {
    _id: `synthetic-device-${index}`,
    _creationTime: ISSUED_AT - 100 + index,
    adultUserId: scope.userId,
    environment: scope.environment,
    platform: "ios",
    sessionBindingHash: `synthetic-binding-${index}`,
    schemaVersion: 1,
    status: "revoked",
    version: 4,
    lastSeenVersion: 2,
    createdAt: ISSUED_AT - 100 + index,
    lastSeenAt: ISSUED_AT - 2,
    revokedAt: ISSUED_AT - 1,
    ...overrides,
  };
}

function setup(devices: Row[]) {
  const fixture = createInvitationFixture({
    trustedDevices: devices,
    accountDeletionJobs: [legacyJob],
  });
  const scheduler = { runAt: vi.fn(), runAfter: vi.fn() };
  const ctx = { ...fixture.asAdult(null), scheduler };
  return {
    ...fixture,
    scheduler,
    remove: (cursor: string | null = null, timestamp = ISSUED_AT) =>
      fixture.runMutation(() =>
        removeAccountDeviceRegistrationPage(ctx, legacyJob, timestamp, cursor),
      ),
  };
}

function auditFor(row: Row, createdAt = ISSUED_AT) {
  return {
    actorUserId: scope.userId,
    action: "device.push_reference_changed",
    targetType: "trusted_device",
    targetId: row._id,
    createdAt,
  };
}

afterEach(() => vi.restoreAllMocks());

it("clears only registration metadata on scoped revoked devices, including a marker-only row", async () => {
  const marker = device(0, { lastCallPushRegistrationVersion: 3 });
  const ref = device(1, { pushTokenRef: "synthetic-ref" });
  const destination = device(2, {
    callPushDestination: { schemaVersion: 1, tokenDigest: "0", nonce: "0", ciphertext: "0" },
  });
  const clean = device(3);
  const otherAdult = device(4, { adultUserId: OTHER_ID, status: "active", pushTokenRef: "other" });
  const otherEnvironment = device(5, {
    environment: "development",
    lastCallPushRegistrationVersion: 3,
  });
  const fixture = setup([marker, ref, destination, clean, otherAdult, otherEnvironment]);
  const expected = fixture.snapshot();
  const [expectedMarker, expectedRef, expectedDestination] = expected.trustedDevices;
  delete expectedMarker.lastCallPushRegistrationVersion;
  delete expectedRef.pushTokenRef;
  delete expectedDestination.callPushDestination;
  for (const row of [expectedMarker, expectedRef, expectedDestination]) row.version = 5;

  expect(await fixture.remove()).toEqual(verified);
  expect(fixture.tables.trustedDevices).toStrictEqual(expected.trustedDevices);
  expect(fixture.tables.accountDeletionJobs).toStrictEqual(expected.accountDeletionJobs);
  expect(fixture.db.calls.insert.map(({ table, value }) => ({ table, value }))).toEqual(
    [marker, ref, destination].map((row) => ({ table: "auditLogs", value: auditFor(row) })),
  );
  expect(fixture.db.calls.patch).toHaveLength(3);
  expect(fixture.db.calls.delete).toEqual([]);
  expect(fixture.db.calls.replace).toEqual([]);
  expect(fixture.scheduler.runAt).not.toHaveBeenCalled();
  expect(fixture.scheduler.runAfter).not.toHaveBeenCalled();

  const after = fixture.snapshot();
  expect(await fixture.remove(null, otherTimestamp)).toEqual(verified);
  expect(fixture.snapshot()).toStrictEqual(after);
  expect(fixture.db.calls.patch).toHaveLength(3);
});

it("sweeps 16 then 1 from a fresh head, and resumes through the same opaque cursor after retries", async () => {
  const devices = Array.from({ length: 17 }, (_, index) =>
    device(index, { lastCallPushRegistrationVersion: 3 }),
  );
  const fixture = setup(devices);
  const query = fixture.db.query;
  const opaqueCursor = "synthetic-opaque-device-cursor";
  const reads: (string | null | undefined)[] = [];
  vi.spyOn(fixture.db, "query").mockImplementation((table) => {
    expect(table).toBe("trustedDevices");
    const result = query(table);
    return {
      ...result,
      withIndex(index, build) {
        expect(index).toBe("by_adult_environment");
        const indexed = result.withIndex(index, build);
        return {
          ...indexed,
          async paginate({ numItems, cursor }) {
            expect(numItems).toBe(16);
            expect([null, opaqueCursor]).toContain(cursor);
            reads.push(cursor);
            const page = await indexed.paginate({
              numItems,
              cursor: cursor === null ? null : "16",
            });
            return { ...page, continueCursor: opaqueCursor };
          },
        };
      },
    };
  });

  const pending = { state: "pending", cursor: opaqueCursor };
  expect(await fixture.remove()).toEqual(pending);
  expect(fixture.db.calls.patch.map(({ id }) => id)).toEqual(
    devices.slice(0, 16).map((row) => row._id),
  );
  expect(fixture.tables.trustedDevices[16]).toStrictEqual(devices[16]);

  // Simulate losing the first response and restarting from the persisted head.
  const afterFirst = fixture.snapshot();
  expect(await fixture.remove(null, otherTimestamp)).toEqual(pending);
  expect(fixture.snapshot()).toStrictEqual(afterFirst);
  expect(await fixture.remove(opaqueCursor, otherTimestamp)).toEqual(verified);
  const afterLast = fixture.snapshot();
  expect(await fixture.remove(opaqueCursor, otherTimestamp)).toEqual(verified);
  expect(fixture.snapshot()).toStrictEqual(afterLast);
  expect(reads).toEqual([null, null, opaqueCursor, opaqueCursor]);
  expect(fixture.db.calls.patch).toHaveLength(17);
  expect(fixture.db.calls.insert.map(({ value }) => value)).toEqual([
    ...devices.slice(0, 16).map((row) => auditFor(row)),
    auditFor(devices[16], otherTimestamp),
  ]);
});

it.each([
  ["active device", { status: "active" }],
  ["unknown status", { status: "unknown" }],
  ["unknown schema", { schemaVersion: 2 }],
  ["non-integer version", { version: 1.5 }],
  ["nonpositive version", { version: 0 }],
  ["overflowing version", { version: Number.MAX_SAFE_INTEGER, lastCallPushRegistrationVersion: 3 }],
] as const)("blocks a full page before writes when a later row has %s", async (_, overrides) => {
  const fixture = setup([device(0, { lastCallPushRegistrationVersion: 3 }), device(1, overrides)]);
  const before = fixture.snapshot();
  expect(await fixture.remove()).toEqual(blocked);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
  expect(fixture.db.calls.insert).toEqual([]);
  expect(fixture.scheduler.runAt).not.toHaveBeenCalled();
});

it.each([{ adultUserId: OTHER_ID }, { environment: "development" }])(
  "blocks an incorrectly bound index result (%j)",
  async (overrides) => {
    const valid = device(0, { lastCallPushRegistrationVersion: 3 });
    const misbound = device(1, { ...overrides, lastCallPushRegistrationVersion: 3 });
    const fixture = setup([valid, misbound]);
    const query = fixture.db.query;
    vi.spyOn(fixture.db, "query").mockImplementation((table) => {
      const result = query(table);
      return {
        ...result,
        withIndex(index, build) {
          return {
            ...result.withIndex(index, build),
            paginate: async () => ({ page: [valid, misbound], isDone: true, continueCursor: "" }),
          };
        },
      };
    });

    const before = fixture.snapshot();
    expect(await fixture.remove()).toEqual(blocked);
    expect(fixture.snapshot()).toStrictEqual(before);
    expect(fixture.db.calls.patch).toEqual([]);
    expect(fixture.db.calls.insert).toEqual([]);
  },
);

it("verifies an empty scope without writing", async () => {
  const fixture = setup([device(0, { adultUserId: OTHER_ID, pushTokenRef: "other" })]);
  const before = fixture.snapshot();
  expect(await fixture.remove()).toEqual(verified);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
  expect(fixture.db.calls.insert).toEqual([]);
});

it("rolls back the page and its audit when a later audit write fails, then retries once", async () => {
  const first = device(0, { lastCallPushRegistrationVersion: 3 });
  const second = device(1, { pushTokenRef: "synthetic-ref" });
  const fixture = setup([first, second]);
  const before = fixture.snapshot();
  const insert = fixture.db.insert;
  const audit = vi.spyOn(fixture.db, "insert").mockImplementation(async (table, value) => {
    if (value.targetId === second._id) throw new Error("Synthetic audit failure");
    return insert(table, value);
  });

  await expect(fixture.remove()).rejects.toThrow("Synthetic audit failure");
  expect(fixture.db.calls.patch).toHaveLength(2);
  expect(fixture.db.calls.insert).toHaveLength(1);
  expect(fixture.snapshot()).toStrictEqual(before);

  audit.mockRestore();
  expect(await fixture.remove(null, otherTimestamp)).toEqual(verified);
  expect(fixture.tables.trustedDevices.map(({ version }) => version)).toEqual([5, 5]);
  expect(fixture.tables.auditLogs.map(({ _id, _creationTime, ...value }) => value)).toEqual([
    auditFor(first, otherTimestamp),
    auditFor(second, otherTimestamp),
  ]);
});
