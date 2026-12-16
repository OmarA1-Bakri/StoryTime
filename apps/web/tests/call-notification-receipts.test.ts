import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInvitationFixture, type Database } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, internalQueryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: internalMutationGeneric, internalQuery: internalQueryGeneric };
});

type Environment = { environment: "development" | "test" };
type Target = Environment & { receiptId: string };
type Candidate = Pick<Target, "receiptId"> & { version: number };
type Worker = Target & Candidate & { workerId: string };
type Lease = Omit<Worker, "environment"> & { leaseExpiresAt: number; ticketId: string };
type Outcome =
  "pending" | "provider_accepted" | "provider_rejected" | "unregistered" | "unavailable";
type Ticket = Environment & {
  jobId: string;
  dispatchKey: string;
  ticketId: string;
  pushTokenRef: string;
  expiresAt: number;
};
type Context = { db: Database; scheduler: { runAt: ReturnType<typeof vi.fn> } };
type Handler<Args, Result = null> = {
  _handler(ctx: Context, args: Args): Promise<Result>;
  isInternal?: boolean;
  isPublic?: boolean;
};

const receipts = await vi.importActual<{
  persist: Handler<Ticket>;
  listDue: Handler<Environment, Candidate[]>;
  claim: Handler<Worker, Lease | null>;
  finish: Handler<Worker & { outcome: Outcome }>;
  expire: Handler<Target>;
}>("../../../convex/callNotificationReceipts");
const sendQueue = await vi.importActual<{
  maintain: Handler<{ jobId: string }, void>;
  purge: Handler<{ jobId: string }, void>;
}>("../../../convex/callNotificationJobs");

const start = 100_000;
const initialDelay = 15 * 60_000;
const retention = 24 * 60 * 60_000;
const due = start + initialDelay;
const scope = { environment: "test" } as const;
const callId = "call-target";
const chapterId = "chapter-target";
const deviceId = "device-target";
const callerAdultId = "adult-caller";
const recipientAdultId = "adult-target";
const rotatedRef = `pushref_${"2".repeat(32)}`;
const ticket = {
  ...scope,
  jobId: "notification-job",
  dispatchKey: `call_notification:${callId}:${deviceId}`,
  ticketId: "00000000-0000-4000-8000-000000000001",
  pushTokenRef: `pushref_${"1".repeat(32)}`,
  expiresAt: start + 60_000,
};
const pushDestination = {
  schemaVersion: 1,
  tokenDigest: "synthetic-digest",
  nonce: "synthetic-nonce",
  ciphertext: "synthetic-ciphertext",
};

function fixture() {
  const f = createInvitationFixture({
    callSessions: [
      {
        _id: callId,
        _creationTime: start,
        ...scope,
        status: "RINGING",
        open: true,
        chapterId,
        callerAdultId,
        recipientAdultId,
        expiresAt: ticket.expiresAt,
        version: 3,
      },
    ],
    jobs: [
      {
        _id: ticket.jobId,
        _creationTime: start,
        ...scope,
        kind: "CALL_NOTIFICATION",
        status: "CLAIMED",
        dispatch: "authorized",
        idempotencyKey: ticket.dispatchKey,
        payload: {
          callId,
          deviceId,
          expiresAt: ticket.expiresAt,
          pushTokenRef: ticket.pushTokenRef,
        },
        lease: { workerId: "dispatch_worker", phase: "publishing", expiresAt: start + 10_000 },
        version: 3,
      },
    ],
    trustedDevices: [
      {
        _id: deviceId,
        _creationTime: start,
        ...scope,
        adultUserId: recipientAdultId,
        status: "active",
        platform: "ios",
        pushTokenRef: ticket.pushTokenRef,
        callPushDestination: pushDestination,
        version: 2,
      },
    ],
  });
  const scheduler = { runAt: vi.fn().mockResolvedValue("synthetic-expiry") };
  const ctx = { db: f.db, scheduler };
  function run<Args, Result>(handler: Handler<Args, Result>, args: Args) {
    return f.runMutation(() => handler._handler(ctx, args));
  }
  function list() {
    return receipts.listDue._handler(ctx, scope);
  }
  async function claim(workerId = "receipt_worker") {
    const [candidate] = await list();
    if (!candidate) throw new Error("Expected a due receipt");
    return run(receipts.claim, { ...scope, ...candidate, workerId });
  }
  async function requireLease(workerId?: string) {
    const lease = await claim(workerId);
    if (!lease) throw new Error("Expected a receipt lease");
    const { receiptId, version, workerId: owner, leaseExpiresAt } = lease;
    return { ...scope, receiptId, version, workerId: owner, leaseExpiresAt };
  }
  function quarantine(userId = recipientAdultId, environment: Environment["environment"] = "test") {
    return f.db.insert("accountDeletionJobs", {
      userId,
      environment,
      quarantinedAt: Date.now(),
      status: "pending",
    });
  }
  return { ...f, ctx, scheduler, run, list, claim, requireLease, quarantine };
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("private Expo receipt ledger", () => {
  it("registers only internal functions", () => {
    for (const handler of Object.values(receipts)) {
      expect(handler.isInternal).toBe(true);
      expect(handler.isPublic).toBeFalsy();
    }
  });

  it("deduplicates concurrent and late exact writes, even after the dispatch job is purged", async () => {
    const f = fixture();
    expect(
      await Promise.all([f.run(receipts.persist, ticket), f.run(receipts.persist, ticket)]),
    ).toEqual([null, null]);
    expect(f.tables.callNotificationReceipts).toHaveLength(1);
    const [row] = f.tables.callNotificationReceipts;
    const target = { ...scope, receiptId: row._id };
    expect(f.scheduler.runAt).toHaveBeenCalledTimes(1);
    expect(f.scheduler.runAt).toHaveBeenCalledWith(start + retention, expect.anything(), target);
    await expect(
      f.run(receipts.persist, { ...ticket, ticketId: "00000000-0000-4000-8000-000000000002" }),
    ).rejects.toHaveProperty("data.code", "call_notification_receipt_denied");

    vi.setSystemTime(ticket.expiresAt);
    await f.run(sendQueue.maintain, { jobId: ticket.jobId });
    vi.setSystemTime(ticket.expiresAt + 60_000);
    await f.run(sendQueue.purge, { jobId: ticket.jobId });
    expect(f.tables.jobs).toEqual([]);
    expect(await f.run(receipts.persist, ticket)).toBeNull();
    vi.setSystemTime(due - 1);
    expect(await f.list()).toEqual([]);

    vi.setSystemTime(due);
    expect(await f.list()).toEqual([{ receiptId: row._id, version: 1 }]);
    const lease = await f.claim();
    expect(lease).toEqual({
      receiptId: row._id,
      version: 2,
      workerId: "receipt_worker",
      leaseExpiresAt: due + 30_000,
      ticketId: ticket.ticketId,
    });
    await f.run(receipts.finish, {
      ...target,
      version: 2,
      workerId: "receipt_worker",
      outcome: "provider_accepted",
    });
    const [terminal] = f.tables.callNotificationReceipts;
    expect(terminal.state).toEqual({ kind: "terminal", outcome: "provider_accepted" });
    expect(terminal.notBefore).toBeUndefined();
    expect(await f.run(receipts.persist, ticket)).toBeNull();
    expect(await f.list()).toEqual([]);
    expect(f.tables.callSessions[0]).toMatchObject({ status: "RINGING", version: 3 });
    expect(f.scheduler.runAt).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + retention - 1);
    await f.run(receipts.expire, target);
    expect(f.tables.callNotificationReceipts).toHaveLength(1);
    vi.setSystemTime(start + retention);
    await f.run(receipts.expire, { ...target, environment: "development" });
    expect(f.tables.callNotificationReceipts).toHaveLength(1);
    await f.run(receipts.expire, target);
    await f.run(receipts.expire, target);
    expect(f.tables.callNotificationReceipts).toEqual([]);
    await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty("data.code");
  });

  it.each([
    ["wrong environment", { environment: "development" }],
    ["wrong job", { jobId: "another-job" }],
    ["wrong key", { dispatchKey: "another:key" }],
    ["invalid key", { dispatchKey: "invalid key" }],
    ["wrong original reference", { pushTokenRef: rotatedRef }],
    ["invalid reference", { pushTokenRef: "invalid" }],
    ["invalid ticket", { ticketId: "invalid" }],
    ["wrong deadline", { expiresAt: ticket.expiresAt + 1 }],
    ["unsafe deadline", { expiresAt: Number.MAX_SAFE_INTEGER + 1 }],
  ] as const)("denies persistence for %s", async (_, mismatch) => {
    const f = fixture();
    await expect(f.run(receipts.persist, { ...ticket, ...mismatch })).rejects.toHaveProperty(
      "data.code",
      "call_notification_receipt_denied",
    );
    expect(f.tables.callNotificationReceipts).toBeUndefined();
    expect(f.scheduler.runAt).not.toHaveBeenCalled();
  });

  it.each([
    { dispatch: "prepared" },
    { dispatch: "unknown", status: "DEAD_LETTER" },
    { kind: "PRIVACY_EXPORT" },
    { environment: "development" },
    { lease: undefined },
  ])("requires an authorized publishing job (%#)", async (job) => {
    const f = fixture();
    await f.db.patch(ticket.jobId, job);
    await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty("data.code");
    expect(f.tables.callNotificationReceipts).toBeUndefined();
  });

  it("never commits the ticket if scheduling expiry fails", async () => {
    const f = fixture();
    f.scheduler.runAt.mockRejectedValueOnce(new Error("synthetic scheduling failure"));
    await expect(f.run(receipts.persist, ticket)).rejects.toThrow("synthetic scheduling failure");
    expect(f.tables.callNotificationReceipts).toBeUndefined();
    expect(await f.run(receipts.persist, ticket)).toBeNull();
    expect(f.tables.callNotificationReceipts).toHaveLength(1);
  });

  it("returns at most 16 opaque due candidates without crossing environments", async () => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    const [original] = f.tables.callNotificationReceipts;
    const { _id, _creationTime, ...fields } = original;
    for (let n = 0; n < 20; n++) {
      await f.db.insert("callNotificationReceipts", { ...fields, jobId: `synthetic-job-${n}` });
    }
    const unrelated = await f.db.insert("callNotificationReceipts", {
      ...fields,
      environment: "development",
      notBefore: due - 1,
    });
    vi.setSystemTime(due);
    const candidates = await f.list();
    expect(candidates).toHaveLength(16);
    expect(candidates).not.toContainEqual({ receiptId: unrelated, version: 1 });
    for (const candidate of candidates) {
      expect(Object.keys(candidate).sort()).toEqual(["receiptId", "version"]);
    }
    vi.stubEnv("APP_ENV", "production");
    expect(await f.list()).toEqual([]);
    expect(
      await f.run(receipts.claim, { ...scope, ...candidates[0], workerId: "worker" }),
    ).toBeNull();
    await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty("data.code");
  });

  it("recovers the exact expired lease and fences concurrent and stale workers", async () => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    vi.setSystemTime(due);
    const [candidate] = await f.list();
    const command = { ...scope, ...candidate, workerId: "first" };
    expect(await f.run(receipts.claim, { ...command, workerId: "invalid id" })).toBeNull();
    const claims = await Promise.all([
      f.run(receipts.claim, command),
      f.run(receipts.claim, { ...command, workerId: "second" }),
    ]);
    expect(claims[1]).toBeNull();
    expect(await f.list()).toEqual([]);
    vi.setSystemTime(due + 30_000);
    await f.run(receipts.finish, { ...command, version: 2, outcome: "unregistered" });
    expect(f.tables.trustedDevices[0].version).toBe(2);
    const { leaseExpiresAt, ...lease } = await f.requireLease("replacement");
    expect(lease.version).toBe(3);
    expect(leaseExpiresAt).toBe(due + 60_000);
    await f.run(receipts.finish, { ...lease, workerId: "first", outcome: "unregistered" });
    await f.run(receipts.finish, { ...command, version: 2, outcome: "unregistered" });
    await f.run(receipts.finish, { ...lease, environment: "development", outcome: "unregistered" });
    expect(f.tables.trustedDevices[0].version).toBe(2);
    await f.run(receipts.finish, { ...lease, outcome: "provider_rejected" });
    expect(f.tables.callNotificationReceipts[0].state).toEqual({
      kind: "terminal",
      outcome: "provider_rejected",
    });
  });

  it.each(["pending", "unavailable"] as const)("bounds retries for %s", async (outcome) => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    let at = due;
    for (let i = 0; i < 6; i++) {
      vi.setSystemTime(at);
      const { leaseExpiresAt: _, ...lease } = await f.requireLease();
      await f.run(receipts.finish, { ...lease, outcome });
      at += initialDelay * 2 ** i;
      vi.setSystemTime(at - 1);
      expect(await f.list()).toEqual([]);
    }
    expect(f.tables.callNotificationReceipts[0]).toMatchObject({
      attempt: 6,
      state: { kind: "terminal", outcome: "unavailable" },
    });
  });

  it("bounds abandoned leases without exposing the ticket after the last attempt", async () => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    vi.setSystemTime(due);
    for (let attempt = 1; attempt <= 6; attempt++) {
      const lease = await f.requireLease();
      vi.setSystemTime(lease.leaseExpiresAt);
    }
    expect(await f.claim()).toBeNull();
    expect(await f.list()).toEqual([]);
    expect(f.tables.callNotificationReceipts[0]).toMatchObject({
      attempt: 6,
      state: { kind: "terminal", outcome: "unavailable" },
    });
  });

  it("never leases at the retention deadline when scheduled cleanup has been delayed", async () => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    vi.setSystemTime(due);
    const [candidate] = await f.list();
    vi.setSystemTime(start + retention);
    expect(await f.list()).toEqual([]);
    expect(await f.run(receipts.claim, { ...scope, ...candidate, workerId: "worker" })).toBeNull();
  });

  it.each([false, true])(
    "compare-clears only the original binding (rotated %s)",
    async (rotate) => {
      const f = fixture();
      await f.run(receipts.persist, ticket);
      vi.setSystemTime(due);
      const { leaseExpiresAt: _, ...lease } = await f.requireLease();
      if (rotate) await f.db.patch(deviceId, { pushTokenRef: rotatedRef, version: 3 });
      await f.run(receipts.finish, { ...lease, outcome: "unregistered" });
      await f.run(receipts.finish, { ...lease, outcome: "unregistered" });
      expect(f.tables.trustedDevices[0].pushTokenRef).toBe(rotate ? rotatedRef : undefined);
      expect(f.tables.trustedDevices[0].callPushDestination).toEqual(
        rotate ? pushDestination : undefined,
      );
      expect(f.tables.trustedDevices[0].version).toBe(3);
      expect(f.tables.callNotificationReceipts[0].state).toEqual({
        kind: "terminal",
        outcome: "unregistered",
      });
    },
  );

  it("lets deletion fence persistence, ticket exposure and late completion", async () => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    vi.setSystemTime(due);
    const { leaseExpiresAt, ...lease } = await f.requireLease();
    await f.db.insert("chapterDeletionRequests", { chapterId, ...scope, status: "quarantined" });
    await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty("data.code");
    await f.run(receipts.finish, { ...lease, outcome: "unregistered" });
    expect(f.tables.trustedDevices[0].version).toBe(2);
    vi.setSystemTime(leaseExpiresAt);
    expect(await f.claim()).toBeNull();
    expect(f.tables.callNotificationReceipts).toEqual([]);
    await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty("data.code");
  });

  it("denies first persistence after the recipient's account is quarantined", async () => {
    const f = fixture();
    await f.quarantine();
    await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty(
      "data.code",
      "call_notification_receipt_denied",
    );
    expect(f.tables.callNotificationReceipts).toBeUndefined();
    expect(f.scheduler.runAt).not.toHaveBeenCalled();
  });

  it("fences an already-listed receipt and deletes it on claim after quarantine", async () => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    vi.setSystemTime(due);
    const [candidate] = await f.list();
    const command = { ...scope, ...candidate, workerId: "receipt_worker" };

    await f.quarantine();
    await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty(
      "data.code",
      "call_notification_receipt_denied",
    );
    expect(await f.run(receipts.claim, command)).toBeNull();
    expect(await f.run(receipts.claim, command)).toBeNull();
    expect(await f.list()).toEqual([]);
    await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty(
      "data.code",
      "call_notification_receipt_denied",
    );
    expect(f.tables.callNotificationReceipts).toEqual([]);
    expect(f.scheduler.runAt).toHaveBeenCalledTimes(1);
  });

  it.each(["pending", "unregistered"] as const)(
    "drops a late %s result after quarantine without rescheduling or touching the device",
    async (outcome) => {
      const f = fixture();
      await f.run(receipts.persist, ticket);
      vi.setSystemTime(ticket.expiresAt);
      await f.run(sendQueue.maintain, { jobId: ticket.jobId });
      vi.setSystemTime(ticket.expiresAt + 60_000);
      await f.run(sendQueue.purge, { jobId: ticket.jobId });
      expect(f.tables.jobs).toEqual([]);
      vi.setSystemTime(due);
      const { leaseExpiresAt, ...lease } = await f.requireLease();
      const [device] = structuredClone(f.tables.trustedDevices);

      vi.setSystemTime(due + 1);
      await f.quarantine();
      await f.run(receipts.finish, { ...lease, outcome });
      await f.run(receipts.finish, { ...lease, outcome });
      expect(f.tables.trustedDevices).toEqual([device]);
      expect(f.tables.callNotificationReceipts).toEqual([]);
      await f.run(receipts.expire, { ...scope, receiptId: lease.receiptId });
      vi.setSystemTime(leaseExpiresAt);
      expect(await f.list()).toEqual([]);
      await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty("data.code");
    },
  );

  it("reconciles after a call ends despite removal of other adults or in other environments", async () => {
    const f = fixture();
    await f.quarantine(callerAdultId);
    await f.quarantine("adult-unrelated");
    await f.quarantine(recipientAdultId, "development");
    await f.run(receipts.persist, ticket);
    await f.db.patch(callId, { open: false, status: "ENDED" });
    vi.setSystemTime(due);
    const { leaseExpiresAt: _, ...lease } = await f.requireLease();
    await f.run(receipts.finish, { ...lease, outcome: "provider_accepted" });
    expect(f.tables.callNotificationReceipts[0].state).toEqual({
      kind: "terminal",
      outcome: "provider_accepted",
    });
    expect(await f.run(receipts.persist, ticket)).toBeNull();
  });
});
