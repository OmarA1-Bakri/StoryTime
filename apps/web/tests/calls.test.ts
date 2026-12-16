import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betaContext, loadBetaHandlers } from "./fixtures/betaGrants";
import {
  CALLER_SESSION,
  GRANT_ID,
  LEGACY_SESSION_ID,
  PHONE_SESSION,
  TABLET_SESSION,
  createCallFixture,
} from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Row,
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

type Command = { callId: string; expectedVersion: number; requestId: string };
type Create = { familyId: string; profileId: string; recipientAdultId: string; requestId: string };
type Delivery = Command & { intentId: string; deviceIds: string[] };
type Result = {
  callId: string;
  chapterId: string;
  status: string;
  version: number;
  authorityRevision: number;
  expiresAt: number;
};
type Handler<Args, Output = Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Output>;
  exportArgs: () => string;
  isInternal?: boolean;
  isPublic?: boolean;
};

const calls = await vi.importActual<{
  create: Handler<Create>;
  beginNotification: Handler<Command>;
  recordDelivery: Handler<Delivery>;
  accept: Handler<Command>;
  decline: Handler<Command>;
  cancel: Handler<Command>;
  expire: Handler<Command>;
  fail: Handler<Command>;
}>("../../../convex/calls");

const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "ios" }, { deviceId: string }>;
}>("../../../convex/devices");
const beta = await loadBetaHandlers();
const credits = await vi.importActual<{
  reserveChapterCredit: (
    ctx: { db: TestContext["db"] },
    call: Row,
    now: number,
  ) => Promise<boolean>;
}>("../../../convex/lib/chapterCredits");

const request = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const baseCreate = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  recipientAdultId: GUARDIAN_ID,
  requestId: request(1),
};
const error = (code: string) => ({ data: { code } });

let db: ReturnType<typeof createCallFixture>;
let phoneId: string;
let tabletId: string;
let tablet: TestContext;

function invoke<Args, Output>(handler: Handler<Args, Output>, ctx: TestContext, args: Args) {
  return db.runMutation(() => handler._handler(ctx, args));
}

function create(args: Create = baseCreate, ctx = db.caller) {
  return invoke(calls.create, ctx, args);
}

function internal<Args>(handler: Handler<Args>, args: Args) {
  return invoke(handler, db.asAdult(null), args);
}

function command(call: Result, id: number): Command {
  return { callId: call.callId, expectedVersion: call.version, requestId: request(id) };
}

async function notifying() {
  const initial = await create();
  return internal(calls.beginNotification, command(initial, 2));
}

function deliveryArgs(call: Result, deviceIds = [phoneId, tabletId]): Delivery {
  return { ...command(call, 3), intentId: db.tables.callNotificationIntents[0]._id, deviceIds };
}

async function ringing(deviceIds?: string[]) {
  const call = await notifying();
  return internal(calls.recordDelivery, deliveryArgs(call, deviceIds));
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
  tablet = db.bind(GUARDIAN_ID, TABLET_SESSION);
  const register = (ctx: TestContext) =>
    invoke(devices.register, ctx, { environment: "test", platform: "ios" });
  await register(db.caller);
  phoneId = (await register(db.recipient)).deviceId;
  tabletId = (await register(tablet)).deviceId;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("persisted call handlers", () => {
  it.each(["expired", "revoked"] as const)(
    "replays only the exact create receipt with an open hold after the beta grant is %s",
    async (status) => {
      await db.db.delete("entitlement-owner");
      const scope = { familyId: FAMILY_ID, ownerUserId: OWNER_ID, environment: "test" };
      const expiresAt = ISSUED_AT + 30_000;
      const grant = await db.runMutation(() =>
        beta.issue._handler(betaContext(db.db), {
          ...scope,
          operationId: "call-grant-issue",
          expiresAt,
          credits: 1,
          storageLimitBytes: 1_000_000,
        }),
      );
      expect(grant).toMatchObject({ status: "active", version: 1 });

      const created = await create();
      await db.db.patch(created.callId, { status: "HANDOFF_CONFIRMED", version: 4 });
      const heldCall = db.tables.callSessions[0];
      expect(
        await db.runMutation(() =>
          credits.reserveChapterCredit({ db: db.db }, heldCall, ISSUED_AT),
        ),
      ).toBe(true);
      const fresh = { ...baseCreate, profileId: SECOND_PROFILE_ID, requestId: request(2) };
      await expect(create(fresh)).rejects.toMatchObject(error("call_entitlement_unavailable"));
      if (status === "expired") {
        vi.setSystemTime(expiresAt);
      } else {
        expect(
          await db.runMutation(() =>
            beta.revoke._handler(betaContext(db.db), {
              ...scope,
              grantId: grant!.grantId,
              operationId: "call-grant-revoke",
              expectedVersion: 1,
            }),
          ),
        ).toMatchObject({ status: "revoked" });
      }

      const before = db.snapshot();
      await expect(create(fresh)).rejects.toMatchObject(error("call_entitlement_unavailable"));
      await expect(create({ ...baseCreate, profileId: SECOND_PROFILE_ID })).rejects.toMatchObject(
        error("call_request_conflict"),
      );
      await expect(create()).resolves.toEqual(created);
      expect(db.snapshot()).toEqual(before);
      expect(db.tables.chapterCreditLedger).toMatchObject([
        { grantId: grant!.grantId, callId: created.callId, kind: "RESERVE" },
      ]);

      const removalId = await db.db.insert("dataRemovalRequests", {
        profileId: PROFILE_ID,
        status: "requested",
      });
      await expect(create()).rejects.toMatchObject(error("call_access_denied"));
      await db.db.delete(removalId);
      await db.db.patch(GRANT_ID, { status: "REVOKED" });
      await expect(create()).rejects.toMatchObject(error("call_consent_unavailable"));
    },
  );

  it("creates one bound draft, pending intent and content-free audit on duplicate creation", async () => {
    const call = await create();
    expect(call).toMatchObject({ status: "CREATED", version: 1, authorityRevision: 1 });
    expect(await create()).toEqual(call);
    expect(db.tables.callSessions).toEqual([
      expect.objectContaining({
        _id: call.callId,
        chapterId: call.chapterId,
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        callerAdultId: OWNER_ID,
        recipientAdultId: GUARDIAN_ID,
        consentGrantId: GRANT_ID,
        consentGrantVersion: 2,
        open: true,
      }),
    ]);
    expect(db.tables.chapters).toEqual([
      expect.objectContaining({ _id: call.chapterId, status: "DRAFT", version: 1 }),
    ]);
    expect(db.tables.callNotificationIntents).toEqual([
      expect.objectContaining({ callId: call.callId, status: "PENDING", deliveredDeviceIds: [] }),
    ]);
    expect(db.tables.auditLogs.filter((row) => row.targetType === "call_session")).toEqual([
      expect.objectContaining({
        action: "call.create",
        targetId: call.callId,
        actorUserId: OWNER_ID,
      }),
    ]);
    expect(db.tables.auditLogs.every((row) => row.metadata === undefined)).toBe(true);
    expect(db.storedJson()).not.toContain(CALLER_SESSION);
    expect(db.storedJson()).not.toContain(PHONE_SESSION);
    expect(db.tables.sessions).toEqual([
      { _id: LEGACY_SESSION_ID, status: "waiting", profileId: PROFILE_ID },
    ]);
  });

  it("exposes delivery and maintenance only to internal callers and no media or handoff mutation", () => {
    expect(Object.keys(calls).sort()).toEqual([
      "accept",
      "beginNotification",
      "cancel",
      "create",
      "decline",
      "expire",
      "fail",
      "recordDelivery",
    ]);
    for (const handler of [
      calls.beginNotification,
      calls.recordDelivery,
      calls.expire,
      calls.fail,
    ]) {
      expect(handler.isInternal).toBe(true);
      expect(handler.isPublic).toBeUndefined();
    }
    const publicClaimArgs = JSON.parse(calls.accept.exportArgs());
    expect(Object.keys(publicClaimArgs.value).sort()).toEqual([
      "callId",
      "expectedVersion",
      "requestId",
    ]);
    expect(JSON.stringify(publicClaimArgs.value.callId)).toContain('"tableName":"callSessions"');
  });

  it("rejects no-session, self, cross-family and legacy-only access with no partial rows", async () => {
    await expect(create(baseCreate, db.asAdult(OWNER_ID))).rejects.toMatchObject(
      error("call_device_unavailable"),
    );
    await expect(create({ ...baseCreate, recipientAdultId: OWNER_ID })).rejects.toMatchObject(
      error("call_recipient_invalid"),
    );
    await expect(create({ ...baseCreate, familyId: "another-family" })).rejects.toMatchObject(
      error("call_access_denied"),
    );
    await expect(create({ ...baseCreate, recipientAdultId: OTHER_ID })).rejects.toMatchObject(
      error("call_access_denied"),
    );
    expect(db.tables.callSessions).toHaveLength(0);
    expect(db.tables.chapters).toHaveLength(0);
  });

  it("denies legacy session IDs even when the handler is invoked without argument validation", async () => {
    await expect(
      invoke(calls.accept, db.recipient, {
        callId: LEGACY_SESSION_ID,
        expectedVersion: 1,
        requestId: request(10),
      }),
    ).rejects.toMatchObject(error("call_unavailable"));
    expect(db.tables.sessions[0].status).toBe("waiting");
  });

  it.each([
    [
      "consent absent",
      "consentGrants",
      GRANT_ID,
      { status: "PENDING" },
      "call_consent_unavailable",
    ],
    [
      "entitlement inactive",
      "entitlements",
      "entitlement-owner",
      { active: false },
      "call_entitlement_unavailable",
    ],
    [
      "no credits",
      "entitlements",
      "entitlement-owner",
      { remainingAdventureCredits: 0 },
      "call_entitlement_unavailable",
    ],
    [
      "recipient devices revoked",
      "trustedDevices",
      "recipient-devices",
      { status: "revoked" },
      "call_recipient_device_unavailable",
    ],
  ])("rejects creation when %s", async (_label, _table, id, patch, code) => {
    if (id === "recipient-devices") {
      await db.db.patch(phoneId, patch);
      await db.db.patch(tabletId, patch);
    } else {
      await db.db.patch(id, patch);
    }
    await expect(create()).rejects.toMatchObject(error(code));
    expect(db.tables.callSessions).toHaveLength(0);
  });

  it("fails closed outside the consent sandbox", async () => {
    vi.stubEnv("APP_ENV", "production");
    await expect(create()).rejects.toMatchObject(error("calls_unavailable"));
    expect(db.tables.callNotificationIntents).toHaveLength(0);
  });

  it("rejects reused creation keys with different inputs and conflicting calls across profiles", async () => {
    const call = await create();
    await expect(create({ ...baseCreate, profileId: SECOND_PROFILE_ID })).rejects.toMatchObject(
      error("call_request_conflict"),
    );
    await expect(
      create({ ...baseCreate, profileId: SECOND_PROFILE_ID, requestId: request(4) }),
    ).rejects.toMatchObject(error("call_conflict"));
    expect(db.tables.callSessions).toHaveLength(1);
    expect(db.tables.callSessions[0]._id).toBe(call.callId);
  });

  it("cannot ring without accepted delivery for this intent and recipient, or claim before ringing", async () => {
    const call = await notifying();
    await expect(invoke(calls.accept, db.recipient, command(call, 4))).rejects.toMatchObject(
      error("call_transition_invalid"),
    );
    await expect(internal(calls.recordDelivery, deliveryArgs(call, []))).rejects.toMatchObject(
      error("call_delivery_unproven"),
    );
    await expect(
      internal(calls.recordDelivery, { ...deliveryArgs(call), intentId: "another-intent" }),
    ).rejects.toMatchObject(error("call_delivery_unproven"));
    const callerDeviceId = String(db.tables.callSessions[0].callerDeviceId);
    await expect(
      internal(calls.recordDelivery, deliveryArgs(call, [callerDeviceId])),
    ).rejects.toMatchObject(error("call_device_unavailable"));
    expect(db.tables.callSessions[0].status).toBe("NOTIFYING");
    expect(db.tables.callNotificationIntents[0].deliveredDeviceIds).toEqual([]);
  });

  it("records one delivery receipt, checks stale versions, and rejects an unnotified device", async () => {
    const pending = await notifying();
    const delivery = deliveryArgs(pending, [phoneId]);
    const ring = await internal(calls.recordDelivery, delivery);
    expect(ring).toMatchObject({ status: "RINGING", version: 3, authorityRevision: 1 });
    expect(await internal(calls.recordDelivery, delivery)).toEqual(ring);
    await expect(
      internal(calls.recordDelivery, { ...delivery, deviceIds: [phoneId, tabletId] }),
    ).rejects.toMatchObject(error("call_request_conflict"));
    await expect(invoke(calls.accept, tablet, command(ring, 4))).rejects.toMatchObject(
      error("call_delivery_unproven"),
    );
    await expect(invoke(calls.accept, db.recipient, command(pending, 5))).rejects.toMatchObject(
      error("call_version_conflict"),
    );
  });

  it.each(["phone", "tablet"])(
    "lets the first %s claim win and replays only its matching receipt",
    async (first) => {
      const ring = await ringing();
      const args = command(ring, 4);
      const [winner, loser, winnerId] =
        first === "phone" ? [db.recipient, tablet, phoneId] : [tablet, db.recipient, tabletId];
      const [won, lost] = await Promise.allSettled([
        invoke(calls.accept, winner, args),
        invoke(calls.accept, loser, args),
      ]);
      expect(won).toMatchObject({
        status: "fulfilled",
        value: { status: "ACCEPTED", version: 4, authorityRevision: 2 },
      });
      expect(lost).toMatchObject({ status: "rejected", reason: error("call_claimed") });
      expect(await invoke(calls.accept, winner, args)).toEqual(
        won.status === "fulfilled" && won.value,
      );
      await expect(
        invoke(calls.accept, winner, { ...args, expectedVersion: 4 }),
      ).rejects.toMatchObject(error("call_request_conflict"));
      expect(db.tables.callSessions[0].recipientDeviceId).toBe(winnerId);
      expect(db.tables.callNotificationIntents[0].status).toBe("CLOSED");
      expect(db.tables.callCommandReceipts.filter((row) => row.command === "accept")).toHaveLength(
        1,
      );
      expect(db.tables.auditLogs.filter((row) => row.action === "call.accept")).toHaveLength(1);
    },
  );

  it("rejects late acceptance exactly at the deadline and expires a ringing call as missed", async () => {
    const ring = await ringing();
    vi.setSystemTime(ring.expiresAt - 1);
    await expect(internal(calls.expire, command(ring, 6))).rejects.toMatchObject(
      error("call_deadline_pending"),
    );
    vi.setSystemTime(ring.expiresAt);
    await expect(invoke(calls.accept, db.recipient, command(ring, 4))).rejects.toMatchObject(
      error("call_expired"),
    );
    const expiry = command(ring, 6);
    expect(await internal(calls.expire, expiry)).toMatchObject({ status: "MISSED", version: 4 });
    expect(await internal(calls.expire, expiry)).toMatchObject({ status: "MISSED", version: 4 });
    expect(db.tables.chapters[0]).toMatchObject({ status: "CANCELLED", version: 2 });
    expect(db.tables.callSessions[0].open).toBe(false);
  });

  it("expires an undelivered call and frees its exclusive conflict at the deadline", async () => {
    const pending = await notifying();
    vi.setSystemTime(pending.expiresAt);
    await expect(internal(calls.recordDelivery, deliveryArgs(pending))).rejects.toMatchObject(
      error("call_expired"),
    );
    const next = await create({ ...baseCreate, requestId: request(7) });
    expect(next.callId).not.toBe(pending.callId);
    expect(db.tables.callSessions.map((row) => row.status)).toEqual(["EXPIRED", "CREATED"]);
    expect(db.tables.chapters.map((row) => row.status)).toEqual(["CANCELLED", "DRAFT"]);
  });

  it.each([
    ["consent withdrawn", GRANT_ID, { status: "REVOKED" }, "call_consent_unavailable"],
    ["grant changed", GRANT_ID, { version: 3 }, "call_authority_changed"],
    ["membership revoked", GUARDIAN_MEMBERSHIP_ID, { status: "revoked" }, "call_access_denied"],
    ["claiming device revoked", "phone", { status: "revoked" }, "call_device_unavailable"],
    ["caller device revoked", "caller", { status: "revoked" }, "call_device_unavailable"],
  ])("rechecks authority before claiming when %s", async (_label, id, patch, code) => {
    const ring = await ringing();
    const resourceId =
      id === "phone"
        ? phoneId
        : id === "caller"
          ? String(db.tables.callSessions[0].callerDeviceId)
          : id;
    await db.db.patch(resourceId, patch);
    await expect(invoke(calls.accept, db.recipient, command(ring, 4))).rejects.toMatchObject(
      error(code),
    );
    expect(db.tables.callSessions[0]).toMatchObject({
      status: "RINGING",
      version: 3,
      authorityRevision: 1,
    });
    expect(db.tables.callSessions[0].recipientDeviceId).toBeUndefined();
  });

  it("does not replay a claim after authority is revoked", async () => {
    const ring = await ringing();
    const args = command(ring, 4);
    await invoke(calls.accept, db.recipient, args);
    await db.db.patch(GRANT_ID, { status: "REVOKED" });
    await expect(invoke(calls.accept, db.recipient, args)).rejects.toMatchObject(
      error("call_consent_unavailable"),
    );
  });

  it("rolls back both the linked draft on create and the exclusive claim if audit persistence fails", async () => {
    const beforeCreate = db.snapshot();
    db.failNextAudit();
    await expect(create()).rejects.toThrow("synthetic audit write failure");
    expect(db.snapshot()).toEqual(beforeCreate);

    const ring = await ringing();
    const beforeClaim = db.snapshot();
    db.failNextAudit();
    await expect(invoke(calls.accept, db.recipient, command(ring, 4))).rejects.toThrow(
      "synthetic audit write failure",
    );
    expect(db.snapshot()).toEqual(beforeClaim);
    expect(await invoke(calls.accept, tablet, command(ring, 4))).toMatchObject({
      status: "ACCEPTED",
    });
  });

  it("cancels an accepted call only from its caller device and revokes notification intent", async () => {
    const ring = await ringing();
    const accepted = await invoke(calls.accept, db.recipient, command(ring, 4));
    const ending = command(accepted, 9);
    await expect(invoke(calls.cancel, db.recipient, ending)).rejects.toMatchObject(
      error("call_access_denied"),
    );
    const cancelled = await invoke(calls.cancel, db.caller, ending);
    expect(cancelled).toMatchObject({ status: "CANCELLED", version: 5, authorityRevision: 3 });
    expect(await invoke(calls.cancel, db.caller, ending)).toEqual(cancelled);
    await expect(invoke(calls.accept, db.recipient, command(ring, 4))).rejects.toMatchObject(
      error("call_transition_invalid"),
    );
    expect(db.tables.chapters[0].status).toBe("CANCELLED");
  });

  it("declines from a delivered recipient device and fails an exhausted notification internally", async () => {
    const ring = await ringing([phoneId]);
    const args = command(ring, 8);
    await expect(invoke(calls.decline, tablet, args)).rejects.toMatchObject(
      error("call_delivery_unproven"),
    );
    const declined = await invoke(calls.decline, db.recipient, args);
    expect(declined).toMatchObject({ status: "DECLINED", authorityRevision: 2 });
    expect(await invoke(calls.decline, db.recipient, args)).toEqual(declined);

    const created = await create({ ...baseCreate, requestId: request(9) });
    const failed = await internal(calls.fail, command(created, 10));
    expect(failed).toMatchObject({ status: "FAILED", version: 2 });
    expect(db.tables.chapters.map((row) => row.status)).toEqual(["CANCELLED", "CANCELLED"]);
  });
});
