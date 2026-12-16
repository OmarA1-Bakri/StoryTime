import { expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  DISABLED_ID,
  ISSUED_AT,
  OTHER_ID,
  type Row,
  type Tables,
  type TestContext,
} from "./fixtures/invitationDb";

type Result = { state: "pending"; cursor: string } | { state: "verified" } | { state: "blocked" };
const { removeAccountNotificationPage } = await vi.importActual<{
  removeAccountNotificationPage: (
    ctx: TestContext,
    job: { userId: string; environment: "test" },
    timestamp: number,
    cursor: string | null,
  ) => Promise<Result>;
}>("../../../convex/lib/accountNotificationCleanup");
const { expireCallReceipt } = await vi.importActual<{
  expireCallReceipt: (
    ctx: TestContext,
    target: { environment: "test"; receiptId: string },
    timestamp: number,
  ) => Promise<void>;
}>("../../../convex/lib/callNotificationReceipts");

const expiresAt = ISSUED_AT - 1_000;
const scope = { userId: DISABLED_ID, environment: "test" } as const;
const device = {
  _id: "revoked-device",
  adultUserId: DISABLED_ID,
  environment: "test",
  platform: "ios",
  status: "revoked",
};

function call(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    chapterId: "shared-chapter",
    callerAdultId: OTHER_ID,
    recipientAdultId: DISABLED_ID,
    environment: "test",
    open: false,
    expiresAt,
    ...overrides,
  };
}

function notification(id: string, parent: Row, deviceId = device._id): Row {
  return {
    _id: id,
    kind: "CALL_NOTIFICATION",
    schemaVersion: 1,
    payloadVersion: 1,
    environment: parent.environment,
    idempotencyKey: `call_notification:${parent._id}:${deviceId}`,
    payload: { callId: parent._id, deviceId, expiresAt },
    // The shared fixture resolves flat index fields only.
    "payload.callId": parent._id,
  };
}

function receipt(id: string, parent: Row, jobId: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    schemaVersion: 1,
    environment: parent.environment,
    jobId,
    callId: parent._id,
    chapterId: parent.chapterId,
    expiresAt: ISSUED_AT + 10,
    state: { kind: "terminal", outcome: "provider_accepted" },
    ...overrides,
  };
}

function setup(overrides: Partial<Tables>) {
  const fixture = createInvitationFixture({
    callSessions: [],
    trustedDevices: [device],
    jobs: [],
    callNotificationReceipts: [],
    callCommandReceipts: [{ _id: "shared-command", callId: "target" }],
    chapters: [{ _id: "shared-chapter" }],
    auditLogs: [{ _id: "quarantine-audit" }],
    ...overrides,
  });
  const ctx = fixture.asAdult(null);
  return {
    ...fixture,
    remove: (cursor: string | null = null) =>
      fixture.runMutation(() => removeAccountNotificationPage(ctx, scope, ISSUED_AT, cursor)),
    expire: (receiptId: string) =>
      fixture.runMutation(() =>
        expireCallReceipt(ctx, { environment: "test", receiptId }, ISSUED_AT + 10),
      ),
  };
}

it("drains many stable call pages and keeps other environments, outgoing calls and shared history", async () => {
  const target = Array.from({ length: 36 }, (_, index) => call(`target-${index}`));
  const outgoing = call("outgoing", { recipientAdultId: OTHER_ID, callerAdultId: DISABLED_ID });
  const otherEnvironment = call("development", { environment: "development" });
  const otherJob = { ...notification("shared-job", target[0]), kind: "COMPOSE_REPLAY" };
  const preserved = [
    notification("outgoing-job", outgoing),
    notification("dev-job", otherEnvironment),
  ];
  const preservedReceipts = [
    receipt("outgoing-receipt", outgoing, "outgoing-job"),
    receipt("dev-receipt", otherEnvironment, "dev-job"),
  ];
  const fixture = setup({
    callSessions: [otherEnvironment, ...target, outgoing],
    jobs: [
      ...preserved,
      ...target.map((parent) => notification(`job-${parent._id}`, parent)),
      otherJob,
    ],
    callNotificationReceipts: [
      ...target.map((parent) => receipt(`receipt-${parent._id}`, parent, `job-${parent._id}`)),
      ...preservedReceipts,
    ],
  });
  const before = fixture.snapshot();
  const cursors = new Set<string>();
  let result = await fixture.remove();
  for (let page = 1; page <= target.length && result.state === "pending"; page++) {
    expect(cursors.has(result.cursor)).toBe(false);
    cursors.add(result.cursor);
    result = await fixture.remove(result.cursor);
  }
  expect(cursors.size).toBeGreaterThan(2);
  expect(result).toEqual({ state: "verified" });
  expect(await fixture.remove()).toEqual({ state: "pending", cursor: [...cursors][0] });
  expect(fixture.snapshot()).toEqual({
    ...before,
    jobs: [...preserved, otherJob],
    callNotificationReceipts: preservedReceipts,
  });
});

it("restarts an overflowing page after concurrent receipt expiry and supports orphaned rows", async () => {
  const parent = call("overflow");
  const jobs = Array.from({ length: 51 }, (_, index) =>
    notification(`job-${index}`, parent, `erased-device-${index}`),
  );
  const receipts = [
    ...Array.from({ length: 51 }, (_, index) =>
      receipt(`orphan-${index}`, parent, `expired-job-${index}`),
    ),
    ...jobs.map((job) => receipt(`receipt-${job._id}`, parent, job._id)),
  ];
  const firstPage = Array.from({ length: 8 }, (_, index) => call(`earlier-${index}`));
  const fixture = setup({
    callSessions: [...firstPage, parent],
    jobs,
    callNotificationReceipts: receipts,
  });
  const start = await fixture.remove();
  expect(start.state).toBe("pending");
  if (start.state !== "pending") throw new Error("expected a continuation");
  expect(await fixture.remove(start.cursor)).toEqual(start);
  expect(fixture.tables.jobs.length).toBeGreaterThan(0);
  expect(fixture.tables.callNotificationReceipts.length).toBeGreaterThan(0);

  await Promise.all([fixture.expire("orphan-50"), fixture.remove(start.cursor)]);
  expect(await fixture.db.get("orphan-50")).toBeNull();
  let result: Result = start;
  for (let batch = 0; batch < jobs.length && result.state === "pending"; batch++) {
    expect(result.cursor).toBe(start.cursor);
    result = await fixture.remove(result.cursor);
  }
  expect(result).toEqual({ state: "verified" });
  expect(await fixture.remove(start.cursor)).toEqual({ state: "verified" });
  expect(fixture.tables.jobs).toEqual([]);
  expect(fixture.tables.callNotificationReceipts).toEqual([]);
  expect(fixture.tables.callSessions).toEqual([...firstPage, parent]);
});

it.each([
  "device owner",
  "device environment",
  "job environment",
  "job schema",
  "dispatch key",
  "receipt environment",
  "receipt chapter",
  "foreign job",
  "other job kind",
  "reverse foreign receipt",
  "duplicate job receipts",
])("blocks %s before committing any deletes on that call page", async (mismatch) => {
  const valid = call("valid");
  const invalid = call("invalid");
  const foreign = call("foreign", { recipientAdultId: OTHER_ID });
  const validJob = notification("valid-job", valid, "erased-device");
  const invalidJob = notification("invalid-job", invalid);
  const foreignJob = notification("foreign-job", foreign);
  const otherJob = { ...notification("other-job", invalid), kind: "COMPOSE_REPLAY" };
  const invalidReceipt = receipt("invalid-receipt", invalid, invalidJob._id);
  const devices = [{ ...device }];
  const receipts = [receipt("valid-receipt", valid, validJob._id), invalidReceipt];
  switch (mismatch) {
    case "device owner":
      devices[0].adultUserId = OTHER_ID;
      break;
    case "device environment":
      devices[0].environment = "development";
      break;
    case "job environment":
      invalidJob.environment = "development";
      break;
    case "job schema":
      invalidJob.schemaVersion = 2;
      break;
    case "dispatch key":
      invalidJob.idempotencyKey = foreignJob.idempotencyKey;
      break;
    case "receipt environment":
      invalidReceipt.environment = "development";
      break;
    case "receipt chapter":
      invalidReceipt.chapterId = "another-chapter";
      break;
    case "foreign job":
      invalidReceipt.jobId = foreignJob._id;
      break;
    case "other job kind":
      invalidReceipt.jobId = otherJob._id;
      break;
    case "reverse foreign receipt":
      invalidReceipt.callId = foreign._id;
      break;
    case "duplicate job receipts":
      receipts.push({ ...invalidReceipt, _id: "duplicate-receipt" });
      break;
  }
  const fixture = setup({
    callSessions: [valid, invalid, foreign],
    jobs: [validJob, invalidJob, foreignJob, otherJob],
    callNotificationReceipts: receipts,
    trustedDevices: devices,
  });
  const before = fixture.snapshot();
  expect(await fixture.remove()).toEqual({ state: "blocked" });
  expect(fixture.db.calls.delete).toEqual([]);
  expect(fixture.snapshot()).toEqual(before);
});

it("blocks an open recipient call before removing any historical rows", async () => {
  const target = call("target");
  const fixture = setup({
    callSessions: [target, call("open", { open: true })],
    jobs: [notification("job", target)],
  });
  expect(await fixture.remove()).toEqual({ state: "blocked" });
  expect(fixture.db.calls.delete).toEqual([]);
});

it("rolls back a mid-page write failure and can replay the same cleanup", async () => {
  const target = call("target");
  const fixture = setup({
    callSessions: [target],
    jobs: [notification("job", target)],
    callNotificationReceipts: [receipt("receipt", target, "job")],
  });
  const before = fixture.snapshot();
  const deleteRow = fixture.db.delete;
  const writes = vi.spyOn(fixture.db, "delete");
  writes.mockImplementationOnce(deleteRow).mockRejectedValueOnce(new Error("write interrupted"));
  try {
    await expect(fixture.remove()).rejects.toThrow("write interrupted");
  } finally {
    writes.mockRestore();
  }
  expect(fixture.snapshot()).toEqual(before);
  expect(await fixture.remove()).toEqual({ state: "verified" });
  expect(await fixture.remove()).toEqual({ state: "verified" });
  expect(fixture.snapshot()).toEqual({ ...before, jobs: [], callNotificationReceipts: [] });
});
