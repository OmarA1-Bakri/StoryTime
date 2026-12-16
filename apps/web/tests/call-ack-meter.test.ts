import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallFixture, TABLET_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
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

const environment = "test" as const;
const request = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const emptyUsage = {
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

type Handler<Args, Result> = { _handler(ctx: TestContext, args: Args): Promise<Result> };
type Command = { callId: string; expectedVersion: number; requestId: string };
type Call = {
  callId: string;
  chapterId: string;
  version: number;
  authorityRevision: number;
  expiresAt: number;
};
type View = { version: number; canAccept: boolean };
type Create = { familyId: string; profileId: string; recipientAdultId: string; requestId: string };
type Ticket = {
  environment: typeof environment;
  jobId: string;
  dispatchKey: string;
  ticketId: string;
  pushTokenRef: string;
  expiresAt: number;
};

const { acknowledge } = await vi.importActual<{ acknowledge: Handler<Command, View> }>(
  "../../../convex/callInbox",
);
const calls = await vi.importActual<{
  create: Handler<Create, Call>;
  beginNotification: Handler<Command, Call>;
  recordDelivery: Handler<Command & { intentId: string; deviceIds: string[] }, Call>;
}>("../../../convex/calls");
const { register } = await vi.importActual<{
  register: Handler<
    { environment: typeof environment; platform: "web" | "ios" },
    { deviceId: string }
  >;
}>("../../../convex/devices");
const receipts = await vi.importActual<{
  persist: Handler<Ticket, null>;
  expire: Handler<{ environment: typeof environment; receiptId: string }, null>;
}>("../../../convex/callNotificationReceipts");
const { expireAtDeadline } = await vi.importActual<{
  expireAtDeadline: Handler<{ callId: string }, void>;
}>("../../../convex/callExpiry");

async function setup() {
  const fixture = createCallFixture();
  const { caller, recipient } = fixture;
  const second = fixture.bind(GUARDIAN_ID, TABLET_SESSION);
  const system = fixture.asAdult(null);
  function run<Args, Result>(handler: Handler<Args, Result>, ctx: TestContext, args: Args) {
    return fixture.runMutation(() => handler._handler(ctx, args));
  }
  await run(register, caller, { environment, platform: "web" });
  const { deviceId: firstId } = await run(register, recipient, { environment, platform: "ios" });
  const { deviceId: secondId } = await run(register, second, { environment, platform: "web" });
  const call = await run(calls.create, caller, {
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    recipientAdultId: GUARDIAN_ID,
    requestId: request(1),
  });
  const command = (expectedVersion: number, id: number): Command => ({
    callId: call.callId,
    expectedVersion,
    requestId: request(id),
  });
  const ack = (ctx: TestContext, version: number, id: number) =>
    run(acknowledge, ctx, command(version, id));
  const usage = () => fixture.tables.chapters[0].deliveryUsage;
  return { ...fixture, call, firstId, secondId, second, system, run, command, ack, usage };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", environment);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("chapter foreground acknowledgement usage", () => {
  it("counts distinct devices once and preserves same-ID replay and fresh-ID receipts", async () => {
    const f = await setup();
    const chapter = structuredClone(f.tables.chapters[0]);
    const [view, replay] = await Promise.all([
      f.ack(f.recipient, f.call.version, 2),
      f.ack(f.recipient, f.call.version, 2),
    ]);
    expect(replay).toEqual(view);
    expect(f.usage()).toEqual({ ...emptyUsage, foregroundAcks: 1 });

    await expect(f.ack(f.recipient, view.version, 2)).rejects.toHaveProperty(
      "data.code",
      "call_request_conflict",
    );
    expect(await f.ack(f.recipient, view.version, 3)).toEqual(view);
    expect(f.usage()).toEqual({ ...emptyUsage, foregroundAcks: 1 });
    const second = await f.ack(f.second, view.version, 3);
    expect(second.canAccept).toBe(true);
    expect(f.tables.callNotificationIntents[0].deliveredDeviceIds).toEqual([f.firstId, f.secondId]);
    expect(
      f.tables.callCommandReceipts.map(({ deviceId, requestId }) => ({ deviceId, requestId })),
    ).toEqual([
      { deviceId: f.firstId, requestId: request(2) },
      { deviceId: f.firstId, requestId: request(3) },
      { deviceId: f.secondId, requestId: request(3) },
    ]);
    expect(f.tables.chapters[0]).toEqual({
      ...chapter,
      deliveryUsage: { ...emptyUsage, foregroundAcks: 2 },
    });
  });

  it("distinguishes internal delivery for a device from its own acknowledgement", async () => {
    const f = await setup();
    const notifying = await f.run(calls.beginNotification, f.system, f.command(f.call.version, 2));
    const ringing = await f.run(calls.recordDelivery, f.system, {
      ...f.command(notifying.version, 3),
      intentId: f.tables.callNotificationIntents[0]._id,
      deviceIds: [f.firstId],
    });
    expect(f.usage()).toBeUndefined();
    expect(await f.ack(f.recipient, ringing.version, 3)).toMatchObject({ canAccept: true });
    expect(f.usage()).toEqual({ ...emptyUsage, foregroundAcks: 1 });
  });

  it.each(["acknowledgement", "ticket"] as const)(
    "keeps the meters independent with %s first",
    async (first) => {
      const f = await setup();
      const pushTokenRef = `pushref_${"1".repeat(32)}`;
      const dispatchKey = `call_notification:${f.call.callId}:${f.firstId}`;
      const jobId = await f.db.insert("jobs", {
        environment,
        kind: "CALL_NOTIFICATION",
        idempotencyKey: dispatchKey,
        version: 1,
        createdAt: ISSUED_AT,
        status: "CLAIMED",
        dispatch: "authorized",
        lease: { workerId: "send-worker", phase: "publishing", expiresAt: f.call.expiresAt },
        payload: {
          callId: f.call.callId,
          deviceId: f.firstId,
          authorityRevision: f.call.authorityRevision,
          expiresAt: f.call.expiresAt,
          pushTokenRef,
        },
      });
      const ticket = {
        environment,
        jobId,
        dispatchKey,
        pushTokenRef,
        expiresAt: f.call.expiresAt,
        ticketId: request(20),
      };
      const persist = () => f.run(receipts.persist, f.system, ticket);
      const ack = () => f.ack(f.recipient, f.call.version, 2);

      if (first === "acknowledgement") {
        await ack();
        expect(f.usage()).toEqual({ ...emptyUsage, foregroundAcks: 1 });
        await persist();
      } else {
        await persist();
        expect(f.usage()).toEqual({ ...emptyUsage, tickets: 1 });
        await ack();
      }
      await persist();
      expect(await f.db.get(jobId)).toMatchObject({
        receiptPersisted: true,
        acknowledgedAt: ISSUED_AT,
      });
      const receipt = f.tables.callNotificationReceipts[0];
      vi.setSystemTime(f.call.expiresAt);
      await f.run(expireAtDeadline, f.system, { callId: f.call.callId });
      vi.setSystemTime(Number(receipt.expiresAt));
      await f.run(receipts.expire, f.system, { environment, receiptId: receipt._id });
      await expect(persist()).rejects.toHaveProperty(
        "data.code",
        "call_notification_receipt_denied",
      );
      expect(await ack()).toMatchObject({ canAccept: false });
      expect(f.usage()).toEqual({ ...emptyUsage, tickets: 1, foregroundAcks: 1 });
    },
  );

  it("does not backfill when bounded evidence cannot rule out a prior receipt", async () => {
    const f = await setup();
    const scoped = {
      callId: f.call.callId,
      deviceId: f.firstId,
      status: "RINGING",
      version: 3,
      expectedVersion: 1,
      authorityRevision: 1,
    };
    for (const id of [10, 11, 12, 13]) {
      await f.db.insert("callCommandReceipts", {
        ...scoped,
        requestId: request(id),
        command: "decline",
      });
    }
    await f.db.insert("callCommandReceipts", {
      ...scoped,
      requestId: request(14),
      command: "deliver",
      deliveredDeviceIds: [f.firstId],
    });
    const view = await f.ack(f.recipient, f.call.version, 15);
    expect(view.canAccept).toBe(true);
    expect(f.tables.callCommandReceipts).toHaveLength(6);
    expect(f.usage()).toBeUndefined();
    await f.ack(f.second, view.version, 16);
    expect(f.usage()).toEqual({ ...emptyUsage, foregroundAcks: 1 });
  });

  it("leaves usage and receipts untouched when authorization or the version check fails", async () => {
    const f = await setup();
    const before = f.snapshot();
    await expect(f.ack(f.caller, f.call.version, 2)).rejects.toHaveProperty(
      "data.code",
      "call_access_denied",
    );
    await expect(f.ack(f.recipient, f.call.version + 1, 3)).rejects.toHaveProperty(
      "data.code",
      "call_version_conflict",
    );
    expect(f.snapshot()).toEqual(before);
  });

  it("rolls back a failed acknowledgement audit and counts the successful retry once", async () => {
    const f = await setup();
    const view = await f.ack(f.recipient, f.call.version, 2);
    const before = f.snapshot();
    f.failNextAudit();
    await expect(f.ack(f.second, view.version, 3)).rejects.toThrow("synthetic audit write failure");
    expect(f.snapshot()).toEqual(before);
    const retry = await f.ack(f.second, view.version, 3);
    expect(await f.ack(f.second, view.version, 3)).toEqual(retry);
    expect(f.usage()).toEqual({ ...emptyUsage, foregroundAcks: 2 });
  });

  it("rolls back a first acknowledgement when the chapter counter would overflow", async () => {
    const f = await setup();
    const saturatedUsage = { ...emptyUsage, foregroundAcks: Number.MAX_SAFE_INTEGER };
    await f.db.patch(f.call.chapterId, { deliveryUsage: saturatedUsage });
    const before = f.snapshot();
    await expect(f.ack(f.recipient, f.call.version, 2)).rejects.toHaveProperty(
      "data.code",
      "delivery_usage_overflow",
    );
    expect(f.snapshot()).toEqual(before);
  });
});
