import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  PROFILE_ID,
  type Database,
  type Row,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, internalQueryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: internalMutationGeneric, internalQuery: internalQueryGeneric };
});

const scope = { environment: "test" } as const;
type Scope = typeof scope;
type Target = Scope & { receiptId: string };
type Fence = Target & { version: number; workerId: string };
type Outcome =
  "pending" | "provider_accepted" | "provider_rejected" | "unregistered" | "unavailable";
type Context = { db: Database; scheduler: { runAt: ReturnType<typeof vi.fn> } };
type Handler<Args, Result = null> = { _handler(ctx: Context, args: Args): Promise<Result> };

const start = 100_000;
const due = start + 15 * 60_000;
const retention = 24 * 60 * 60_000;
const chapterId = "chapter-target";
const callId = "call-target";
const adultId = "adult-target";
const deviceId = "device-target";
const ticket = {
  ...scope,
  jobId: "notification-job",
  dispatchKey: `call_notification:${callId}:${deviceId}`,
  ticketId: "00000000-0000-4000-8000-000000000001",
  pushTokenRef: `pushref_${"1".repeat(32)}`,
  expiresAt: start + 60_000,
};
const zeroUsage = {
  tickets: 0,
  providerAccepted: 0,
  providerRejected: 0,
  unregistered: 0,
  unavailable: 0,
  foregroundAcks: 0,
  videoBytes: 0,
  captionsBytes: 0,
  thumbnailBytes: 0,
};

const receipts = await vi.importActual<{
  persist: Handler<typeof ticket>;
  claim: Handler<Fence, (Fence & { leaseExpiresAt: number }) | null>;
  finish: Handler<Fence & { outcome: Outcome }>;
  expire: Handler<Target>;
}>("../../../convex/callNotificationReceipts");
const sendQueue = await vi.importActual<{
  purge: Handler<{ jobId: string }, void>;
}>("../../../convex/callNotificationJobs");
const { acknowledgeCallPrompt, recordCallPromptReceipt } = await vi.importActual<{
  acknowledgeCallPrompt(ctx: Context, call: Row, device: Row, now: number): Promise<void>;
  recordCallPromptReceipt(
    ctx: Context,
    fence: { jobId: string; version: number; workerId: string; outcome: "accepted" },
    now: number,
  ): Promise<void>;
}>("../../../convex/lib/callNotificationJobs");

function fixture() {
  const f = createInvitationFixture({
    chapters: [
      {
        _id: chapterId,
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        status: "DRAFT",
        version: 5,
        createdAt: start,
        updatedAt: start,
      },
    ],
    callSessions: [
      {
        ...scope,
        _id: callId,
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        chapterId,
        recipientAdultId: adultId,
        callerAdultId: "adult-caller",
        status: "RINGING",
        open: true,
        authorityRevision: 1,
        expiresAt: ticket.expiresAt,
      },
    ],
    jobs: [
      {
        ...scope,
        _id: ticket.jobId,
        _creationTime: start,
        createdAt: start,
        version: 3,
        updatedAt: start,
        idempotencyKey: ticket.dispatchKey,
        kind: "CALL_NOTIFICATION",
        status: "CLAIMED",
        dispatch: "authorized",
        lease: { workerId: "send-worker", phase: "publishing", expiresAt: start + 10_000 },
        payload: {
          callId,
          deviceId,
          authorityRevision: 1,
          expiresAt: ticket.expiresAt,
          pushTokenRef: ticket.pushTokenRef,
        },
      },
    ],
    trustedDevices: [
      {
        ...scope,
        _id: deviceId,
        status: "active",
        adultUserId: adultId,
        platform: "ios",
        version: 2,
        pushTokenRef: ticket.pushTokenRef,
        callPushDestination: {
          schemaVersion: 1,
          tokenDigest: "synthetic-digest",
          nonce: "synthetic-nonce",
          ciphertext: "synthetic-ciphertext",
        },
      },
    ],
  });
  const ctx = { db: f.db, scheduler: { runAt: vi.fn().mockResolvedValue("synthetic-expiry") } };
  function run<Args, Result>(handler: Handler<Args, Result>, args: Args) {
    return f.runMutation(() => handler._handler(ctx, args));
  }
  function target() {
    return { ...scope, receiptId: f.tables.callNotificationReceipts[0]._id };
  }
  function claim() {
    const version = f.tables.callNotificationReceipts[0].version as number;
    return run(receipts.claim, { ...target(), version, workerId: "receipt-worker" });
  }
  async function lease() {
    const candidate = await claim();
    if (!candidate) throw new Error("Expected a receipt lease");
    return {
      ...target(),
      version: candidate.version,
      workerId: candidate.workerId,
      leaseExpiresAt: candidate.leaseExpiresAt,
    };
  }
  function usage() {
    return f.tables.chapters[0].deliveryUsage;
  }
  return { ...f, ctx, run, target, claim, lease, usage };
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

describe("chapter notification delivery usage", () => {
  it("counts concurrent ticket writes once and preserves the send fence", async () => {
    const f = fixture();
    await Promise.all([f.run(receipts.persist, ticket), f.run(receipts.persist, ticket)]);
    expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1 });
    expect(f.tables.jobs[0]).toMatchObject({
      version: 3,
      updatedAt: start,
      receiptPersisted: true,
    });
    expect(f.tables.chapters[0]).toMatchObject({ version: 5, createdAt: start, updatedAt: start });
    await f.runMutation(() =>
      recordCallPromptReceipt(
        f.ctx,
        { jobId: ticket.jobId, version: 3, workerId: "send-worker", outcome: "accepted" },
        Date.now(),
      ),
    );
    expect(f.tables.jobs[0]).toMatchObject({
      status: "COMPLETE",
      dispatch: "accepted",
      receiptPersisted: true,
    });
    expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1 });
  });

  it("counts an acknowledgement-first ticket and consumes the original proof", async () => {
    const f = fixture();
    await f.runMutation(() =>
      acknowledgeCallPrompt(
        f.ctx,
        f.tables.callSessions[0],
        f.tables.trustedDevices[0],
        Date.now(),
      ),
    );
    expect(f.tables.jobs[0]).toMatchObject({ status: "COMPLETE", dispatch: "unknown", version: 4 });
    await f.run(receipts.persist, ticket);
    await f.run(receipts.persist, ticket);
    expect(f.tables.jobs[0]).toMatchObject({ receiptPersisted: true, version: 5 });
    expect(f.tables.jobs[0].acknowledgedDispatch).toBeUndefined();
    expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1 });
  });

  it("preserves the ticket marker when acknowledgement follows persistence", async () => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    await f.runMutation(() =>
      acknowledgeCallPrompt(
        f.ctx,
        f.tables.callSessions[0],
        f.tables.trustedDevices[0],
        Date.now(),
      ),
    );
    await f.run(receipts.persist, ticket);
    expect(f.tables.jobs[0]).toMatchObject({
      status: "COMPLETE",
      dispatch: "unknown",
      receiptPersisted: true,
    });
    expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1 });
  });

  it.each([false, true])(
    "denies reopening after receipt expiry with a stranded send job (legacy %s)",
    async (legacy) => {
      const f = fixture();
      await f.run(receipts.persist, ticket);
      if (legacy) {
        await f.db.patch(ticket.jobId, { receiptPersisted: undefined });
        await f.db.patch(chapterId, { deliveryUsage: undefined });
        await f.db.delete(f.target().receiptId);
      }
      vi.setSystemTime(start + retention);
      if (!legacy) await f.run(receipts.expire, f.target());
      await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty(
        "data.code",
        "call_notification_receipt_denied",
      );
      expect(f.tables.callNotificationReceipts).toEqual([]);
      expect(f.tables.jobs[0]).toMatchObject({ status: "CLAIMED", dispatch: "authorized" });
      expect(f.usage()).toEqual(legacy ? undefined : { ...zeroUsage, tickets: 1 });
    },
  );

  it("still admits a delayed authorized first ticket after the send deadline", async () => {
    const f = fixture();
    vi.setSystemTime(ticket.expiresAt + 1);
    await f.run(receipts.persist, ticket);
    expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1 });
  });

  it.each([
    ["provider_accepted", "providerAccepted"],
    ["provider_rejected", "providerRejected"],
    ["unregistered", "unregistered"],
  ] as const)("counts %s once after the job has been purged", async (outcome, metric) => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    vi.setSystemTime(ticket.expiresAt + 60_000);
    await f.run(sendQueue.purge, { jobId: ticket.jobId });
    expect(f.tables.jobs).toEqual([]);
    vi.setSystemTime(due);
    const lease = await f.lease();
    await f.run(receipts.finish, { ...lease, version: lease.version - 1, outcome });
    expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1 });
    await Promise.all([
      f.run(receipts.finish, { ...lease, outcome }),
      f.run(receipts.finish, { ...lease, outcome }),
    ]);
    expect(f.tables.callNotificationReceipts[0].state).toEqual({ kind: "terminal", outcome });
    vi.setSystemTime(start + retention);
    await f.run(receipts.expire, f.target());
    expect(f.tables.callNotificationReceipts).toEqual([]);
    expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1, [metric]: 1 });
  });

  it.each(["finish", "abandoned lease"] as const)(
    "counts unavailable only at terminal exhaustion (%s)",
    async (exhaustion) => {
      const f = fixture();
      await f.run(receipts.persist, ticket);
      vi.setSystemTime(due);
      for (let attempt = 1; attempt <= 6; attempt++) {
        const lease = await f.lease();
        if (exhaustion === "finish") {
          await f.run(receipts.finish, { ...lease, outcome: "pending" });
          vi.setSystemTime(Date.now() + (due - start) * 2 ** (attempt - 1));
        } else {
          vi.setSystemTime(lease.leaseExpiresAt);
        }
        if (attempt < 6) expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1 });
      }
      expect(await f.claim()).toBeNull();
      expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1, unavailable: 1 });
    },
  );

  it("counts only the newly observed outcome of a legacy pending receipt", async () => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    await f.db.patch(ticket.jobId, { receiptPersisted: undefined });
    await f.db.patch(chapterId, { deliveryUsage: undefined });
    await f.run(receipts.persist, ticket);
    expect(f.usage()).toBeUndefined();
    vi.setSystemTime(due);
    const lease = await f.lease();
    await f.run(receipts.finish, { ...lease, outcome: "provider_accepted" });
    await f.run(receipts.persist, ticket);
    expect(f.usage()).toEqual({ ...zeroUsage, providerAccepted: 1 });
  });

  it.each(["account", "chapter"] as const)(
    "ignores terminal completions under %s quarantine",
    async (kind) => {
      const f = fixture();
      await f.run(receipts.persist, ticket);
      vi.setSystemTime(due);
      const lease = await f.lease();
      if (kind === "account") {
        await f.db.insert("accountDeletionJobs", { ...scope, userId: adultId, status: "pending" });
      } else {
        await f.db.insert("chapterDeletionRequests", {
          ...scope,
          chapterId,
          status: "quarantined",
        });
      }
      await f.run(receipts.finish, { ...lease, outcome: "unregistered" });
      await expect(f.run(receipts.persist, ticket)).rejects.toHaveProperty("data.code");
      expect(f.usage()).toEqual({ ...zeroUsage, tickets: 1 });
      expect(f.tables.trustedDevices[0].pushTokenRef).toBe(ticket.pushTokenRef);
    },
  );

  it("rolls back a failed expiry schedule and leaves no chapter usage", async () => {
    const f = fixture();
    f.ctx.scheduler.runAt.mockRejectedValueOnce(new Error("synthetic scheduling failure"));
    await expect(f.run(receipts.persist, ticket)).rejects.toThrow("synthetic scheduling failure");
    expect(f.tables.callNotificationReceipts).toBeUndefined();
    expect(f.tables.jobs[0].receiptPersisted).toBeUndefined();
    expect(f.usage()).toBeUndefined();
  });

  it("rolls back terminalization and destination clearing when the counter cannot advance", async () => {
    const f = fixture();
    await f.run(receipts.persist, ticket);
    const saturatedUsage = { ...zeroUsage, tickets: 1, unregistered: Number.MAX_SAFE_INTEGER };
    await f.db.patch(chapterId, { deliveryUsage: saturatedUsage });
    vi.setSystemTime(due);
    const lease = await f.lease();
    const pendingReceipt = structuredClone(f.tables.callNotificationReceipts[0]);
    await expect(
      f.run(receipts.finish, { ...lease, outcome: "unregistered" }),
    ).rejects.toHaveProperty("data.code", "delivery_usage_overflow");
    expect(f.tables.callNotificationReceipts[0]).toEqual(pendingReceipt);
    expect(f.tables.trustedDevices[0].pushTokenRef).toBe(ticket.pushTokenRef);
    expect(f.usage()).toEqual(saturatedUsage);
  });
});
