import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betaContext, loadBetaHandlers } from "./fixtures/betaGrants";
import { PHONE_SESSION, TABLET_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  INVITED_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  assignment,
  membership,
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
type CallResult = {
  callId: string;
  chapterId: string;
  status: string;
  version: number;
  authorityRevision: number;
  expiresAt: number;
};
type View = {
  callId: string;
  status: string;
  version: number;
  authorityRevision: number;
  expiresAt: number;
  role: "caller" | "recipient";
  canAcknowledge: boolean;
  canAccept: boolean;
  canDecline: boolean;
  canCancel: boolean;
};
type Recipient = { adultId: string; label: string };
type SafetyAlert = { callId: string; childSafetyRequested: true };
type Handler<Args, Output> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Output>;
  exportArgs: () => string;
  isPublic?: boolean;
  isInternal?: boolean;
  isQuery?: boolean;
  isMutation?: boolean;
};
type Platform = "web" | "ios" | "android";

const inbox = await vi.importActual<{
  recipients: Handler<{ familyId: string; profileId: string }, Recipient[]>;
  list: Handler<Record<string, never>, View[]>;
  detail: Handler<{ callId: string }, View | null>;
  acknowledge: Handler<Command, View>;
  pendingSafetyAlerts: Handler<Record<string, never>, SafetyAlert[]>;
  acknowledgeSafetyAlert: Handler<{ callId: string }, { ok: true }>;
}>("../../../convex/callInbox");

const calls = await vi.importActual<{
  create: Handler<Create, CallResult>;
  beginNotification: Handler<Command, CallResult>;
  recordDelivery: Handler<Delivery, CallResult>;
  accept: Handler<Command, CallResult>;
  cancel: Handler<Command, CallResult>;
}>("../../../convex/calls");

const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: Platform }, { deviceId: string }>;
}>("../../../convex/devices");

const expiry = await vi.importActual<{
  expireAtDeadline: Handler<{ callId: string }, void>;
}>("../../../convex/callExpiry");

type CreditContext = { db: TestContext["db"] };
type CreditLedgerModule = {
  reserveChapterCredit: (ctx: CreditContext, call: Row, now: number) => Promise<boolean>;
  releaseChapterCredit: (ctx: CreditContext, call: Row, now: number) => Promise<boolean>;
  chapterCreditAvailable: (ctx: CreditContext, ownerUserId: string) => Promise<number | null>;
  hasOpenChapterCreditReservation: (
    ctx: CreditContext,
    call: { _id: string; chapterId: string; environment: string },
  ) => Promise<boolean>;
};

const credits = await vi.importActual<CreditLedgerModule>("../../../convex/lib/chapterCredits");
const beta = await loadBetaHandlers();

const request = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const error = (code: string) => ({ data: { code } });
const baseCreate = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  recipientAdultId: GUARDIAN_ID,
  requestId: request(1),
};

let db: ReturnType<typeof createCallFixture>;
let callerDeviceId: string;
let phoneId: string;
let tabletId: string;
let tablet: TestContext;

function invoke<Args, Output>(handler: Handler<Args, Output>, ctx: TestContext, args: Args) {
  return db.runMutation(() => handler._handler(ctx, args));
}

function read<Args, Output>(handler: Handler<Args, Output>, ctx: TestContext, args: Args) {
  return handler._handler(ctx, args);
}

function registerDevice(ctx: TestContext, platform: Platform = "ios") {
  return invoke(devices.register, ctx, { environment: "test", platform });
}

function internal<Args, Output>(handler: Handler<Args, Output>, args: Args) {
  return invoke(handler, db.asAdult(null), args);
}

function createCall(args: Create = baseCreate, ctx = db.caller) {
  return invoke(calls.create, ctx, args);
}

function command(call: { callId: string; version: number }, id: number): Command {
  return { callId: call.callId, expectedVersion: call.version, requestId: request(id) };
}

function acknowledge(ctx: TestContext, callId: string, expectedVersion: number, id: number) {
  return invoke(inbox.acknowledge, ctx, {
    callId,
    expectedVersion,
    requestId: request(id),
  });
}

async function ringing() {
  const call = await createCall();
  const view = await acknowledge(db.recipient, call.callId, 1, 5);
  return { call, view };
}

async function runExpiry(callId: string) {
  return internal(expiry.expireAtDeadline, { callId });
}

type HeldCredit = { callId: string; chapterId: string };

function creditContext(): CreditContext {
  return { db: db.db };
}

const betaScope = { familyId: FAMILY_ID, ownerUserId: OWNER_ID, environment: "test" };
const betaExpiry = ISSUED_AT + 30_000;

function issueBetaGrant(familyId = FAMILY_ID) {
  return db.runMutation(() =>
    beta.issue._handler(betaContext(db.db), {
      ...betaScope,
      familyId,
      operationId: `inbox-beta-issue-${familyId}`,
      expiresAt: betaExpiry,
      credits: 1,
      storageLimitBytes: 1_000_000,
    }),
  );
}

/**
 * A different profile of the same owner already crossed the recording threshold and reserved the
 * owner's final granted credit. The reservation is created with the real `reserveChapterCredit`
 * helper so the derived account, ledger and entitlement stay canonical.
 */
async function holdFinalCreditOnSecondProfile(): Promise<HeldCredit> {
  const expiresAt = ISSUED_AT + 600_000;
  const chapterId = await db.db.insert("chapters", {
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: SECOND_PROFILE_ID,
    status: "DRAFT",
    version: 1,
    createdAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
  });
  const callId = await db.db.insert("callSessions", {
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: SECOND_PROFILE_ID,
    chapterId,
    environment: "test",
    callerAdultId: OWNER_ID,
    callerDeviceId: callerDeviceId,
    recipientAdultId: GUARDIAN_ID,
    consentGrantId: "second-grant",
    consentGrantVersion: 2,
    status: "HANDOFF_CONFIRMED",
    open: true,
    version: 4,
    authorityRevision: 1,
    expiresAt,
    createdAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
  });
  await db.db.insert("callNotificationIntents", {
    callId,
    recipientAdultId: GUARDIAN_ID,
    expiresAt,
    status: "PENDING",
    deliveredDeviceIds: [],
    updatedAt: ISSUED_AT,
  });
  const call = { ...storedHeldCall(callId), _id: callId };
  const reserved = await db.runMutation(() =>
    credits.reserveChapterCredit(creditContext(), call, ISSUED_AT),
  );
  if (!reserved) throw new Error("synthetic final-credit reservation was denied");
  return { callId, chapterId };
}

function storedHeldCall(callId: string): Row {
  const call = db.tables.callSessions.find((row) => row._id === callId);
  if (!call) throw new Error("missing synthetic held call");
  return call;
}

const terminalRecord = (callerId: string, expiresAt: number) => ({
  schemaVersion: 1,
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  chapterId: `${FAMILY_ID}-chapter`,
  environment: "test",
  callerAdultId: OWNER_ID,
  callerDeviceId: callerId,
  recipientAdultId: GUARDIAN_ID,
  consentGrantId: "verified-grant",
  consentGrantVersion: 2,
  status: "CANCELLED",
  open: false,
  version: 4,
  authorityRevision: 2,
  expiresAt,
  createdAt: ISSUED_AT,
  updatedAt: ISSUED_AT,
});

const receiptRecord = (callId: string, deviceId: string, id: number) => ({
  callId,
  deviceId,
  requestId: request(id),
  command: "deliver",
  expectedVersion: 3,
  deliveredDeviceIds: [deviceId],
  status: "CANCELLED",
  version: 4,
  authorityRevision: 2,
});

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
  callerDeviceId = (await registerDevice(db.caller)).deviceId;
  phoneId = (await registerDevice(db.recipient)).deviceId;
  tabletId = (await registerDevice(tablet)).deviceId;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("foreground call inbox contract", () => {
  it("exposes exactly the inbox and adult safety alert queries and mutations", () => {
    expect(Object.keys(inbox).sort()).toEqual([
      "acknowledge",
      "acknowledgeSafetyAlert",
      "detail",
      "list",
      "pendingSafetyAlerts",
      "recipients",
    ]);
    const queries = [inbox.list, inbox.detail, inbox.recipients, inbox.pendingSafetyAlerts];
    const mutations = [inbox.acknowledge, inbox.acknowledgeSafetyAlert];
    for (const handler of [...queries, ...mutations]) {
      expect(handler.isPublic).toBe(true);
      expect(handler.isInternal).toBeUndefined();
    }
    for (const handler of queries) expect(handler.isQuery).toBe(true);
    for (const handler of mutations) expect(handler.isMutation).toBe(true);
    expect(Object.keys(JSON.parse(inbox.acknowledge.exportArgs()).value).sort()).toEqual([
      "callId",
      "expectedVersion",
      "requestId",
    ]);
    expect(Object.keys(JSON.parse(inbox.detail.exportArgs()).value)).toEqual(["callId"]);
    expect(Object.keys(JSON.parse(inbox.recipients.exportArgs()).value).sort()).toEqual([
      "familyId",
      "profileId",
    ]);
    expect(Object.keys(JSON.parse(inbox.list.exportArgs()).value)).toEqual([]);
    expect(Object.keys(JSON.parse(inbox.pendingSafetyAlerts.exportArgs()).value)).toEqual([]);
    expect(Object.keys(JSON.parse(inbox.acknowledgeSafetyAlert.exportArgs()).value)).toEqual([
      "callId",
    ]);
  });

  it("validates acknowledgement fields and rejects unbound sessions before any read", async () => {
    await expect(
      invoke(inbox.acknowledge, db.recipient, {
        callId: "any-call",
        expectedVersion: 1,
        requestId: "not-a-request",
      }),
    ).rejects.toMatchObject(error("call_request_invalid"));
    await expect(
      invoke(inbox.acknowledge, db.recipient, {
        callId: "any-call",
        expectedVersion: 0,
        requestId: request(5),
      }),
    ).rejects.toMatchObject(error("call_version_invalid"));
    await expect(read(inbox.list, db.asAdult(null), {})).rejects.toMatchObject(
      error("authentication_required"),
    );
    await expect(
      read(inbox.detail, db.asAdult(null), { callId: "any-call" }),
    ).rejects.toMatchObject(error("authentication_required"));
    await expect(read(inbox.list, db.bind(GUARDIAN_ID, "sess_Unbound"), {})).rejects.toMatchObject(
      error("call_device_unavailable"),
    );
  });

  it("never marks delivery while listing or reading", async () => {
    const call = await createCall();
    const before = db.snapshot();
    const [recipientView] = await read(inbox.list, db.recipient, {});
    expect(recipientView).toEqual({
      callId: call.callId,
      status: "CREATED",
      version: 1,
      authorityRevision: 1,
      expiresAt: call.expiresAt,
      role: "recipient",
      canAcknowledge: true,
      canAccept: false,
      canDecline: false,
      canCancel: false,
    });
    expect(await read(inbox.detail, db.recipient, { callId: call.callId })).toEqual(recipientView);
    const [callerView] = await read(inbox.list, db.caller, {});
    expect(callerView).toMatchObject({
      callId: call.callId,
      role: "caller",
      status: "CREATED",
      canAcknowledge: false,
      canAccept: false,
      canCancel: true,
    });
    expect(db.snapshot()).toEqual(before);
    expect(db.tables.callNotificationIntents[0]).toMatchObject({
      status: "PENDING",
      deliveredDeviceIds: [],
    });
  });

  it("acknowledges a pending foreground call and proves delivery for this device only", async () => {
    const call = await createCall();
    const view = await acknowledge(db.recipient, call.callId, 1, 5);
    expect(view).toEqual({
      callId: call.callId,
      status: "RINGING",
      version: 3,
      authorityRevision: 1,
      expiresAt: call.expiresAt,
      role: "recipient",
      canAcknowledge: false,
      canAccept: true,
      canDecline: true,
      canCancel: false,
    });
    expect(db.tables.callSessions[0]).toMatchObject({
      status: "RINGING",
      version: 3,
      authorityRevision: 1,
      open: true,
    });
    expect(db.tables.callNotificationIntents[0]).toMatchObject({
      status: "DELIVERED",
      deliveredDeviceIds: [phoneId],
    });
    expect(db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
    expect(db.tables.scheduledCallJobs).toEqual([
      expect.objectContaining({
        timestamp: call.expiresAt,
        functionName: "callExpiry:expireAtDeadline",
        args: { callId: call.callId },
      }),
    ]);
    expect(
      db.tables.auditLogs
        .filter((row) => row.targetType === "call_session")
        .map((row) => row.action),
    ).toEqual(["call.create", "call.dispatch", "call.deliver", "call.acknowledge"]);
    expect(db.tables.auditLogs.every((row) => row.metadata === undefined)).toBe(true);
    expect(db.storedJson()).not.toContain(PHONE_SESSION);
    expect(db.storedJson()).not.toContain("sess_");

    const [callerView] = await read(inbox.list, db.caller, {});
    expect(callerView).toMatchObject({
      role: "caller",
      status: "RINGING",
      canAcknowledge: false,
      canCancel: true,
    });
    const accepted = await invoke(calls.accept, db.recipient, command(view, 6));
    expect(accepted).toMatchObject({ status: "ACCEPTED", version: 4, authorityRevision: 2 });
  });

  it("moves a dispatched call to ringing without inventing another delivery", async () => {
    const created = await createCall();
    const notifying = await internal(calls.beginNotification, command(created, 2));
    expect(notifying).toMatchObject({ status: "NOTIFYING", version: 2 });
    const [pending] = await read(inbox.list, tablet, {});
    expect(pending).toMatchObject({
      status: "NOTIFYING",
      version: 2,
      canAcknowledge: true,
      canAccept: false,
    });
    const view = await acknowledge(tablet, created.callId, 2, 7);
    expect(view).toMatchObject({
      status: "RINGING",
      version: 3,
      canAcknowledge: false,
      canAccept: true,
    });
    expect(db.tables.callNotificationIntents[0].deliveredDeviceIds).toEqual([tabletId]);
    expect(
      db.tables.auditLogs
        .filter((row) => row.targetType === "call_session")
        .map((row) => row.action),
    ).toEqual(["call.create", "call.dispatch", "call.deliver", "call.acknowledge"]);
  });

  it("extends delivery for a second device and keeps the losing device in a safe state", async () => {
    const ring = await ringing();
    const tabletView = await acknowledge(tablet, ring.call.callId, 3, 7);
    expect(tabletView).toMatchObject({
      status: "RINGING",
      version: 3,
      canAcknowledge: false,
      canAccept: true,
    });
    expect(db.tables.callNotificationIntents[0].deliveredDeviceIds).toEqual(
      [phoneId, tabletId].sort(),
    );

    const third = db.bind(GUARDIAN_ID, "sess_GuardianWeb");
    const thirdId = (await registerDevice(third, "web")).deviceId;
    expect(db.tables.callNotificationIntents[0].deliveredDeviceIds).not.toContain(thirdId);
    expect((await read(inbox.list, third, {}))[0]).toMatchObject({
      status: "RINGING",
      role: "recipient",
      canAcknowledge: true,
      canAccept: false,
    });

    const accepted = await invoke(calls.accept, db.recipient, command(ring.view, 8));
    expect(accepted).toMatchObject({ status: "ACCEPTED", version: 4 });
    await expect(invoke(calls.accept, tablet, command(ring.view, 9))).rejects.toMatchObject(
      error("call_claimed"),
    );

    const [tabletCall] = await read(inbox.list, tablet, {});
    expect(tabletCall).toMatchObject({
      status: "ACCEPTED",
      role: "recipient",
      canAcknowledge: false,
      canAccept: false,
      canDecline: false,
      canCancel: false,
    });
    expect(await read(inbox.detail, tablet, { callId: ring.call.callId })).toEqual(tabletCall);
    expect(await acknowledge(tablet, ring.call.callId, 3, 7)).toMatchObject({
      status: "ACCEPTED",
      version: 4,
    });
    expect(await read(inbox.list, third, {})).toEqual([]);
    expect(await read(inbox.detail, third, { callId: ring.call.callId })).toBeNull();
  });

  it("replays an acknowledgement and rejects changed payloads for the same request id", async () => {
    const ring = await ringing();
    const before = db.snapshot();
    expect(await acknowledge(db.recipient, ring.call.callId, 1, 5)).toEqual(ring.view);
    expect(db.snapshot()).toEqual(before);

    await expect(acknowledge(db.recipient, ring.call.callId, 3, 5)).rejects.toMatchObject(
      error("call_request_conflict"),
    );
    await expect(
      invoke(calls.accept, db.recipient, { ...command(ring.view, 5) }),
    ).rejects.toMatchObject(error("call_request_conflict"));

    expect(await acknowledge(db.recipient, ring.call.callId, 3, 6)).toMatchObject({
      status: "RINGING",
      version: 3,
      canAccept: true,
    });
    expect(db.tables.callNotificationIntents[0].deliveredDeviceIds).toEqual([phoneId]);
  });

  it("rejects a first acknowledgement exactly at the deadline", async () => {
    const call = await createCall();
    vi.setSystemTime(call.expiresAt);
    const before = db.snapshot();
    await expect(acknowledge(db.recipient, call.callId, 1, 5)).rejects.toMatchObject(
      error("call_expired"),
    );
    expect(db.snapshot()).toEqual(before);

    vi.setSystemTime(call.expiresAt - 1);
    expect(await acknowledge(db.recipient, call.callId, 1, 5)).toMatchObject({
      status: "RINGING",
      version: 3,
    });
  });

  it("expires a ringing call at the deadline and keeps receipts for eligible devices", async () => {
    const ring = await ringing();
    const third = db.bind(GUARDIAN_ID, "sess_GuardianWeb");
    await registerDevice(third, "web");
    vi.setSystemTime(ring.view.expiresAt - 1);
    expect(await acknowledge(tablet, ring.call.callId, 3, 7)).toMatchObject({
      status: "RINGING",
      canAccept: true,
    });

    vi.setSystemTime(ring.view.expiresAt);
    const before = db.snapshot();
    await expect(acknowledge(third, ring.call.callId, 3, 8)).rejects.toMatchObject(
      error("call_expired"),
    );
    await expect(invoke(calls.accept, db.recipient, command(ring.view, 9))).rejects.toMatchObject(
      error("call_expired"),
    );
    expect(db.snapshot()).toEqual(before);

    await runExpiry(ring.call.callId);
    expect(db.tables.callSessions[0]).toMatchObject({
      status: "MISSED",
      version: 4,
      authorityRevision: 2,
      open: false,
    });
    expect(db.tables.callNotificationIntents[0]).toMatchObject({
      status: "CLOSED",
      deliveredDeviceIds: [],
    });
    expect((await read(inbox.list, db.recipient, {}))[0]).toMatchObject({
      status: "MISSED",
      version: 4,
      canAcknowledge: false,
      canAccept: false,
      canCancel: false,
    });
    expect((await read(inbox.list, tablet, {}))[0]).toMatchObject({ status: "MISSED" });
    expect(await read(inbox.list, third, {})).toEqual([]);
    expect(await read(inbox.detail, third, { callId: ring.call.callId })).toBeNull();
  });

  it("cancels a ringing call and hides rows from devices without a persisted receipt", async () => {
    const ring = await ringing();
    const third = db.bind(GUARDIAN_ID, "sess_GuardianWeb");
    await registerDevice(third, "web");
    const cancelled = await invoke(calls.cancel, db.caller, {
      ...command(ring.view, 7),
    });
    expect(cancelled).toMatchObject({ status: "CANCELLED", version: 4, authorityRevision: 2 });

    expect((await read(inbox.list, db.recipient, {}))[0]).toMatchObject({
      status: "CANCELLED",
      role: "recipient",
      canAcknowledge: false,
      canAccept: false,
      canDecline: false,
      canCancel: false,
    });
    expect((await read(inbox.list, db.caller, {}))[0]).toMatchObject({
      status: "CANCELLED",
      role: "caller",
      canCancel: false,
    });
    expect(await read(inbox.list, third, {})).toEqual([]);
    await expect(acknowledge(tablet, ring.call.callId, 4, 8)).rejects.toMatchObject(
      error("call_transition_invalid"),
    );

    const second = await createCall({ ...baseCreate, requestId: request(9) });
    await invoke(calls.cancel, db.caller, command(second, 10));
    expect((await read(inbox.list, third, {}))[0]).toBeUndefined();
    expect((await read(inbox.list, db.recipient, {})).map((view) => view.callId)).toEqual([
      ring.call.callId,
    ]);
  });

  it("rejects cross-family, foreign-device and legacy identifiers without leaking calls", async () => {
    const call = await createCall();
    const other = db.bind(OTHER_ID, "sess_Other");
    await registerDevice(other);
    expect(await read(inbox.list, other, {})).toEqual([]);
    expect(await read(inbox.detail, other, { callId: call.callId })).toBeNull();
    await expect(acknowledge(other, call.callId, 1, 5)).rejects.toMatchObject(
      error("call_access_denied"),
    );

    const ownerTablet = db.bind(OWNER_ID, "sess_OwnerTablet");
    await registerDevice(ownerTablet);
    expect(await read(inbox.list, ownerTablet, {})).toEqual([]);
    expect(await read(inbox.detail, ownerTablet, { callId: call.callId })).toBeNull();
    await expect(acknowledge(ownerTablet, call.callId, 1, 6)).rejects.toMatchObject(
      error("call_access_denied"),
    );

    expect(await read(inbox.detail, db.caller, { callId: "legacy-session" })).toBeNull();
    await expect(acknowledge(db.recipient, "legacy-session", 1, 7)).rejects.toMatchObject(
      error("call_unavailable"),
    );

    const otherFamilyId = await db.db.insert("families", {
      ownerUserId: OTHER_ID,
      status: "active",
      regionKey: "local",
      configVersion: 1,
      schemaVersion: 1,
      creationRequestId: "synthetic-other-family",
      origin: "created",
      createdAt: ISSUED_AT,
      updatedAt: ISSUED_AT,
    });
    await db.db.insert("familyMembers", {
      ...membership({ id: "membership-other-owner", adultUserId: OTHER_ID, role: "owner" }),
      familyId: otherFamilyId,
      createdByUserId: OTHER_ID,
    });
    const otherProfileId = await db.db.insert("profiles", {
      familyId: otherFamilyId,
      tenantMigrationVersion: 1,
      ownerUserId: OTHER_ID,
      displayName: "Other child",
      ageBand: "6-8",
      replayAllowedForProfile: true,
      status: "active",
      createdAt: ISSUED_AT,
      updatedAt: ISSUED_AT,
    });
    await expect(
      read(inbox.recipients, db.caller, { familyId: FAMILY_ID, profileId: otherProfileId }),
    ).rejects.toMatchObject(error("call_access_denied"));
    await expect(
      read(inbox.recipients, other, {
        familyId: otherFamilyId,
        profileId: otherProfileId,
      }),
    ).rejects.toMatchObject(error("call_consent_unavailable"));
    await expect(
      read(inbox.recipients, db.caller, {
        familyId: otherFamilyId,
        profileId: otherProfileId,
      }),
    ).rejects.toMatchObject(error("call_access_denied"));
  });

  it("fails closed for a revoked device while another eligible device continues", async () => {
    const ring = await ringing();
    await db.db.patch(phoneId, { status: "revoked", revokedAt: ISSUED_AT, version: 2 });
    await expect(read(inbox.list, db.recipient, {})).rejects.toMatchObject(
      error("call_device_unavailable"),
    );
    await expect(
      read(inbox.detail, db.recipient, { callId: ring.call.callId }),
    ).rejects.toMatchObject(error("call_device_unavailable"));
    await expect(acknowledge(db.recipient, ring.call.callId, 3, 7)).rejects.toMatchObject(
      error("call_device_unavailable"),
    );

    expect(await acknowledge(tablet, ring.call.callId, 3, 8)).toMatchObject({
      status: "RINGING",
      canAccept: true,
    });
    const accepted = await invoke(calls.accept, tablet, command(ring.view, 9));
    expect(accepted).toMatchObject({ status: "ACCEPTED", version: 4 });
    expect(db.tables.callSessions[0].recipientDeviceId).toBe(tabletId);
  });

  it("denies fresh proof after consent loss but keeps a truthful read-only row", async () => {
    const ring = await ringing();
    const third = db.bind(GUARDIAN_ID, "sess_GuardianWeb");
    await registerDevice(third, "web");
    await db.db.patch("verified-grant", { status: "REVOKED", version: 3 });
    await expect(acknowledge(third, ring.call.callId, 3, 8)).rejects.toMatchObject(
      error("call_consent_unavailable"),
    );
    expect((await read(inbox.list, third, {}))[0]).toMatchObject({
      status: "RINGING",
      canAcknowledge: false,
      canAccept: false,
      canDecline: false,
      canCancel: false,
    });
    await expect(acknowledge(db.recipient, ring.call.callId, 3, 5)).rejects.toMatchObject(
      error("call_consent_unavailable"),
    );
  });

  it("hides calls after membership revocation or a pending profile deletion", async () => {
    const ring = await ringing();
    await db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
    expect(await read(inbox.list, db.recipient, {})).toEqual([]);
    expect(await read(inbox.detail, db.recipient, { callId: ring.call.callId })).toBeNull();
    await expect(acknowledge(db.recipient, ring.call.callId, 3, 7)).rejects.toMatchObject(
      error("call_access_denied"),
    );

    await db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "active" });
    await db.db.insert("dataRemovalRequests", {
      requestedByUserId: OWNER_ID,
      profileId: PROFILE_ID,
      status: "requested",
      scope: "profile",
      requestedAt: ISSUED_AT,
    });
    expect(await read(inbox.list, db.recipient, {})).toEqual([]);
    await expect(acknowledge(db.recipient, ring.call.callId, 3, 8)).rejects.toMatchObject(
      error("call_access_denied"),
    );
  });

  it("rolls back dispatch, delivery, receipt and audit when the acknowledgement audit fails", async () => {
    const call = await createCall();
    const before = db.snapshot();
    db.failNextAudit();
    await expect(acknowledge(db.recipient, call.callId, 1, 5)).rejects.toThrow(
      "synthetic audit write failure",
    );
    expect(db.snapshot()).toEqual(before);

    const parsed = await acknowledge(db.recipient, call.callId, 1, 5);
    expect(parsed).toMatchObject({ status: "RINGING", version: 3 });
    const beforeExtension = db.snapshot();
    db.failNextAudit();
    await expect(acknowledge(tablet, call.callId, 3, 7)).rejects.toThrow(
      "synthetic audit write failure",
    );
    expect(db.snapshot()).toEqual(beforeExtension);
    expect(db.tables.callNotificationIntents[0].deliveredDeviceIds).toEqual([phoneId]);
    expect(await acknowledge(tablet, call.callId, 3, 7)).toMatchObject({
      status: "RINGING",
      canAccept: true,
    });
  });

  it("lists safe adult labels for eligible recipients and excludes the caller", async () => {
    await db.db.patch(GUARDIAN_ID, { displayName: "  Grandma\u0000  Jo  " });
    const invited = db.bind(INVITED_ID, "sess_Invited");
    await registerDevice(invited);
    const invitedMembershipId = await db.db.insert(
      "familyMembers",
      membership({ id: "membership-invited", adultUserId: INVITED_ID, role: "approved_adult" }),
    );
    await db.db.insert(
      "familyProfileAssignments",
      assignment({ id: "assignment-invited", memberId: invitedMembershipId }),
    );

    const recipients = await read(inbox.recipients, db.caller, {
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
    });
    expect(recipients).toEqual([
      { adultId: INVITED_ID, label: "Approved adult" },
      { adultId: GUARDIAN_ID, label: "Grandma Jo" },
    ]);
    expect(
      await read(inbox.recipients, db.recipient, {
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
      }),
    ).toEqual([
      { adultId: INVITED_ID, label: "Approved adult" },
      { adultId: OWNER_ID, label: "Family owner" },
    ]);
    const serialized = JSON.stringify(recipients);
    expect(serialized).not.toMatch(/sess_|-subject|@|pushref_|trustedDevices/);
    expect(serialized).not.toContain("Grandma\u0000");

    await db.db.patch(GUARDIAN_ID, {
      displayName: `${"x".repeat(60)}\u2028${"y".repeat(60)}`,
    });
    const [trimmed] = (
      await read(inbox.recipients, db.caller, { familyId: FAMILY_ID, profileId: PROFILE_ID })
    ).filter((recipient) => recipient.adultId === GUARDIAN_ID);
    expect(trimmed.label).toHaveLength(80);
    expect(trimmed.label.startsWith("x".repeat(60))).toBe(true);
    expect(trimmed.label.includes("\u2028")).toBe(false);

    await db.db.patch(GUARDIAN_ID, { displayName: "\u2028\u202e\u0000" });
    const [fallback] = (
      await read(inbox.recipients, db.caller, { familyId: FAMILY_ID, profileId: PROFILE_ID })
    ).filter((recipient) => recipient.adultId === GUARDIAN_ID);
    expect(fallback.label).toBe("Guardian");
  });

  it("denies recipients outside the family and when a create gate no longer holds", async () => {
    const args = { familyId: FAMILY_ID, profileId: PROFILE_ID };
    await expect(read(inbox.recipients, db.asAdult(null), args)).rejects.toMatchObject(
      error("authentication_required"),
    );

    await db.db.patch(GUARDIAN_ASSIGNMENT_ID, { status: "revoked" });
    expect(await read(inbox.recipients, db.caller, args)).toEqual([]);
    await db.db.patch(GUARDIAN_ASSIGNMENT_ID, { status: "active" });

    await db.db.patch(phoneId, { status: "revoked" });
    await db.db.patch(tabletId, { status: "revoked" });
    expect(await read(inbox.recipients, db.caller, args)).toEqual([]);
    await db.db.patch(phoneId, { status: "active" });
    await db.db.patch(tabletId, { status: "active" });

    await db.db.patch("verified-grant", { status: "REVOKED" });
    await expect(read(inbox.recipients, db.caller, args)).rejects.toMatchObject(
      error("call_consent_unavailable"),
    );
    await db.db.patch("verified-grant", { status: "VERIFIED" });

    await db.db.patch("entitlement-owner", { remainingAdventureCredits: 0 });
    await expect(read(inbox.recipients, db.caller, args)).rejects.toMatchObject(
      error("call_entitlement_unavailable"),
    );
    await db.db.patch("entitlement-owner", { remainingAdventureCredits: 1 });

    const other = db.bind(OTHER_ID, "sess_Other");
    await registerDevice(other);
    await expect(read(inbox.recipients, other, args)).rejects.toMatchObject(
      error("call_access_denied"),
    );
    await expect(
      read(inbox.recipients, db.caller, { familyId: "another-family", profileId: PROFILE_ID }),
    ).rejects.toMatchObject(error("call_access_denied"));
  });

  it("denies new-call recipients and creation when another profile holds the last credit", async () => {
    const held = await holdFinalCreditOnSecondProfile();
    const args = { familyId: FAMILY_ID, profileId: PROFILE_ID };
    const before = db.snapshot();

    // The granted remainder is still one, but the owner-wide hold leaves zero available.
    expect(await credits.chapterCreditAvailable(creditContext(), OWNER_ID)).toBe(0);
    await expect(read(inbox.recipients, db.caller, args)).rejects.toMatchObject(
      error("call_entitlement_unavailable"),
    );
    expect(db.snapshot()).toEqual(before);
    await expect(createCall({ ...baseCreate, requestId: request(20) })).rejects.toMatchObject(
      error("call_entitlement_unavailable"),
    );

    // Neither denial writes a call, credit, receipt or audit row.
    expect(db.snapshot()).toEqual(before);
    expect(db.tables.chapterCreditLedger).toHaveLength(1);
    expect(db.tables.chapterCreditAccounts).toHaveLength(1);
    expect(db.tables.chapterCreditAccounts[0]).toMatchObject({
      ownerUserId: OWNER_ID,
      reserved: 1,
      consumed: 0,
      released: 0,
    });
    expect(db.tables.entitlements.find((row) => row._id === "entitlement-owner")).toMatchObject({
      remainingAdventureCredits: 1,
    });
    expect(
      await credits.hasOpenChapterCreditReservation(creditContext(), {
        _id: held.callId,
        chapterId: held.chapterId,
        environment: "test",
      }),
    ).toBe(true);

    // The existing call that owns the hold keeps its actionable inbox projection.
    const [heldView] = await read(inbox.list, db.caller, {});
    expect(heldView).toMatchObject({
      callId: held.callId,
      status: "HANDOFF_CONFIRMED",
      role: "caller",
      canCancel: true,
    });
    expect(await read(inbox.detail, db.caller, { callId: held.callId })).toEqual(heldView);
  });

  it("hides new recipients when another profile holds the family's final beta credit", async () => {
    const grant = await issueBetaGrant();
    expect(grant).toMatchObject({ status: "active" });
    const held = await holdFinalCreditOnSecondProfile();
    const before = db.snapshot();
    await expect(
      read(inbox.recipients, db.caller, { familyId: FAMILY_ID, profileId: PROFILE_ID }),
    ).rejects.toMatchObject(error("call_entitlement_unavailable"));
    await expect(createCall()).rejects.toMatchObject(error("call_entitlement_unavailable"));
    await expect(read(inbox.detail, db.caller, { callId: held.callId })).resolves.toMatchObject({
      status: "HANDOFF_CONFIRMED",
      canCancel: true,
    });
    expect(db.snapshot()).toEqual(before);
    expect(db.tables.chapterCreditLedger).toMatchObject([
      { grantId: grant!.grantId, callId: held.callId, kind: "RESERVE" },
    ]);
  });

  it.each(["expired", "revoked"] as const)(
    "uses the beta grant for recipients, creation and incoming acknowledgement until %s",
    async (status) => {
      await db.db.delete("entitlement-owner");
      const grant = await issueBetaGrant();
      expect(grant).toMatchObject({ status: "active", version: 1 });
      const args = { familyId: FAMILY_ID, profileId: PROFILE_ID };
      vi.setSystemTime(betaExpiry - 1);
      await expect(read(inbox.recipients, db.caller, args)).resolves.toEqual([
        { adultId: GUARDIAN_ID, label: "Guardian" },
      ]);
      const call = await createCall();
      const detail = () => read(inbox.detail, db.recipient, { callId: call.callId });
      await expect(detail()).resolves.toMatchObject({ canAcknowledge: true });
      await expect(acknowledge(db.recipient, call.callId, call.version, 41)).resolves.toMatchObject(
        {
          status: "RINGING",
          canAccept: true,
        },
      );

      if (status === "expired") {
        vi.setSystemTime(betaExpiry);
      } else {
        expect(
          await db.runMutation(() =>
            beta.revoke._handler(betaContext(db.db), {
              ...betaScope,
              grantId: grant!.grantId,
              operationId: "inbox-beta-revoke",
              expectedVersion: 1,
            }),
          ),
        ).toMatchObject({ status: "revoked" });
      }
      const before = db.snapshot();
      await expect(read(inbox.recipients, db.caller, args)).rejects.toMatchObject(
        error("call_entitlement_unavailable"),
      );
      await expect(createCall({ ...baseCreate, requestId: request(42) })).rejects.toMatchObject(
        error("call_entitlement_unavailable"),
      );
      await expect(detail()).resolves.toMatchObject({
        status: "RINGING",
        canAcknowledge: false,
        canAccept: false,
        canDecline: false,
      });
      await expect(
        invoke(calls.accept, db.recipient, {
          callId: call.callId,
          expectedVersion: 3,
          requestId: request(43),
        }),
      ).rejects.toMatchObject(error("call_entitlement_unavailable"));
      expect(db.snapshot()).toEqual(before);
    },
  );

  it("restores recipients after the held call is cancelled and its credit released", async () => {
    const held = await holdFinalCreditOnSecondProfile();
    const args = { familyId: FAMILY_ID, profileId: PROFILE_ID };
    await expect(read(inbox.recipients, db.caller, args)).rejects.toMatchObject(
      error("call_entitlement_unavailable"),
    );

    const cancelled = await invoke(calls.cancel, db.caller, {
      callId: held.callId,
      expectedVersion: storedHeldCall(held.callId).version as number,
      requestId: request(21),
    });
    expect(cancelled).toMatchObject({
      status: "CANCELLED",
      version: 5,
      authorityRevision: 2,
    });
    expect(db.tables.chapters.find((row) => row._id === held.chapterId)).toMatchObject({
      status: "CANCELLED",
      version: 2,
    });

    // A closed call alone does not release the hold.
    expect(await credits.chapterCreditAvailable(creditContext(), OWNER_ID)).toBe(0);
    await expect(read(inbox.recipients, db.caller, args)).rejects.toMatchObject(
      error("call_entitlement_unavailable"),
    );

    expect(
      await db.runMutation(() =>
        credits.releaseChapterCredit(creditContext(), storedHeldCall(held.callId), ISSUED_AT),
      ),
    ).toBe(true);
    expect(db.tables.chapterCreditLedger.map((entry) => entry.kind)).toEqual([
      "RESERVE",
      "RELEASE",
    ]);
    expect(db.tables.chapterCreditAccounts[0]).toMatchObject({
      ownerUserId: OWNER_ID,
      reserved: 0,
      released: 1,
      consumed: 0,
    });
    expect(db.tables.entitlements.find((row) => row._id === "entitlement-owner")).toMatchObject({
      remainingAdventureCredits: 1,
    });
    expect(await credits.chapterCreditAvailable(creditContext(), OWNER_ID)).toBe(1);
    const beforeDiscovery = db.snapshot();
    expect(await read(inbox.recipients, db.caller, args)).toEqual([
      { adultId: GUARDIAN_ID, label: "Guardian" },
    ]);
    expect(db.snapshot()).toEqual(beforeDiscovery);
    expect(await createCall({ ...baseCreate, requestId: request(22) })).toMatchObject({
      status: "CREATED",
      version: 1,
    });
  });

  it.each(["same", "different"] as const)(
    "keeps recipient availability isolated across families with the %s owner",
    async (ownership) => {
      const ownerId = ownership === "same" ? OWNER_ID : OTHER_ID;
      if (ownership === "same") {
        expect(await issueBetaGrant()).toMatchObject({ status: "active" });
      } else {
        await holdFinalCreditOnSecondProfile();
      }

      const familyId = await db.db.insert("families", {
        ownerUserId: ownerId,
        status: "active",
        regionKey: "local",
        configVersion: 1,
        schemaVersion: 1,
        creationRequestId: "synthetic-other-credit-family",
        origin: "created",
        createdAt: ISSUED_AT,
        updatedAt: ISSUED_AT,
      });
      await db.db.insert("familyMembers", {
        ...membership({ id: "membership-other-credit-owner", adultUserId: ownerId, role: "owner" }),
        familyId,
        createdByUserId: ownerId,
      });
      const guardianMembershipId = await db.db.insert("familyMembers", {
        ...membership({
          id: "membership-other-credit-guardian",
          adultUserId: INVITED_ID,
          role: "guardian",
        }),
        familyId,
        createdByUserId: ownerId,
      });
      const profileId = await db.db.insert("profiles", {
        familyId,
        tenantMigrationVersion: 1,
        ownerUserId: ownerId,
        displayName: "Other child",
        ageBand: "6-8",
        replayAllowedForProfile: true,
        status: "active",
        createdAt: ISSUED_AT,
        updatedAt: ISSUED_AT,
      });
      await db.db.insert("familyProfileAssignments", {
        ...assignment({
          id: "assignment-other-credit-guardian",
          profileId,
          memberId: guardianMembershipId,
        }),
        familyId,
        createdByUserId: ownerId,
      });
      await db.db.insert("consentGrants", {
        ...db.tables.consentGrants[0],
        familyId,
        profileId,
        guardianAdultId: ownerId,
        evidenceRef: "synthetic-other-credit-evidence",
        attemptId: "synthetic-other-credit-attempt",
      });
      const otherOwner = db.bind(ownerId, "sess_OtherCreditOwner");
      await registerDevice(otherOwner);
      await registerDevice(db.bind(INVITED_ID, "sess_OtherCreditGuardian"));

      const discoverOtherFamily = () => read(inbox.recipients, otherOwner, { familyId, profileId });
      const createOtherFamilyCall = () =>
        createCall(
          { familyId, profileId, recipientAdultId: INVITED_ID, requestId: request(23) },
          otherOwner,
        );
      if (ownership === "same") {
        await expect(
          read(inbox.recipients, db.caller, { familyId: FAMILY_ID, profileId: PROFILE_ID }),
        ).resolves.toEqual([{ adultId: GUARDIAN_ID, label: "Guardian" }]);
        await expect(discoverOtherFamily()).rejects.toMatchObject(
          error("call_entitlement_unavailable"),
        );
        await expect(createOtherFamilyCall()).rejects.toMatchObject(
          error("call_entitlement_unavailable"),
        );
        expect(await issueBetaGrant(familyId)).toMatchObject({ status: "active" });
      } else {
        await db.db.insert("entitlements", {
          userId: ownerId,
          active: true,
          remainingAdventureCredits: 1,
        });
        await expect(
          read(inbox.recipients, db.caller, { familyId: FAMILY_ID, profileId: PROFILE_ID }),
        ).rejects.toMatchObject(error("call_entitlement_unavailable"));
      }

      await expect(discoverOtherFamily()).resolves.toEqual([
        { adultId: INVITED_ID, label: "Guardian" },
      ]);
      await expect(createOtherFamilyCall()).resolves.toMatchObject({
        status: "CREATED",
        version: 1,
      });
      const ledger = db.tables.chapterCreditLedger ?? [];
      expect(ledger.filter((entry) => entry.familyId === familyId)).toEqual([]);
      if (ownership === "different") {
        expect(db.tables.chapterCreditAccounts).toMatchObject([
          { ownerUserId: OWNER_ID, reserved: 1 },
        ]);
      }
    },
  );

  it("bounds newest-first terminal reads to previously eligible devices", async () => {
    const ring = await ringing();
    vi.setSystemTime(ring.view.expiresAt);
    await runExpiry(ring.call.callId);
    vi.setSystemTime(ISSUED_AT + 10_000);

    const withoutReceipt = await db.db.insert(
      "callSessions",
      terminalRecord(callerDeviceId, ISSUED_AT + 1),
    );
    const otherDeviceReceipt = await db.db.insert(
      "callSessions",
      terminalRecord(callerDeviceId, ISSUED_AT + 2),
    );
    await db.db.insert("callCommandReceipts", receiptRecord(otherDeviceReceipt, tabletId, 700));

    const eligible: string[] = [];
    for (let index = 0; index < 15; index += 1) {
      const callId = await db.db.insert(
        "callSessions",
        terminalRecord(callerDeviceId, ISSUED_AT + 1_000 + index * 1_000),
      );
      eligible.push(callId);
      await db.db.insert("callCommandReceipts", receiptRecord(callId, phoneId, 100 + index));
    }

    const views = await read(inbox.list, db.recipient, {});
    expect(views).toHaveLength(10);
    expect(views.map((view) => view.callId)).toEqual(eligible.slice(5).reverse());
    expect(views.every((view) => view.status === "CANCELLED")).toBe(true);
    expect(views.map((view) => view.callId)).not.toContain(withoutReceipt);
    expect(views.map((view) => view.callId)).not.toContain(otherDeviceReceipt);
    expect(views.map((view) => view.callId)).not.toContain(ring.call.callId);
  });

  it("rejects every inbox path outside the synthetic call environment", async () => {
    vi.stubEnv("APP_ENV", "production");
    await expect(read(inbox.list, db.recipient, {})).rejects.toMatchObject(
      error("calls_unavailable"),
    );
    await expect(read(inbox.detail, db.recipient, { callId: "any-call" })).rejects.toMatchObject(
      error("calls_unavailable"),
    );
    await expect(
      read(inbox.recipients, db.caller, { familyId: FAMILY_ID, profileId: PROFILE_ID }),
    ).rejects.toMatchObject(error("calls_unavailable"));
    await expect(acknowledge(db.recipient, "any-call", 1, 5)).rejects.toMatchObject(
      error("calls_unavailable"),
    );
    expect(db.tables.callSessions).toEqual([]);
  });
});
