import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./_generated/server", async () => {
  const { httpActionGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { httpAction: httpActionGeneric };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const secret = "synthetic-call-receipt-worker-secret";
const otherSecret = "synthetic-chapter-retention-secret";
const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
const ticketId = "abcdef01-2345-6789-abcd-ef0123456789";
const pushTokenRef = `pushref_${"a".repeat(32)}`;
const fence = { receiptId: "receipt1", version: 2, workerId: "receipt-worker" };
const commands = {
  persist: {
    jobId: "job1",
    pushTokenRef,
    dispatchKey: "call-dispatch:job1",
    ticketId,
    expiresAt: 1_800_000_000_000,
  },
  "list-due": {},
  claim: fence,
  finish: { ...fence, outcome: "unregistered" },
};
type Operation = keyof typeof commands;
const operations = ["persist", "list-due", "claim", "finish"] as const;
const runQuery = vi.fn<(ref: FunctionReference<"query">, args: object) => Promise<unknown>>();
const runMutation = vi.fn<(ref: FunctionReference<"mutation">, args: object) => Promise<unknown>>();

function postRaw(operation: Operation, body: BodyInit, requestHeaders: HeadersInit = headers) {
  const path = `/internal/call-receipt/${operation}`;
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing registered POST route ${path}`);
  const handler = match[0] as unknown as {
    _handler: (
      ctx: { runQuery: typeof runQuery; runMutation: typeof runMutation },
      request: Request,
    ) => Promise<Response>;
  };
  return handler._handler(
    { runQuery, runMutation },
    new Request(`https://synthetic.convex.site${path}`, {
      method: "POST",
      headers: requestHeaders,
      body,
    }),
  );
}

function post(operation: Operation, overrides: object = {}) {
  return postRaw(
    operation,
    JSON.stringify({ environment: "test", ...commands[operation], ...overrides }),
  );
}

async function readJson(response: Response, status: number): Promise<unknown> {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
  return response.json();
}

async function expectError(response: Response, status: number, error: string) {
  const result = await readJson(response, status);
  expect(JSON.stringify(result) === JSON.stringify({ ok: false, error })).toBe(true);
}

function expectNoDispatch() {
  expect(runQuery.mock.calls.length + runMutation.mock.calls.length).toBe(0);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CALL_NOTIFICATION_WORKER_SECRET", secret);
  vi.stubEnv("CHAPTER_RETENTION_WORKER_SECRET", otherSecret);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each(operations)("registers %s as an exact POST route", (operation) => {
  const path = `/internal/call-receipt/${operation}`;
  expect(Boolean(http.lookup(path, "POST"))).toBe(true);
  for (const method of ["GET", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) {
    expect(http.lookup(path, method)).toBeNull();
  }
  expect(http.lookup(`${path}/extra`, "POST")).toBeNull();
});

it.each(["test", "development"] as const)(
  "forwards all four commands in %s",
  async (environment) => {
    vi.stubEnv("APP_ENV", environment);
    const due = [{ receiptId: fence.receiptId, version: fence.version }];
    const lease = {
      ...fence,
      version: fence.version + 1,
      leaseExpiresAt: 1_800_000_900_000,
      ticketId,
    };
    runQuery.mockResolvedValueOnce(due);
    runMutation
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(lease)
      .mockResolvedValueOnce(null);
    const results = [null, due, lease, null];
    for (const [index, operation] of operations.entries()) {
      const result = await readJson(await post(operation, { environment }), 200);
      expect(JSON.stringify(result) === JSON.stringify(results[index])).toBe(true);
    }

    expect(runQuery.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual([
      "callNotificationReceipts:listDue",
    ]);
    expect(runMutation.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual([
      "callNotificationReceipts:persist",
      "callNotificationReceipts:claim",
      "callNotificationReceipts:finish",
    ]);
    const forwarded = [
      runMutation.mock.calls[0][1],
      runQuery.mock.calls[0][1],
      runMutation.mock.calls[1][1],
      runMutation.mock.calls[2][1],
    ];
    for (const [index, operation] of operations.entries()) {
      const expected = { environment, ...commands[operation] };
      expect(Object.keys(forwarded[index]).sort()).toEqual(Object.keys(expected).sort());
      expect(
        Object.entries(expected).every(
          ([key, value]) => Reflect.get(forwarded[index], key) === value,
        ),
      ).toBe(true);
    }
  },
);

it("returns an empty due list and a null claim unchanged", async () => {
  runQuery.mockResolvedValueOnce([]);
  runMutation.mockResolvedValueOnce(null);
  expect(await readJson(await post("list-due"), 200)).toEqual([]);
  expect(await readJson(await post("claim"), 200)).toBeNull();
});

it.each(operations)("requires the dedicated worker credential for %s", async (operation) => {
  const body = JSON.stringify({ environment: "test", ...commands[operation] });
  for (const authorization of ["", `Bearer ${otherSecret}`, `Basic ${secret}`]) {
    await expectError(
      await postRaw(operation, body, { ...headers, authorization }),
      401,
      "unauthorized",
    );
  }
  vi.stubEnv("CALL_NOTIFICATION_WORKER_SECRET", undefined);
  await expectError(await postRaw(operation, body), 401, "unauthorized");
  expectNoDispatch();
});

it.each(operations)(
  "rejects wrong deployment and command environments for %s",
  async (operation) => {
    for (const environment of ["production", "preview", undefined]) {
      vi.stubEnv("APP_ENV", environment);
      await expectError(await post(operation), 404, "not_found");
    }
    vi.stubEnv("APP_ENV", "test");
    for (const environment of ["production", "development", undefined]) {
      await expectError(await post(operation, { environment }), 400, "invalid_command");
    }
    expectNoDispatch();
  },
);

it.each(operations)("rejects malformed and oversized JSON for %s", async (operation) => {
  const body = JSON.stringify({ environment: "test", ...commands[operation] });
  await expectError(await postRaw(operation, "{"), 400, "invalid_command");
  await expectError(await post(operation, { extra: true }), 400, "invalid_command");
  await expectError(
    await postRaw(operation, body, { ...headers, "content-type": "text/plain" }),
    400,
    "invalid_command",
  );
  await expectError(
    await postRaw(operation, body, { ...headers, "content-length": "16385" }),
    413,
    "payload_too_large",
  );
  await expectError(await postRaw(operation, " ".repeat(16_385)), 413, "payload_too_large");
  expectNoDispatch();
});

it("validates receipt fields before calling the ledger", async () => {
  for (const overrides of [
    { jobId: "job/1" },
    { pushTokenRef: pushTokenRef.toUpperCase() },
    { dispatchKey: "has space" },
    { ticketId: "bad-format" },
    { expiresAt: 1.5 },
  ]) {
    await expectError(await post("persist", overrides), 400, "invalid_command");
  }
  for (const operation of ["claim", "finish"] as const) {
    for (const overrides of [
      { receiptId: undefined },
      { receiptId: "receipt/1" },
      { version: 0 },
      { version: Number.MAX_SAFE_INTEGER + 1 },
      { workerId: "a".repeat(65) },
    ]) {
      await expectError(await post(operation, overrides), 400, "invalid_command");
    }
  }
  await expectError(await post("finish", { outcome: "accepted" }), 400, "invalid_command");
  expectNoDispatch();
});

it.each(["pending", "provider_accepted", "provider_rejected", "unregistered", "unavailable"])(
  "accepts the normalized %s outcome",
  async (outcome) => {
    runMutation.mockResolvedValueOnce(null);
    expect(await readJson(await post("finish", { outcome }), 200)).toBeNull();
    expect(runMutation.mock.calls[0][1]).toHaveProperty("outcome", outcome);
  },
);

it.each(operations)("redacts internal errors from %s", async (operation) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const failure = new Error(JSON.stringify({ secret, pushTokenRef, ticketId }));
  (operation === "list-due" ? runQuery : runMutation).mockRejectedValueOnce(failure);
  await expectError(await post(operation), 503, "worker_operation_unavailable");
  expect(log.mock.calls.length + warn.mock.calls.length + error.mock.calls.length).toBe(0);
});
