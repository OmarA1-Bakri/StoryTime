import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  ISSUED_AT,
  OWNER_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    action: convex.actionGeneric,
    httpAction: convex.httpActionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

type Handler<Ctx, Args, Result> = { _handler: (ctx: Ctx, args: Args) => Promise<Result> };
type Environment = "development" | "test";
type Device = { deviceId: string; version: number };
type PrivateTarget = { environment: Environment; pushTokenRef: string };
type RegistrationTarget = { environment: Environment; deviceId: string; expectedVersion: number };
type SealedRegistration = {
  pushTokenRef: string;
  destination: { schemaVersion: 1; tokenDigest: string; nonce: string; ciphertext: string };
};
type Destination = { environment: Environment; token: string };
type ReadCurrent = {
  deviceId: Device["deviceId"];
  destination: SealedRegistration["destination"];
} | null;
type InternalActionContext = {
  runQuery: (ref: FunctionReference<"query">, args: PrivateTarget) => Promise<ReadCurrent>;
};

const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const registration = await vi.importActual<{
  commit: Handler<TestContext, RegistrationTarget & { sealed: SealedRegistration }, Device>;
  readCurrent: Handler<TestContext, PrivateTarget, ReadCurrent>;
  resolve: Handler<InternalActionContext, PrivateTarget, Destination | null>;
  compareClear: Handler<TestContext, PrivateTarget, boolean>;
}>("../../../convex/callPushRegistration");
const { sealRegistration } = await vi.importActual<{
  sealRegistration: (target: RegistrationTarget, token: string) => Promise<SealedRegistration>;
}>("../../../convex/lib/callPushRegistration");
const devices = await vi.importActual<{
  register: Handler<TestContext, { environment: Environment; platform: "ios" }, Device>;
  revoke: Handler<TestContext, RegistrationTarget, Device>;
}>("../../../convex/devices");

const prefix = "/internal/call-notification/";
const operations = ["resolve", "compare-clear"] as const;
type Operation = (typeof operations)[number];
const secret = "synthetic-call-push-http-worker-secret";
const otherSecret = "synthetic-chapter-retention-secret";
const tokenA = "ExpoPushToken[synthetic_http_destination_a]";
const tokenB = "ExponentPushToken[synthetic_http_destination_b]";
const unknownRef = `pushref_${"0".repeat(32)}`;
const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json" };

let fixture: ReturnType<typeof createInvitationFixture>;
let owner: TestContext;
const runQuery = (ref: FunctionReference<"query">, args: PrivateTarget) => {
  if (getFunctionName(ref) !== "callPushRegistration:readCurrent") {
    throw new Error("Unexpected internal query");
  }
  return registration.readCurrent._handler(fixture.asAdult(null), args);
};
const runAction = vi.fn((ref: FunctionReference<"action">, args: PrivateTarget) => {
  if (getFunctionName(ref) !== "callPushRegistration:resolve") {
    throw new Error("Unexpected internal action");
  }
  return registration.resolve._handler({ runQuery }, args);
});
const runMutation = vi.fn((ref: FunctionReference<"mutation">, args: PrivateTarget) => {
  if (getFunctionName(ref) !== "callPushRegistration:compareClear") {
    throw new Error("Unexpected internal mutation");
  }
  return fixture.runMutation(() => registration.compareClear._handler(fixture.asAdult(null), args));
});

async function save(token: string, environment: Environment, existing?: Device) {
  const device =
    existing ??
    (await fixture.runMutation(() =>
      devices.register._handler(owner, { environment, platform: "ios" }),
    ));
  const target = { deviceId: device.deviceId, expectedVersion: device.version, environment };
  const sealed = await sealRegistration(target, token);
  const updated = await fixture.runMutation(() =>
    registration.commit._handler(owner, { ...target, sealed }),
  );
  return { device: updated, target: { environment, pushTokenRef: sealed.pushTokenRef } };
}

function postRaw(operation: Operation, body: BodyInit, requestHeaders: HeadersInit = headers) {
  const path = prefix + operation;
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing registered POST route ${path}`);
  type HttpAction = Handler<
    { runAction: typeof runAction; runMutation: typeof runMutation },
    Request,
    Response
  >;
  return (match[0] as unknown as HttpAction)._handler(
    { runAction, runMutation },
    new Request(`https://synthetic.convex.site${path}`, {
      method: "POST",
      headers: requestHeaders,
      body,
    }),
  );
}

function post(operation: Operation, body: object) {
  return postRaw(operation, JSON.stringify(body));
}

async function readJson(response: Response, status = 200): Promise<unknown> {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
  return response.json();
}

async function expectDestination(target: PrivateTarget, token: string) {
  const result = (await readJson(await post("resolve", target))) as Destination | null;
  // Assert on a boolean so failures cannot print destination data.
  expect(
    result?.environment === target.environment &&
      result.token === token &&
      Object.keys(result).length === 2,
  ).toBe(true);
}

async function expectDenied(response: Response, status: number, error: string) {
  const result = await readJson(response, status);
  expect(JSON.stringify(result) === JSON.stringify({ ok: false, error })).toBe(true);
  expect(runAction).not.toHaveBeenCalled();
  expect(runMutation).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CALL_NOTIFICATION_WORKER_SECRET", secret);
  vi.stubEnv("CHAPTER_RETENTION_WORKER_SECRET", otherSecret);
  vi.stubEnv("CALL_PUSH_REGISTRATION_KEY", "5a".repeat(32));
  fixture = createInvitationFixture({ trustedDevices: [], childModeLocks: [] });
  owner = fixture.asAdult(OWNER_ID, {
    issuer: "https://synthetic.clerk.example",
    sid: "sess_Owner1",
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each(["test", "development"] as const)(
  "resolves and conditionally clears a sealed registration in %s",
  async (environment) => {
    vi.stubEnv("APP_ENV", environment);
    const { device, target } = await save(tokenA, environment);
    const row = fixture.tables.trustedDevices[0];
    expect(Object.hasOwn(row, "callPushDestination")).toBe(true);
    expect(JSON.stringify(row).includes(tokenA)).toBe(false);

    await expectDestination(target, tokenA);
    expect(runMutation).not.toHaveBeenCalled();
    expect(await readJson(await post("compare-clear", target))).toBe(true);
    expect(await readJson(await post("resolve", target))).toBeNull();
    expect(await readJson(await post("compare-clear", target))).toBe(false);
    expect(row.version).toBe(device.version + 1);
    expect(Object.hasOwn(row, "callPushDestination")).toBe(false);
  },
);

it("keeps a rotated destination when an old unregistration arrives", async () => {
  const previous = await save(tokenA, "test");
  const current = await save(tokenB, "test", previous.device);

  expect(await readJson(await post("resolve", previous.target))).toBeNull();
  expect(await readJson(await post("compare-clear", previous.target))).toBe(false);
  expect(fixture.tables.trustedDevices[0].version).toBe(current.device.version);
  await expectDestination(current.target, tokenB);
});

it("returns null and false after the device is revoked", async () => {
  const { device, target } = await save(tokenA, "test");
  await fixture.runMutation(() =>
    devices.revoke._handler(owner, {
      environment: "test",
      deviceId: device.deviceId,
      expectedVersion: device.version,
    }),
  );
  expect(await readJson(await post("resolve", target))).toBeNull();
  expect(await readJson(await post("compare-clear", target))).toBe(false);
});

it("rejects mismatched environments and keeps an identically supplied foreign reference isolated", async () => {
  const { target } = await save(tokenA, "test");
  const foreign = { ...target, environment: "development" };
  for (const operation of operations) {
    await expectDenied(await post(operation, foreign), 400, "invalid_command");
  }

  vi.stubEnv("APP_ENV", "development");
  expect(await readJson(await post("resolve", foreign))).toBeNull();
  expect(await readJson(await post("compare-clear", foreign))).toBe(false);
  vi.stubEnv("APP_ENV", "test");
  await expectDestination(target, tokenA);
});

it.each(operations)("requires the dedicated credential for %s", async (operation) => {
  const body = JSON.stringify({ environment: "test", pushTokenRef: unknownRef });
  for (const authorization of ["", `Bearer ${otherSecret}`, `Basic ${secret}`]) {
    await expectDenied(
      await postRaw(operation, body, { ...headers, authorization }),
      401,
      "unauthorized",
    );
  }
  vi.stubEnv("CALL_NOTIFICATION_WORKER_SECRET", undefined);
  await expectDenied(await postRaw(operation, body), 401, "unauthorized");
});

it.each(operations)("hides %s outside development and test", async (operation) => {
  for (const environment of ["production", "preview", undefined]) {
    vi.stubEnv("APP_ENV", environment);
    await expectDenied(
      await post(operation, { environment: "test", pushTokenRef: unknownRef }),
      404,
      "not_found",
    );
  }
});

it.each(operations)("validates the JSON command and both byte bounds for %s", async (operation) => {
  const valid = { environment: "test", pushTokenRef: unknownRef };
  for (const body of [
    JSON.stringify({ ...valid, token: tokenA }),
    JSON.stringify({ ...valid, pushTokenRef: `pushref_${"A".repeat(32)}` }),
    JSON.stringify({ ...valid, pushTokenRef: `${unknownRef}\n` }),
    JSON.stringify({ environment: "test" }),
    JSON.stringify({ pushTokenRef: unknownRef }),
    "{",
  ]) {
    await expectDenied(await postRaw(operation, body), 400, "invalid_command");
  }
  await expectDenied(
    await postRaw(operation, JSON.stringify(valid), { ...headers, "content-type": "text/plain" }),
    400,
    "invalid_command",
  );
  await expectDenied(
    await postRaw(operation, JSON.stringify(valid), { ...headers, "content-length": "16385" }),
    413,
    "payload_too_large",
  );
  await expectDenied(await postRaw(operation, " ".repeat(16_385)), 413, "payload_too_large");
});

it("returns only a redacted error on decryption and clear failures", async () => {
  const { target } = await save(tokenA, "test");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    vi.stubEnv("CALL_PUSH_REGISTRATION_KEY", undefined);
    runMutation.mockRejectedValueOnce(new Error(JSON.stringify({ target, tokenA, secret })));
    const expected = JSON.stringify({ ok: false, error: "worker_operation_unavailable" });
    for (const operation of operations) {
      const body = await readJson(await post(operation, target), 503);
      expect(JSON.stringify(body) === expected).toBe(true);
    }
    expect(log.mock.calls.length + warn.mock.calls.length + error.mock.calls.length).toBe(0);
  } finally {
    log.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  }
  vi.stubEnv("CALL_PUSH_REGISTRATION_KEY", "5a".repeat(32));
  await expectDestination(target, tokenA);
});
