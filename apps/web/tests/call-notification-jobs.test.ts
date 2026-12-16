import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TABLET_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OTHER_ID,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    internalQuery: internalQueryGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Handler<Args, Result = void> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
  isInternal?: boolean;
  isPublic?: boolean;
};
type Target = { jobId: string };
type Fence = Target & { version: number };
type Worker = Fence & { workerId: string };
type Lease = Worker & { leaseExpiresAt: number };
type Prepared = Lease & { notification: unknown; pushTokenRef: string; idempotencyKey: string };
type Command = { callId: string; expectedVersion: number; requestId: string };
type Call = { callId: string; chapterId: string; expiresAt: number; version: number };
type Outcome = "accepted" | "unknown" | "retryable";
type Create = { familyId: string; profileId: string; recipientAdultId: string; requestId: string };
type Platform = "ios" | "android" | "web";
type Ticket = {
  environment: "development" | "test";
  jobId: string;
  dispatchKey: string;
  ticketId: string;
  pushTokenRef: string;
  expiresAt: number;
};
type ReceiptWorker = { environment: "test"; receiptId: string; version: number; workerId: string };

const queue = await vi.importActual<{
  listDue: Handler<Record<string, never>, Fence[]>;
  claim: Handler<Worker, Lease | null>;
  heartbeat: Handler<Worker, Lease | null>;
  prepare: Handler<Worker, Prepared | null>;
  authorizeDispatch: Handler<Worker, Lease | null>;
  receipt: Handler<Worker & { outcome: Outcome }>;
  maintain: Handler<Target>;
  purge: Handler<Target>;
}>("../../../convex/callNotificationJobs");
const calls = await vi.importActual<{
  create: Handler<Create, Call>;
  accept: Handler<Command>;
  cancel: Handler<Command>;
}>("../../../convex/calls");
const inbox = await vi.importActual<{
  acknowledge: Handler<Command, { version: number; status: string }>;
}>("../../../convex/callInbox");
const receipts = await vi.importActual<{
  persist: Handler<Ticket, null>;
  claim: Handler<ReceiptWorker, { version: number } | null>;
  finish: Handler<ReceiptWorker & { outcome: "unregistered" }, null>;
}>("../../../convex/callNotificationReceipts");
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: Platform }, { deviceId: string }>;
}>("../../../convex/devices");

const request = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ref = (digit: string) => `pushref_${digit.repeat(32)}`;
const createArgs = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  recipientAdultId: GUARDIAN_ID,
  requestId: request(1),
};
let db: ReturnType<typeof createCallFixture>;
let phoneId: string;

function run<Args, Result>(handler: Handler<Args, Result>, args: Args, ctx = db.asAdult(null)) {
  return db.runMutation(() => handler._handler(ctx, args));
}

function create() {
  return run(calls.create, createArgs, db.caller);
}

function register(ctx: ReturnType<typeof db.asAdult>, platform: Platform) {
  return run(devices.register, { environment: "test", platform }, ctx);
}

function worker(job = db.tables.jobs[0]): Worker {
  return { jobId: job._id, version: Number(job.version), workerId: "worker_a" };
}

function fence(value: Worker): Worker {
  const { jobId, version, workerId } = value;
  return { jobId, version, workerId };
}

async function claim() {
  const value = await run(queue.claim, worker());
  if (!value) throw new Error("Expected a claimed job");
  return fence(value);
}

async function prepare(lease: Worker) {
  const value = await run(queue.prepare, lease);
  if (!value) throw new Error("Expected a prepared prompt");
  return value;
}

async function authorize(prepared: Prepared) {
  const lease = await run(queue.authorizeDispatch, fence(prepared));
  if (!lease) throw new Error("Expected authorization to dispatch");
  return lease;
}

function acknowledge(call: Call) {
  return run(
    inbox.acknowledge,
    { callId: call.callId, expectedVersion: call.version, requestId: request(2) },
    db.recipient,
  );
}

function ticketFor(call: Call, prepared: Prepared): Ticket {
  return {
    environment: "test",
    jobId: prepared.jobId,
    dispatchKey: prepared.idempotencyKey,
    ticketId: request(3),
    pushTokenRef: prepared.pushTokenRef,
    expiresAt: call.expiresAt,
  };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  db = createCallFixture();
  const insert = db.db.insert;
  db.db.insert = (table, row) => {
    if (table === "jobs" && row.kind === "CALL_NOTIFICATION") {
      // The shared in-memory fixture resolves index fields by flat key.
      const { callId } = row.payload as { callId: string };
      return insert(table, { ...row, "payload.callId": callId });
    }
    return insert(table, row);
  };
  await register(db.caller, "web");
  phoneId = (await register(db.recipient, "ios")).deviceId;
  await db.db.patch(phoneId, { pushTokenRef: ref("1"), version: 2 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("synthetic call notification jobs", () => {
  it("atomically deduplicates eligible iOS and Android jobs across concurrent creates", async () => {
    const android = (await register(db.bind(GUARDIAN_ID, TABLET_SESSION), "android")).deviceId;
    const web = (await register(db.bind(GUARDIAN_ID, "sess_Web"), "web")).deviceId;
    const locked = (await register(db.bind(GUARDIAN_ID, "sess_Locked"), "ios")).deviceId;
    const foreign = (await register(db.bind(OTHER_ID, "sess_Foreign"), "android")).deviceId;
    const preview = (await register(db.bind(GUARDIAN_ID, "sess_Preview"), "android")).deviceId;
    const revoked = (await register(db.bind(GUARDIAN_ID, "sess_Revoked"), "android")).deviceId;
    await register(db.bind(GUARDIAN_ID, "sess_NoRef"), "ios");
    await db.db.patch(android, { pushTokenRef: ref("2") });
    await db.db.patch(web, { pushTokenRef: ref("3") });
    await db.db.patch(locked, { pushTokenRef: ref("4") });
    await db.db.patch(foreign, { pushTokenRef: ref("5") });
    await db.db.patch(preview, { environment: "preview", pushTokenRef: ref("6") });
    await db.db.patch(revoked, { status: "revoked", pushTokenRef: ref("7") });
    const device = await db.db.get(locked);
    await db.db.insert("childModeLocks", { sessionHash: device?.sessionBindingHash });
    const [call, duplicate] = await Promise.all([create(), create()]);
    expect(duplicate).toEqual(call);
    expect(db.tables.jobs).toHaveLength(2);
    expect(db.tables.jobs.map(({ payload }) => payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          callId: call.callId,
          deviceId: phoneId,
          pushTokenRef: ref("1"),
          expiresAt: call.expiresAt,
        }),
        expect.objectContaining({
          callId: call.callId,
          deviceId: android,
          pushTokenRef: ref("2"),
          expiresAt: call.expiresAt,
        }),
      ]),
    );
    expect(db.tables.callNotificationIntents).toHaveLength(1);
    expect(await run(queue.listDue, {})).toHaveLength(2);
    expect(
      db.tables.scheduledCallJobs.filter(
        (row) => row.functionName === "callNotificationJobs:maintain",
      ),
    ).toHaveLength(2);
  });

  it("keeps no-reference devices eligible for foreground acknowledgement", async () => {
    await db.db.patch(phoneId, { pushTokenRef: undefined });
    const call = await create();
    expect(await run(queue.listDue, {})).toEqual([]);
    expect(
      await run(
        inbox.acknowledge,
        { callId: call.callId, expectedVersion: 1, requestId: request(2) },
        db.recipient,
      ),
    ).toMatchObject({ status: "RINGING" });
  });

  it("bounds indexed fanout and discovery and keeps the API internal", async () => {
    for (let n = 0; n < 27; n++) {
      await db.db.insert("trustedDevices", {
        adultUserId: GUARDIAN_ID,
        platform: "android",
        status: "active",
        environment: "test",
        pushTokenRef: `pushref_${n.toString(16).padStart(32, "0")}`,
        version: 1,
        sessionBindingHash: `session-${n}`,
      });
    }
    await create();
    expect(db.tables.jobs).toHaveLength(25);
    expect(await run(queue.listDue, {})).toHaveLength(16);
    for (const endpoint of Object.values(queue)) {
      expect(endpoint.isInternal).toBe(true);
      expect(endpoint.isPublic).toBeFalsy();
    }
    vi.stubEnv("APP_ENV", "production");
    expect(await run(queue.listDue, {})).toEqual([]);
    expect(await run(queue.claim, worker())).toBeNull();
  });

  it("claims once, fences heartbeats and preparation, and keeps provider evidence separate from receipt", async () => {
    const call = await create();
    const originalCall = structuredClone(db.tables.callSessions[0]);
    const queued = worker();
    const [first, duplicate] = await Promise.all([
      run(queue.claim, queued),
      run(queue.claim, queued),
    ]);
    expect(first).toMatchObject({ version: 2, leaseExpiresAt: ISSUED_AT + 10_000 });
    expect(duplicate).toBeNull();
    const claimed = worker();
    expect(await run(queue.prepare, { ...claimed, workerId: "worker_b" })).toBeNull();
    vi.setSystemTime(ISSUED_AT + 5_000);
    expect(await run(queue.heartbeat, claimed)).toMatchObject({
      version: 3,
      leaseExpiresAt: ISSUED_AT + 15_000,
    });
    expect(await run(queue.prepare, claimed)).toBeNull();
    const prepared = await prepare(worker());
    expect(prepared.pushTokenRef).toBe(ref("1"));
    expect(prepared.notification).toEqual({
      title: "StoryTime",
      body: "You have an incoming call.",
      data: {
        kind: "incoming_call",
        version: 1,
        environment: "test",
        callId: call.callId,
        expiresAt: call.expiresAt,
      },
    });
    expect(await run(queue.prepare, fence(prepared))).toBeNull();
    expect(db.tables.jobs[0]).toMatchObject({ status: "CLAIMED", dispatch: "prepared" });
    expect(db.tables.callSessions[0]).toEqual(originalCall);
    await run(queue.receipt, { ...fence(prepared), outcome: "accepted" });
    expect(db.tables.jobs[0]).toMatchObject({ status: "CLAIMED", dispatch: "prepared" });
    const authorized = await authorize(prepared);
    expect(await run(queue.authorizeDispatch, fence(authorized))).toBeNull();
    await run(queue.receipt, { ...fence(authorized), outcome: "accepted" });
    const accepted = structuredClone(db.tables.jobs[0]);
    expect(accepted).toMatchObject({ status: "COMPLETE", dispatch: "accepted" });
    expect(accepted.acknowledgedAt).toBeUndefined();
    expect(accepted.payload).not.toHaveProperty("pushTokenRef");
    await run(queue.receipt, { ...fence(authorized), outcome: "unknown" });
    expect(db.tables.jobs[0]).toEqual(accepted);
    expect(db.tables.callSessions[0]).toEqual(originalCall);
    expect(db.tables.callNotificationIntents[0]).toMatchObject({
      status: "PENDING",
      deliveredDeviceIds: [],
    });
    await run(
      inbox.acknowledge,
      { callId: call.callId, expectedVersion: 1, requestId: request(2) },
      db.recipient,
    );

    expect(db.tables.jobs[0]).toMatchObject({
      status: "COMPLETE",
      dispatch: "accepted",
      acknowledgedAt: ISSUED_AT + 5_000,
    });
  });

  it("attributes the first provider ticket when foreground acknowledgement wins the race", async () => {
    const call = await create();
    const prepared = await prepare(await claim());
    const authorized = await authorize(prepared);
    await acknowledge(call);
    const acknowledged = structuredClone(db.tables.callSessions[0]);
    expect(db.tables.jobs[0]).toMatchObject({
      status: "COMPLETE",
      dispatch: "unknown",
      acknowledgedAt: ISSUED_AT,
      acknowledgedDispatch: {
        digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        expiresAt: authorized.leaseExpiresAt,
      },
    });
    expect(JSON.stringify(db.tables.jobs[0]).includes(prepared.pushTokenRef)).toBe(false);
    expect(db.tables.jobs[0].lease).toBeUndefined();

    vi.setSystemTime(authorized.leaseExpiresAt - 1);
    const ticket = ticketFor(call, prepared);
    for (const mismatch of [
      { environment: "development" },
      { jobId: "unrelated-job" },
      { dispatchKey: "unrelated:key" },
      { pushTokenRef: ref("2") },
      { expiresAt: call.expiresAt + 1 },
    ] as const) {
      await expect(run(receipts.persist, { ...ticket, ...mismatch })).rejects.toHaveProperty(
        "data.code",
        "call_notification_receipt_denied",
      );
    }
    expect(
      await Promise.all([run(receipts.persist, ticket), run(receipts.persist, ticket)]),
    ).toEqual([null, null]);
    await expect(run(receipts.persist, { ...ticket, ticketId: request(4) })).rejects.toHaveProperty(
      "data.code",
      "call_notification_receipt_denied",
    );
    expect(db.tables.jobs[0].acknowledgedDispatch).toBeUndefined();

    expect(db.tables.callNotificationReceipts).toHaveLength(1);
    await run(queue.receipt, { ...fence(authorized), outcome: "retryable" });
    expect(await run(queue.listDue, {})).toEqual([]);
    expect(db.tables.callSessions[0]).toEqual(acknowledged);
  });

  it("keeps the exact provider ticket when persistence wins the race", async () => {
    const call = await create();
    const prepared = await prepare(await claim());
    const authorized = await authorize(prepared);
    const ticket = ticketFor(call, prepared);
    const originalCall = structuredClone(db.tables.callSessions[0]);
    await run(receipts.persist, ticket);
    expect(db.tables.callSessions[0]).toEqual(originalCall);
    await acknowledge(call);
    await run(queue.receipt, { ...fence(authorized), outcome: "accepted" });
    expect(await run(receipts.persist, ticket)).toBeNull();
    expect(db.tables.callNotificationReceipts).toHaveLength(1);
    expect(db.tables.jobs[0]).toMatchObject({ status: "COMPLETE", dispatch: "unknown" });
    expect(await run(queue.listDue, {})).toEqual([]);
    expect(db.tables.callSessions[0]).toMatchObject({ status: "RINGING" });
  });

  it("attributes a ticket to the original dispatch after rotation and keeps the replacement", async () => {
    const call = await create();
    const prepared = await prepare(await claim());
    await authorize(prepared);
    await db.db.patch(phoneId, { pushTokenRef: ref("2"), version: 3 });
    await acknowledge(call);
    const ticket = ticketFor(call, prepared);
    await expect(
      run(receipts.persist, { ...ticket, pushTokenRef: ref("2") }),
    ).rejects.toHaveProperty("data.code", "call_notification_receipt_denied");
    await run(receipts.persist, ticket);
    const [receipt] = db.tables.callNotificationReceipts;
    vi.setSystemTime(Number(receipt.notBefore));
    const worker = {
      environment: "test" as const,
      receiptId: receipt._id,
      version: Number(receipt.version),
      workerId: "receipt_worker",
    };
    const lease = await run(receipts.claim, worker);
    if (!lease) throw new Error("Expected a receipt lease");
    await run(receipts.finish, { ...worker, version: lease.version, outcome: "unregistered" });
    expect(await db.db.get(phoneId)).toMatchObject({ pushTokenRef: ref("2"), version: 3 });
    expect(db.tables.callNotificationReceipts[0].state).toEqual({
      kind: "terminal",
      outcome: "unregistered",
    });
  });

  it.each(["queued", "prepared", "expired authorization", "previously terminal"] as const)(
    "does not preserve receipt authority on acknowledgement of a %s job",
    async (state) => {
      const call = await create();
      const jobId = db.tables.jobs[0]._id;
      if (state !== "queued") {
        const prepared = await prepare(await claim());
        if (state === "expired authorization") {
          const lease = await authorize(prepared);
          vi.setSystemTime(lease.leaseExpiresAt);
        } else if (state === "previously terminal") {
          const lease = await authorize(prepared);
          await run(queue.receipt, { ...fence(lease), outcome: "unknown" });
        }
      }
      await acknowledge(call);
      expect(db.tables.jobs[0].acknowledgedDispatch).toBeUndefined();
      await expect(
        run(receipts.persist, {
          environment: "test",
          jobId,
          dispatchKey: `call_notification:${call.callId}:${phoneId}`,
          ticketId: request(3),
          pushTokenRef: ref("1"),
          expiresAt: call.expiresAt,
        }),
      ).rejects.toHaveProperty("data.code", "call_notification_receipt_denied");
    },
  );

  it.each([
    "lease deadline",
    "answer",
    "cancel",
    "deletion",
    "purge",
    "authority revision",
  ] as const)(
    "denies first persistence after foreground acknowledgement followed by %s",
    async (event) => {
      const call = await create();
      const prepared = await prepare(await claim());
      const authorized = await authorize(prepared);
      const ringing = await acknowledge(call);
      switch (event) {
        case "lease deadline":
          vi.setSystemTime(authorized.leaseExpiresAt);
          break;
        case "answer":
        case "cancel":
          await run(
            event === "answer" ? calls.accept : calls.cancel,
            { callId: call.callId, expectedVersion: ringing.version, requestId: request(4) },
            event === "answer" ? db.recipient : db.caller,
          );
          break;
        case "deletion":
          await db.db.insert("chapterDeletionRequests", { chapterId: call.chapterId });
          break;
        case "purge":
          vi.setSystemTime(call.expiresAt + 60_000);
          await run(queue.purge, { jobId: prepared.jobId });
          break;
        case "authority revision":
          await db.db.patch(call.callId, { authorityRevision: 2 });
          break;
      }
      await expect(run(receipts.persist, ticketFor(call, prepared))).rejects.toHaveProperty(
        "data.code",
        "call_notification_receipt_denied",
      );
      expect(db.tables.callNotificationReceipts).toBeUndefined();
      expect(await run(queue.listDue, {})).toEqual([]);
    },
  );

  it("rechecks the reference after preparation, immediately before dispatch authorization", async () => {
    const call = await create();
    const prepared = await prepare(await claim());
    await db.db.patch(phoneId, { pushTokenRef: undefined, version: 3 });
    await db.db.patch(phoneId, { pushTokenRef: ref("1"), version: 4 });
    expect(await run(queue.authorizeDispatch, fence(prepared))).toBeNull();
    expect(db.tables.jobs[0]).toMatchObject({ status: "CANCELLED" });
    expect(db.tables.jobs[0].dispatch).toBeUndefined();
    expect(await db.db.get(call.callId)).toMatchObject({ status: "CREATED", version: 1 });
  });

  it.each([
    "rotation",
    "opt-out",
    "revocation",
    "child lock",
    "membership",
    "chapter deletion",
    "authority revision",
    "account deletion",
  ] as const)("cancels at final preparation after %s", async (change) => {
    const call = await create();
    const lease = await claim();
    switch (change) {
      case "rotation":
        await db.db.patch(phoneId, { pushTokenRef: ref("2"), version: 3 });
        break;
      case "opt-out":
        await db.db.patch(phoneId, { pushTokenRef: undefined, version: 3 });
        break;
      case "revocation":
        await db.db.patch(phoneId, { status: "revoked", version: 3 });
        break;
      case "child lock":
        await db.db.insert("childModeLocks", {
          sessionHash: (await db.db.get(phoneId))?.sessionBindingHash,
        });
        break;
      case "membership":
        await db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
        break;
      case "chapter deletion":
        await db.db.insert("chapterDeletionRequests", { chapterId: call.chapterId });
        break;
      case "authority revision":
        await db.db.patch(call.callId, { authorityRevision: 2 });
        break;
      case "account deletion":
        await db.db.patch(GUARDIAN_ID, { status: "deleting" });
        break;
    }
    expect(await run(queue.prepare, lease)).toBeNull();
    expect(db.tables.jobs[0]).toMatchObject({ status: "CANCELLED" });
    expect(db.tables.jobs[0].payload).not.toHaveProperty("pushTokenRef");
    expect(db.tables.callSessions[0]).toMatchObject({ status: "CREATED", version: 1 });
  });

  it("cancels the other device's prepared job when the call is answered", async () => {
    const android = (await register(db.bind(GUARDIAN_ID, TABLET_SESSION), "android")).deviceId;
    await db.db.patch(android, { pushTokenRef: ref("2") });
    const call = await create();
    const androidJob = db.tables.jobs.find(
      (row) => (row.payload as { deviceId: string }).deviceId === android,
    );
    if (!androidJob) throw new Error("Expected Android job");
    const lease = await run(queue.claim, worker(androidJob));
    if (!lease) throw new Error("Expected Android lease");
    const authorized = await authorize(await prepare(fence(lease)));
    const ringing = await run(
      inbox.acknowledge,
      { callId: call.callId, expectedVersion: 1, requestId: request(2) },
      db.recipient,
    );
    await run(
      calls.accept,
      { callId: call.callId, expectedVersion: ringing.version, requestId: request(3) },
      db.recipient,
    );
    await run(queue.receipt, { ...fence(authorized), outcome: "accepted" });
    expect(await db.db.get(androidJob._id)).toMatchObject({
      status: "CANCELLED",
      dispatch: "unknown",
    });
    expect(db.tables.callSessions[0]).toMatchObject({ status: "ACCEPTED" });
  });

  it("cancels immediately on caller cancellation", async () => {
    const call = await create();
    const lease = await claim();
    await run(
      calls.cancel,
      { callId: call.callId, expectedVersion: 1, requestId: request(2) },
      db.caller,
    );
    expect(await run(queue.prepare, lease)).toBeNull();
    expect(db.tables.jobs[0]).toMatchObject({ status: "CANCELLED" });
  });

  it("backs off definite non-submission, caps attempts and rejects an old receipt", async () => {
    await create();
    for (const delay of [2_000, 4_000]) {
      const proof = await authorize(await prepare(await claim()));
      await run(queue.receipt, { ...fence(proof), outcome: "retryable" });
      const row = db.tables.jobs[0];
      expect(row).toMatchObject({ status: "RETRY_WAIT", notBefore: Date.now() + delay });
      expect(row.dispatch).toBeUndefined();
      expect(await run(queue.claim, worker())).toBeNull();
      vi.setSystemTime(Date.now() + delay);
      await run(queue.receipt, { ...fence(proof), outcome: "accepted" });
    }
    const proof = await authorize(await prepare(await claim()));
    await run(queue.receipt, { ...fence(proof), outcome: "retryable" });
    expect(db.tables.jobs[0]).toMatchObject({ status: "DEAD_LETTER", attempt: 3 });
    expect(db.tables.jobs[0].dispatch).toBeUndefined();
  });

  it("recovers a crash after prepare and terminalizes an authorized dispatch with no receipt", async () => {
    await create();
    const prepared = await prepare(await claim());
    vi.setSystemTime(ISSUED_AT + 10_000);
    await run(queue.maintain, { jobId: prepared.jobId });
    expect(db.tables.jobs[0]).toMatchObject({ status: "RETRY_WAIT" });
    expect(await run(queue.authorizeDispatch, fence(prepared))).toBeNull();
    vi.setSystemTime(ISSUED_AT + 12_000);
    const authorized = await authorize(await prepare(await claim()));
    vi.setSystemTime(authorized.leaseExpiresAt);
    await run(queue.maintain, { jobId: authorized.jobId });
    expect(db.tables.jobs[0]).toMatchObject({ status: "DEAD_LETTER", dispatch: "unknown" });
    expect(await run(queue.listDue, {})).toEqual([]);
  });

  it("records an explicit ambiguous response as terminal", async () => {
    await create();
    const proof = await authorize(await prepare(await claim()));
    await run(queue.receipt, { ...fence(proof), outcome: "unknown" });
    expect(db.tables.jobs[0]).toMatchObject({ status: "DEAD_LETTER", dispatch: "unknown" });
    expect(db.tables.callSessions[0]).toMatchObject({ status: "CREATED", version: 1 });
  });

  it("refuses delivery at the exact deadline and reclaims retained metadata later", async () => {
    const call = await create();
    const oldFence = worker();
    vi.setSystemTime(call.expiresAt);
    expect(await run(queue.listDue, {})).toEqual([]);
    await run(queue.maintain, { jobId: oldFence.jobId });
    expect(await run(queue.claim, oldFence)).toBeNull();
    expect(db.tables.jobs[0]).toMatchObject({ status: "CANCELLED", completedAt: call.expiresAt });
    await run(queue.purge, { jobId: oldFence.jobId });
    expect(db.tables.jobs).toHaveLength(1);
    vi.setSystemTime(call.expiresAt + 60_000);
    await run(queue.purge, { jobId: oldFence.jobId });
    expect(db.tables.jobs).toHaveLength(0);
    expect(db.tables.callSessions[0]).toMatchObject({ status: "CREATED", version: 1 });
  });
});
