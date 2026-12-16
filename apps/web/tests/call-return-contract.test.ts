import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseCallSummary,
  parseRegisteredDevice,
} from "../../../apps/mobile/src/lib/foregroundCalls";
import { callStatuses, callSummarySchema, deviceSummarySchema } from "../app/app/calls/model";
import { createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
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
type CreateArgs = {
  familyId: string;
  profileId: string;
  recipientAdultId: string;
  requestId: string;
};
type Delivery = Command & { intentId: string; deviceIds: string[] };
type Platform = "web" | "ios" | "android";
type CallSummary = {
  callId: string;
  chapterId: string;
  expiresAt: number;
  status: string;
  version: number;
  authorityRevision: number;
};
type DeviceSummary = {
  deviceId: string;
  platform: Platform;
  status: "active" | "revoked";
  version: number;
  hasPushReference: boolean;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
};
type PaginationResult = {
  page: DeviceSummary[];
  isDone: boolean;
  continueCursor: string;
  splitCursor?: string | null;
  pageStatus?: "SplitRecommended" | "SplitRequired" | null;
};
type Handler<Args, Output> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Output>;
  exportArgs: () => string;
  exportReturns?: () => string;
  isPublic?: boolean;
  isInternal?: boolean;
};

const calls = await vi.importActual<{
  create: Handler<CreateArgs, CallSummary>;
  beginNotification: Handler<Command, CallSummary>;
  recordDelivery: Handler<Delivery, CallSummary>;
  accept: Handler<Command, CallSummary>;
  decline: Handler<Command, CallSummary>;
  cancel: Handler<Command, CallSummary>;
  expire: Handler<Command, CallSummary>;
  fail: Handler<Command, CallSummary>;
}>("../../../convex/calls");

const devices = await vi.importActual<{
  current: Handler<{ environment: "test" }, DeviceSummary | null> & { isQuery: boolean };
  register: Handler<{ environment: "test"; platform: Platform }, DeviceSummary>;
  list: Handler<
    { environment: "test"; paginationOpts: { cursor: string | null; numItems: number } },
    PaginationResult
  >;
  markSeen: Handler<{ environment: "test"; expectedVersion: number }, DeviceSummary>;
  revoke: Handler<
    { environment: "test"; deviceId: string; expectedVersion: number },
    DeviceSummary
  >;
  setPushReference: Handler<
    { environment: "test"; deviceId: string; expectedVersion: number; pushTokenRef: string | null },
    DeviceSummary
  >;
}>("../../../convex/devices");

type ValidatorField = { fieldType: ValidatorSchema; optional: boolean };
type ValidatorSchema =
  | { type: "object"; value: Record<string, ValidatorField> }
  | { type: "array"; value: ValidatorSchema }
  | { type: "union"; value: ValidatorSchema[] }
  | { type: "literal"; value: string | number | boolean }
  | { type: "id"; tableName: string }
  | { type: "null" | "number" | "string" | "boolean" };

const callSummaryKeys = [
  "authorityRevision",
  "callId",
  "chapterId",
  "expiresAt",
  "status",
  "version",
].sort();
const deviceSummaryKeys = [
  "createdAt",
  "deviceId",
  "hasPushReference",
  "lastSeenAt",
  "platform",
  "revokedAt",
  "status",
  "version",
].sort();
const callHandlers = [
  calls.create,
  calls.accept,
  calls.decline,
  calls.cancel,
  calls.beginNotification,
  calls.recordDelivery,
  calls.expire,
  calls.fail,
];
const deviceSummaryHandlers = [
  devices.register,
  devices.markSeen,
  devices.revoke,
  devices.setPushReference,
];
const request = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pushRef = `pushref_${"a".repeat(32)}`;
const baseCreate: CreateArgs = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  recipientAdultId: GUARDIAN_ID,
  requestId: request(1),
};

let db: ReturnType<typeof createCallFixture>;
let tablet: TestContext;
let callerDevice: DeviceSummary;
let phoneId: string;

function invoke<Args, Output>(handler: Handler<Args, Output>, ctx: TestContext, args: Args) {
  return db.runMutation(() => handler._handler(ctx, args));
}

function registerDevice(ctx: TestContext, platform: Platform) {
  return invoke(devices.register, ctx, { environment: "test", platform });
}

function create(args: CreateArgs = baseCreate, ctx: TestContext = db.caller) {
  return invoke(calls.create, ctx, args);
}

function internal<Args>(handler: Handler<Args, CallSummary>, args: Args) {
  return invoke(handler, db.asAdult(null), args);
}

function command(call: { callId: string; version: number }, n: number): Command {
  return { callId: call.callId, expectedVersion: call.version, requestId: request(n) };
}

function intentIdFor(callId: string) {
  const intent = db.tables.callNotificationIntents.find((row) => row.callId === callId);
  if (!intent) throw new Error(`missing notification intent for ${callId}`);
  return intent._id;
}

async function notifying(createRequestId: number) {
  const initial = await create({ ...baseCreate, requestId: request(createRequestId) });
  const delivered = await internal(calls.beginNotification, command(initial, createRequestId + 1));
  return { initial, delivered };
}

async function ringing(createRequestId: number) {
  const { initial, delivered } = await notifying(createRequestId);
  const ring = await internal(calls.recordDelivery, {
    ...command(delivered, createRequestId + 2),
    intentId: intentIdFor(initial.callId),
    deviceIds: [phoneId],
  });
  return { initial, delivered, ring };
}

function schema(handler: { exportReturns?: () => string }): ValidatorSchema {
  const json = handler.exportReturns?.();
  if (!json) throw new Error("handler does not declare a return validator");
  return JSON.parse(json) as ValidatorSchema;
}

function objectFields(validator: ValidatorSchema) {
  if (validator.type !== "object") {
    throw new Error(`expected an object validator, received ${validator.type}`);
  }
  return validator.value;
}

function arrayItem(validator: ValidatorSchema) {
  if (validator.type !== "array") {
    throw new Error(`expected an array validator, received ${validator.type}`);
  }
  return validator.value;
}

function literalValues(validator: ValidatorSchema): (string | number | boolean)[] {
  if (validator.type === "literal") return [validator.value];
  if (validator.type !== "union") {
    throw new Error(`expected a literal union, received ${validator.type}`);
  }
  return validator.value.flatMap(literalValues);
}

/**
 * Mirrors Convex return validation locally: declared fields only, required fields present, unions
 * matched exactly. The temporary calls40 check only proved the handler outputs by hand; this keeps
 * the exported validators and the actual handler values coupled in the permanent suite.
 */
function validatorErrors(value: unknown, validator: ValidatorSchema, path = "value"): string[] {
  switch (validator.type) {
    case "null":
      return value === null ? [] : [`${path}: expected null`];
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? []
        : [`${path}: expected number`];
    case "string":
      return typeof value === "string" ? [] : [`${path}: expected string`];
    case "boolean":
      return typeof value === "boolean" ? [] : [`${path}: expected boolean`];
    case "literal":
      return Object.is(value, validator.value)
        ? []
        : [`${path}: expected literal ${JSON.stringify(validator.value)}`];
    case "id":
      return typeof value === "string" && value.length > 0
        ? []
        : [`${path}: expected ${validator.tableName} id`];
    case "array":
      if (!Array.isArray(value)) return [`${path}: expected array`];
      return value.flatMap((item, index) =>
        validatorErrors(item, validator.value, `${path}[${index}]`),
      );
    case "union": {
      const attempts = validator.value.map((variant) => validatorErrors(value, variant, path));
      return attempts.some((errors) => errors.length === 0)
        ? []
        : [`${path}: no union variant matched ${JSON.stringify(value)}`];
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return [`${path}: expected object`];
      }
      const record = value as Record<string, unknown>;
      const errors: string[] = [];
      for (const [field, declared] of Object.entries(validator.value)) {
        if (!Object.hasOwn(record, field)) {
          if (!declared.optional) errors.push(`${path}.${field}: missing required field`);
          continue;
        }
        errors.push(...validatorErrors(record[field], declared.fieldType, `${path}.${field}`));
      }
      for (const field of Object.keys(record)) {
        if (!Object.hasOwn(validator.value, field)) {
          errors.push(`${path}.${field}: field is not declared by the return validator`);
        }
      }
      return errors;
    }
    default:
      return [`${path}: unsupported validator ${JSON.stringify(validator)}`];
  }
}

function expectStrictReturns(handler: { exportReturns?: () => string }, output: unknown) {
  expect(validatorErrors(output, schema(handler))).toEqual([]);
}

function expectDeviceOutput(validator: ValidatorSchema, output: DeviceSummary) {
  expect(validatorErrors(output, validator)).toEqual([]);
  expect(Object.keys(output).sort()).toEqual(deviceSummaryKeys);
  expect(deviceSummarySchema.parse(output)).toEqual(output);
  expect(parseRegisteredDevice(output)).toEqual({
    deviceId: output.deviceId,
    platform: output.platform,
    status: output.status,
    version: output.version,
  });
  expect(JSON.stringify(output)).not.toMatch(/sess_|pushref_|sessionBindingHash|adultUserId/);
}

function expectDeviceSummary(handler: { exportReturns?: () => string }, output: DeviceSummary) {
  expectDeviceOutput(schema(handler), output);
}

function expectCallSummary(handler: { exportReturns?: () => string }, output: CallSummary) {
  expectStrictReturns(handler, output);
  expect(Object.keys(output).sort()).toEqual(callSummaryKeys);
  expect(callSummarySchema.parse(output)).toEqual(output);
  expect(parseCallSummary(output)).toEqual({ callId: output.callId });
  expect(JSON.stringify(output)).not.toMatch(
    /sess_|pushref_|sessionBindingHash|consentGrantId|consentGrantVersion/,
  );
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
  tablet = db.bind(GUARDIAN_ID, "sess_Tablet");
  callerDevice = await registerDevice(db.caller, "web");
  phoneId = (await registerDevice(db.recipient, "ios")).deviceId;
  await registerDevice(tablet, "ios");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("strict call and device return contracts", () => {
  it("pins the call and device exports and their strict return validators", () => {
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
    expect(Object.keys(devices).sort()).toEqual([
      "current",
      "list",
      "markSeen",
      "register",
      "revoke",
      "setPushReference",
    ]);
    for (const handler of [calls.accept, calls.decline, calls.cancel, calls.create]) {
      expect(handler.isPublic).toBe(true);
    }
    for (const handler of [
      calls.beginNotification,
      calls.recordDelivery,
      calls.expire,
      calls.fail,
    ]) {
      expect(handler.isInternal).toBe(true);
    }
    for (const handler of [
      devices.current,
      devices.register,
      devices.list,
      devices.markSeen,
      devices.revoke,
    ]) {
      expect(handler.isPublic).toBe(true);
    }
    expect(devices.current.isQuery).toBe(true);
    expect(devices.setPushReference.isInternal).toBe(true);

    for (const handler of callHandlers) {
      const fields = objectFields(schema(handler));
      expect(Object.keys(fields).sort()).toEqual(callSummaryKeys);
      expect(Object.values(fields).every((field) => field.optional === false)).toBe(true);
      expect(JSON.stringify(schema(handler))).not.toContain('"type":"any"');
    }
    const callFields = objectFields(schema(calls.create));
    expect(callFields.callId.fieldType).toEqual({
      type: "id",
      tableName: "callSessions",
    });
    expect(callFields.chapterId.fieldType).toEqual({ type: "id", tableName: "chapters" });
    expect(literalValues(callFields.status.fieldType).sort()).toEqual([...callStatuses].sort());
    for (const field of ["expiresAt", "version", "authorityRevision"]) {
      expect(callFields[field]?.fieldType).toEqual({ type: "number" });
    }

    for (const handler of deviceSummaryHandlers) {
      const fields = objectFields(schema(handler));
      expect(Object.keys(fields).sort()).toEqual(deviceSummaryKeys);
      expect(Object.values(fields).every((field) => field.optional === false)).toBe(true);
      expect(JSON.stringify(schema(handler))).not.toContain('"type":"any"');
    }
    const deviceFields = objectFields(schema(devices.register));
    expect(deviceFields.deviceId.fieldType).toEqual({
      type: "id",
      tableName: "trustedDevices",
    });
    expect(literalValues(deviceFields.platform.fieldType).sort()).toEqual([
      "android",
      "ios",
      "web",
    ]);
    expect(literalValues(deviceFields.status.fieldType).sort()).toEqual(["active", "revoked"]);
    expect(deviceFields.revokedAt.fieldType).toEqual({
      type: "union",
      value: [{ type: "number" }, { type: "null" }],
    });
    expect(deviceFields.hasPushReference.fieldType).toEqual({ type: "boolean" });
    for (const field of ["version", "createdAt", "lastSeenAt"]) {
      expect(deviceFields[field]?.fieldType).toEqual({ type: "number" });
    }
    expect(schema(devices.current)).toEqual({
      type: "union",
      value: [schema(devices.register), { type: "null" }],
    });

    const listFields = objectFields(schema(devices.list));
    expect(Object.keys(listFields).sort()).toEqual([
      "continueCursor",
      "isDone",
      "page",
      "pageStatus",
      "splitCursor",
    ]);
    expect(listFields.splitCursor?.optional).toBe(true);
    expect(listFields.pageStatus?.optional).toBe(true);
    for (const field of ["continueCursor", "isDone", "page"]) {
      expect(listFields[field]?.optional).toBe(false);
    }
    expect(Object.keys(objectFields(arrayItem(listFields.page.fieldType))).sort()).toEqual(
      deviceSummaryKeys,
    );
    expect(JSON.stringify(schema(devices.list))).not.toContain('"type":"any"');
  });

  it("returns a redacted current-device summary or null for an unregistered session", async () => {
    const args = { environment: "test" as const };
    const current = await invoke(devices.current, db.caller, args);
    expect(current).toEqual(callerDevice);
    expectDeviceSummary(devices.current, current!);

    const unregistered = db.bind(OWNER_ID, "sess_OwnerUnregistered");
    const missing = await invoke(devices.current, unregistered, args);
    expect(missing).toBeNull();
    expectStrictReturns(devices.current, missing);
  });

  it("returns exact registration summaries for first, duplicate and newly bound devices", async () => {
    expectDeviceSummary(devices.register, callerDevice);
    expect(callerDevice).toMatchObject({
      platform: "web",
      status: "active",
      version: 1,
      hasPushReference: false,
      revokedAt: null,
    });
    expect(callerDevice.lastSeenAt).toBe(ISSUED_AT);

    vi.setSystemTime(ISSUED_AT + 1_000);
    expect(await registerDevice(db.caller, "web")).toEqual(callerDevice);

    const android = db.bind(OWNER_ID, "sess_OwnerAndroid");
    const second = await registerDevice(android, "android");
    expectDeviceSummary(devices.register, second);
    expect(second).toMatchObject({
      platform: "android",
      status: "active",
      version: 1,
      hasPushReference: false,
      revokedAt: null,
    });
    expect(second.deviceId).not.toBe(callerDevice.deviceId);
    expect(await registerDevice(android, "android")).toEqual(second);

    const seen = await invoke(devices.markSeen, db.caller, {
      environment: "test",
      expectedVersion: 1,
    });
    expect(seen).toEqual({ ...callerDevice, version: 2, lastSeenAt: ISSUED_AT + 1_000 });
    expectDeviceSummary(devices.markSeen, seen);
    expect(
      await invoke(devices.markSeen, db.caller, { environment: "test", expectedVersion: 1 }),
    ).toEqual(seen);
  });

  it("keeps push-reference and revocation differences inside the exact device summary", async () => {
    const manager = db.bind(OWNER_ID, "sess_OwnerManager");
    const managerDevice = await registerDevice(manager, "android");
    const target = { environment: "test" as const, deviceId: callerDevice.deviceId };

    const added = await invoke(devices.setPushReference, db.caller, {
      ...target,
      expectedVersion: 1,
      pushTokenRef: pushRef,
    });
    expect(added).toEqual({ ...callerDevice, version: 2, hasPushReference: true });
    expectDeviceSummary(devices.setPushReference, added);
    expect(JSON.stringify(added)).not.toContain(pushRef);
    expect(
      await invoke(devices.setPushReference, db.caller, {
        ...target,
        expectedVersion: 1,
        pushTokenRef: pushRef,
      }),
    ).toEqual(added);

    const removed = await invoke(devices.setPushReference, db.caller, {
      ...target,
      expectedVersion: 2,
      pushTokenRef: null,
    });
    expect(removed).toEqual({ ...callerDevice, version: 3, hasPushReference: false });
    expectDeviceSummary(devices.setPushReference, removed);

    vi.setSystemTime(ISSUED_AT + 2_000);
    const revokeArgs = { ...target, expectedVersion: 3 };
    const revoked = await invoke(devices.revoke, manager, revokeArgs);
    expect(revoked).toEqual({
      ...callerDevice,
      status: "revoked",
      version: 4,
      revokedAt: ISSUED_AT + 2_000,
    });
    expectDeviceSummary(devices.revoke, revoked);
    expect(await invoke(devices.revoke, manager, revokeArgs)).toEqual(revoked);

    await expect(registerDevice(db.caller, "web")).rejects.toMatchObject({
      data: { code: "device_revoked" },
    });
    await expect(
      invoke(devices.setPushReference, db.caller, {
        ...target,
        expectedVersion: 4,
        pushTokenRef: pushRef,
      }),
    ).rejects.toMatchObject({ data: { code: "device_revoked" } });

    const listed = await devices.list._handler(manager, {
      environment: "test",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    const listFields = objectFields(schema(devices.list));
    const pageItem = arrayItem(listFields.page.fieldType);
    expect(validatorErrors(listed, schema(devices.list))).toEqual([]);
    expect(Object.keys(listed).sort()).toEqual(["continueCursor", "isDone", "page"]);
    expect(listed.page).toHaveLength(2);
    expect(listed.page.map((device) => device.deviceId).sort()).toEqual(
      [callerDevice.deviceId, managerDevice.deviceId].sort(),
    );
    for (const device of listed.page) expectDeviceOutput(pageItem, device);
    expect(JSON.stringify(listed)).not.toContain(pushRef);
  });

  it("returns exact creation summaries for the first request and its duplicate", async () => {
    const first = await create();
    expectCallSummary(calls.create, first);
    expect(first).toMatchObject({ status: "CREATED", version: 1, authorityRevision: 1 });
    expect(first.expiresAt).toBe(ISSUED_AT + 60_000);

    const beforeDuplicate = db.snapshot();
    expect(await create()).toEqual(first);
    expect(db.snapshot()).toEqual(beforeDuplicate);
    expect(db.tables.callSessions).toHaveLength(1);
    expect(db.tables.chapters).toHaveLength(1);

    await expect(create(baseCreate, db.asAdult(OWNER_ID))).rejects.toMatchObject({
      data: { code: "call_device_unavailable" },
    });
    await expect(create({ ...baseCreate, familyId: "another-family" })).rejects.toMatchObject({
      data: { code: "call_access_denied" },
    });
    await expect(create({ ...baseCreate, profileId: SECOND_PROFILE_ID })).rejects.toMatchObject({
      data: { code: "call_request_conflict" },
    });
    expect(db.tables.callSessions).toHaveLength(1);
  });

  it("returns exact first and duplicate summaries for accept, decline and cancel", async () => {
    const { initial, delivered, ring } = await ringing(1);
    expectCallSummary(calls.create, initial);
    expectCallSummary(calls.beginNotification, delivered);
    expectCallSummary(calls.recordDelivery, ring);
    expect(delivered).toMatchObject({ status: "NOTIFYING", version: 2, authorityRevision: 1 });
    expect(ring).toMatchObject({ status: "RINGING", version: 3, authorityRevision: 1 });

    expect(await create({ ...baseCreate, requestId: request(1) })).toEqual(initial);
    expect(await internal(calls.beginNotification, command(initial, 2))).toEqual(delivered);
    expect(
      await internal(calls.recordDelivery, {
        ...command(delivered, 3),
        intentId: intentIdFor(initial.callId),
        deviceIds: [phoneId],
      }),
    ).toEqual(ring);

    const acceptArgs = command(ring, 4);
    const accepted = await invoke(calls.accept, db.recipient, acceptArgs);
    expectCallSummary(calls.accept, accepted);
    expect(accepted).toMatchObject({ status: "ACCEPTED", version: 4, authorityRevision: 2 });
    expect(await invoke(calls.accept, db.recipient, acceptArgs)).toEqual(accepted);

    const cancelArgs = command(accepted, 5);
    const cancelled = await invoke(calls.cancel, db.caller, cancelArgs);
    expectCallSummary(calls.cancel, cancelled);
    expect(cancelled).toMatchObject({ status: "CANCELLED", version: 5, authorityRevision: 3 });
    expect(await invoke(calls.cancel, db.caller, cancelArgs)).toEqual(cancelled);
    expect(await create({ ...baseCreate, requestId: request(1) })).toEqual(initial);

    const declinedFlow = await ringing(6);
    const declineArgs = command(declinedFlow.ring, 9);
    const declined = await invoke(calls.decline, db.recipient, declineArgs);
    expectCallSummary(calls.decline, declined);
    expect(declined).toMatchObject({ status: "DECLINED", version: 4, authorityRevision: 2 });
    expect(await invoke(calls.decline, db.recipient, declineArgs)).toEqual(declined);
  });

  it("returns exact terminal summaries for failure, missed expiry and undelivered expiry", async () => {
    const initial = await create({ ...baseCreate, requestId: request(1) });
    const failArgs = command(initial, 2);
    const failed = await internal(calls.fail, failArgs);
    expectCallSummary(calls.fail, failed);
    expect(failed).toMatchObject({ status: "FAILED", version: 2, authorityRevision: 2 });
    expect(await internal(calls.fail, failArgs)).toEqual(failed);

    const missedFlow = await ringing(3);
    vi.setSystemTime(missedFlow.ring.expiresAt);
    const missedArgs = command(missedFlow.ring, 6);
    const missed = await internal(calls.expire, missedArgs);
    expectCallSummary(calls.expire, missed);
    expect(missed).toMatchObject({ status: "MISSED", version: 4, authorityRevision: 2 });
    expect(await internal(calls.expire, missedArgs)).toEqual(missed);

    const expiredFlow = await notifying(7);
    vi.setSystemTime(expiredFlow.delivered.expiresAt);
    const expiredArgs = command(expiredFlow.delivered, 9);
    const expired = await internal(calls.expire, expiredArgs);
    expectCallSummary(calls.expire, expired);
    expect(expired).toMatchObject({ status: "EXPIRED", version: 3, authorityRevision: 2 });
    expect(await internal(calls.expire, expiredArgs)).toEqual(expired);
  });
});
