import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  PROFILE_ID,
  type TestContext,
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

type CallId = { callId: string };
type Command = CallId & { expectedVersion: number; requestId: string };
type Result = CallId & { chapterId: string; expiresAt: number; version: number };
type Handler<Args, Output = void> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Output>;
  isInternal?: boolean;
};

const calls = await vi.importActual<{
  create: Handler<
    { familyId: string; profileId: string; recipientAdultId: string; requestId: string },
    Result
  >;
  beginNotification: Handler<Command, Result>;
  recordDelivery: Handler<Command & { intentId: string; deviceIds: string[] }, Result>;
  accept: Handler<Command, Result>;
  cancel: Handler<Command, Result>;
}>("../../../convex/calls");
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "ios" }, { deviceId: string }>;
}>("../../../convex/devices");
const expiry = await vi.importActual<{
  expireAtDeadline: Handler<CallId>;
  reconcileExpired: Handler<Record<string, never>>;
}>("../../../convex/callExpiry");
const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, { name: string }> };
}>("../../../convex/crons");

let db: ReturnType<typeof createCallFixture>;
let recipientDeviceId: string;

function request(id: number) {
  return `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
}

function command(call: Result, id: number) {
  return { callId: call.callId, expectedVersion: call.version, requestId: request(id) };
}

function run<Args, Output>(handler: Handler<Args, Output>, args: Args, ctx = db.asAdult(null)) {
  return db.runMutation(() => handler._handler(ctx, args));
}

function create() {
  return run(
    calls.create,
    {
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      recipientAdultId: GUARDIAN_ID,
      requestId: request(1),
    },
    db.caller,
  );
}

async function advanceTo(status: "CREATED" | "NOTIFYING" | "RINGING") {
  const call = await create();
  if (status === "CREATED") return call;
  const notifying = await run(calls.beginNotification, command(call, 2));
  if (status === "NOTIFYING") return notifying;
  return run(calls.recordDelivery, {
    ...command(notifying, 3),
    intentId: db.tables.callNotificationIntents[0]._id,
    deviceIds: [recipientDeviceId],
  });
}

function scheduledJob(callId: string, timestamp: number) {
  return expect.objectContaining({
    timestamp,
    functionName: "callExpiry:expireAtDeadline",
    args: { callId },
  });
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
  const args = { environment: "test", platform: "ios" } as const;
  await run(devices.register, args, db.caller);
  recipientDeviceId = (await run(devices.register, args, db.recipient)).deviceId;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("unanswered call deadline", () => {
  it("registers internal recovery alongside existing cron jobs", () => {
    expect(expiry.expireAtDeadline.isInternal).toBe(true);
    expect(expiry.reconcileExpired.isInternal).toBe(true);
    expect(crons.crons).toMatchObject({
      "purge expired provisional child slots": { name: "childSlots:purgeExpired" },
      "reconcile expired invitations": { name: "invitations:reconcileExpired" },
      "reconcile unanswered calls": { name: "callExpiry:reconcileExpired" },
    });
  });

  it("schedules once at creation and rolls back scheduling with the linked writes", async () => {
    const before = db.snapshot();
    db.failNextAudit();
    await expect(create()).rejects.toThrow("synthetic audit write failure");
    expect(db.snapshot()).toEqual(before);

    const call = await create();
    expect(await create()).toEqual(call);
    expect(db.tables.scheduledCallJobs).toEqual([scheduledJob(call.callId, ISSUED_AT + 60_000)]);
  });

  it.each([
    ["CREATED", "FAILED", 0],
    ["NOTIFYING", "EXPIRED", 30_000],
    ["RINGING", "MISSED", 0],
  ] as const)(
    "expires %s as %s using the current persisted version",
    async (state, terminal, delay) => {
      const call = await advanceTo(state);
      expect(db.tables.scheduledCallJobs).toEqual([scheduledJob(call.callId, call.expiresAt)]);
      const args = { callId: call.callId };
      const before = db.snapshot();
      vi.setSystemTime(call.expiresAt - 1);
      await run(expiry.expireAtDeadline, args);
      expect(db.snapshot()).toEqual(before);

      vi.setSystemTime(call.expiresAt + delay);
      await run(expiry.expireAtDeadline, args);
      const expired = db.snapshot();
      await run(expiry.expireAtDeadline, args);
      expect(db.snapshot()).toEqual(expired);
      expect(db.tables.callSessions[0]).toMatchObject({
        status: terminal,
        version: call.version + 1,
        authorityRevision: 2,
        open: false,
      });
      expect(db.tables.chapters[0]).toMatchObject({ status: "CANCELLED", version: 2 });
      expect(db.tables.callNotificationIntents[0]).toMatchObject({
        status: "CLOSED",
        deliveredDeviceIds: [],
      });
      expect(db.tables.auditLogs.filter((row) => row.action === "call.expire")).toEqual([
        expect.objectContaining({ targetId: call.callId, createdAt: call.expiresAt + delay }),
      ]);
    },
  );

  it("preserves a claim made before the deadline and a subsequent terminal transition", async () => {
    const ring = await advanceTo("RINGING");
    vi.setSystemTime(ring.expiresAt - 1);
    const accepted = await run(calls.accept, command(ring, 4), db.recipient);
    vi.setSystemTime(ring.expiresAt);
    const before = db.snapshot();
    await run(expiry.expireAtDeadline, { callId: ring.callId });
    expect(db.snapshot()).toEqual(before);

    await run(calls.cancel, command(accepted, 5), db.caller);
    const cancelled = db.snapshot();
    await run(expiry.expireAtDeadline, { callId: ring.callId });
    expect(db.snapshot()).toEqual(cancelled);
  });

  it.each([true, false])(
    "rejects a claim at the deadline with expiry queued first=%s",
    async (expiryFirst) => {
      const ring = await advanceTo("RINGING");
      vi.setSystemTime(ring.expiresAt);
      const expire = () => run(expiry.expireAtDeadline, { callId: ring.callId });
      const accept = () => run(calls.accept, command(ring, 4), db.recipient);
      const results = await Promise.allSettled(
        expiryFirst ? [expire(), accept()] : [accept(), expire()],
      );
      expect(results[expiryFirst ? 0 : 1].status).toBe("fulfilled");
      expect(results[expiryFirst ? 1 : 0]).toMatchObject({
        status: "rejected",
        reason: { data: { code: expiryFirst ? "call_transition_invalid" : "call_expired" } },
      });
      expect(db.tables.callSessions[0]).toMatchObject({ status: "MISSED", version: 4 });
    },
  );

  it("requeues a due call with no scheduled job and retries a rolled back expiry", async () => {
    const ring = await advanceTo("RINGING");
    await db.db.delete(db.tables.scheduledCallJobs[0]._id);
    vi.setSystemTime(ring.expiresAt);
    await run(expiry.reconcileExpired, {});
    expect(db.tables.scheduledCallJobs).toEqual([scheduledJob(ring.callId, ring.expiresAt)]);
    const before = db.snapshot();
    db.failNextAudit();
    await expect(run(expiry.expireAtDeadline, { callId: ring.callId })).rejects.toThrow(
      "synthetic audit write failure",
    );
    expect(db.snapshot()).toEqual(before);

    vi.setSystemTime(ring.expiresAt + 60_000);
    await run(expiry.reconcileExpired, {});
    expect(db.tables.scheduledCallJobs).toHaveLength(2);
    await run(expiry.expireAtDeadline, { callId: ring.callId });
    await run(expiry.reconcileExpired, {});
    expect(db.tables.scheduledCallJobs).toHaveLength(2);
    expect(db.tables.callSessions[0]).toMatchObject({ status: "MISSED", version: 4 });
    expect(db.tables.auditLogs.filter((row) => row.action === "call.expire")).toHaveLength(1);
  });

  it("bounds indexed recovery per unanswered state and skips future, accepted and terminal rows", async () => {
    const jobs = [];
    for (const status of ["CREATED", "NOTIFYING", "RINGING"]) {
      for (let offset = 0; offset < 26; offset += 1) {
        const callId = await db.db.insert("callSessions", {
          status,
          open: true,
          expiresAt: ISSUED_AT - 26 + offset,
        });
        if (offset < 25) jobs.push(scheduledJob(callId, ISSUED_AT));
      }
    }
    for (const [status, open, expiresAt] of [
      ["RINGING", true, ISSUED_AT + 1],
      ["ACCEPTED", true, ISSUED_AT],
      ["CANCELLED", false, ISSUED_AT],
    ]) {
      await db.db.insert("callSessions", { status, open, expiresAt });
    }
    await run(expiry.reconcileExpired, {});
    expect(db.tables.scheduledCallJobs).toEqual(jobs);
  });
});
