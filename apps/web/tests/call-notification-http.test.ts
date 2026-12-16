import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallFixture } from "./fixtures/callDb";
import { FAMILY_ID, GUARDIAN_ID, ISSUED_AT, PROFILE_ID } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const {
    httpActionGeneric,
    internalMutationGeneric,
    internalQueryGeneric,
    mutationGeneric,
    queryGeneric,
  } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: httpActionGeneric,
    internalMutation: internalMutationGeneric,
    internalQuery: internalQueryGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

type Fixture = ReturnType<typeof createCallFixture>;
type TestContext = ReturnType<Fixture["asAdult"]>;
type Handler<Args, Result> = { _handler: (ctx: TestContext, args: Args) => Promise<Result> };
type Action = {
  _handler: (
    ctx: {
      runQuery: (reference: FunctionReference<"query">, args: unknown) => Promise<unknown>;
      runMutation: (reference: FunctionReference<"mutation">, args: unknown) => Promise<unknown>;
    },
    request: Request,
  ) => Promise<Response>;
};

const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const queue = await vi.importActual<Record<string, Handler<unknown, unknown>>>(
  "../../../convex/callNotificationJobs",
);
const { create } = await vi.importActual<{
  create: Handler<
    { familyId: string; profileId: string; recipientAdultId: string; requestId: string },
    { callId: string; expiresAt: number }
  >;
}>("../../../convex/calls");
const { register } = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "ios" | "web" }, { deviceId: string }>;
}>("../../../convex/devices");

const prefix = "/internal/call-notification/";
const secret = "synthetic-notification-worker-secret";
const otherSecret = "synthetic-retention-worker-secret";
const workerId = "worker_a";
const initial = { jobId: "missing_job", version: 1, workerId };
const pushTokenRef = `pushref_${"1".repeat(32)}`;
const operations = [
  "list-due",
  "claim",
  "heartbeat",
  "prepare",
  "authorize-dispatch",
  "receipt",
] as const;
type Operation = (typeof operations)[number];

let db: Fixture;
const invoke = (reference: FunctionReference<"query" | "mutation">, args: unknown) => {
  const [module, name] = getFunctionName(reference).split(":");
  if (module !== "callNotificationJobs" || !Object.hasOwn(queue, name)) {
    throw new Error("Unexpected Convex function");
  }
  return queue[name]._handler(db.asAdult(null), args);
};
const runQuery = vi.fn(invoke);
const runMutation = vi.fn((reference: FunctionReference<"mutation">, args: unknown) =>
  db.runMutation(() => invoke(reference, args)),
);

function postRaw(operation: Operation, body: BodyInit, headers?: HeadersInit) {
  const path = prefix + operation;
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing registered route ${path}`);
  return (match[0] as unknown as Action)._handler(
    { runQuery, runMutation },
    new Request(`https://synthetic.convex.site${path}`, {
      method: "POST",
      body,
      headers: headers ?? {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
    }),
  );
}

function post(operation: Operation, args: object = {}) {
  return postRaw(operation, JSON.stringify({ environment: "test", ...args }));
}

async function expectJson(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
  expect(await response.json()).toEqual(body);
}

async function expectDenied(response: Response, status: number, error: string) {
  await expectJson(response, status, { ok: false, error });
  expect(runQuery).not.toHaveBeenCalled();
  expect(runMutation).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CALL_NOTIFICATION_WORKER_SECRET", secret);
  vi.stubEnv("CHAPTER_RETENTION_WORKER_SECRET", otherSecret);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  db = createCallFixture();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("call notification queue HTTP", () => {
  it("registers exactly the six queue and two destination POST operations", () => {
    expect(
      http
        .getRoutes()
        .filter(([path]) => path.startsWith(prefix))
        .map(([path, method]) => [path, method]),
    ).toEqual(
      [...operations, "resolve", "compare-clear"]
        .sort()
        .map((operation) => [prefix + operation, "POST"]),
    );
  });

  it.each(operations)("requires the notification worker bearer for %s", async (operation) => {
    const body = JSON.stringify({ environment: "test" });
    for (const authorization of [undefined, `Bearer ${otherSecret}`, `Basic ${secret}`]) {
      await expectDenied(
        await postRaw(operation, body, {
          "content-type": "application/json",
          ...(authorization ? { authorization } : {}),
        }),
        401,
        "unauthorized",
      );
    }
  });

  it.each([undefined, "short"])("rejects an unavailable worker credential (%s)", async (value) => {
    vi.stubEnv("CALL_NOTIFICATION_WORKER_SECRET", value);
    await expectDenied(await post("list-due"), 401, "unauthorized");
  });

  it.each([undefined, "production", "preview"])(
    "hides the queue outside the enabled environments (%s)",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment);
      await expectDenied(await post("list-due"), 404, "not_found");
    },
  );

  it("requires the body environment to match and accepts development", async () => {
    vi.stubEnv("APP_ENV", "development");
    await expectDenied(await post("list-due"), 400, "invalid_command");
    await expectJson(await post("list-due", { environment: "development" }), 200, []);
    expect(
      runQuery.mock.calls.map(([reference, args]) => [getFunctionName(reference), args]),
    ).toEqual([["callNotificationJobs:listDue", {}]]);
  });

  it.each([
    ["list-due", { limit: 1 }],
    ["list-due", { environment: "production" }],
    ["claim", { ...initial, jobId: "not/a/job" }],
    ["heartbeat", { ...initial, version: Number.MAX_SAFE_INTEGER + 1 }],
    ["prepare", { ...initial, workerId: "x".repeat(65) }],
    ["authorize-dispatch", { ...initial, version: 0 }],
    ["receipt", { ...initial, outcome: "delivered" }],
    ["receipt", { ...initial, outcome: "accepted", ticketId: "synthetic-ticket" }],
  ] as const)("rejects an invalid %s command", async (operation, args) => {
    await expectDenied(await post(operation, args), 400, "invalid_command");
  });

  it("rejects a missing environment, malformed JSON, invalid UTF-8 and non-JSON content", async () => {
    for (const body of ["{}", "{", new Uint8Array([0xff])]) {
      await expectDenied(await postRaw("list-due", body), 400, "invalid_command");
    }
    await expectDenied(
      await postRaw("list-due", '{"environment":"test"}', {
        authorization: `Bearer ${secret}`,
        "content-type": "text/plain",
      }),
      400,
      "invalid_command",
    );
  });

  it("bounds declared and actual request bytes", async () => {
    await expectDenied(
      await postRaw("list-due", "{}", {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        "content-length": "16385",
      }),
      413,
      "payload_too_large",
    );
    await expectDenied(await postRaw("list-due", " ".repeat(16385)), 413, "payload_too_large");
  });

  it("sanitizes unavailable query and mutation errors", async () => {
    const error = new Error("synthetic private backend detail");
    const publicError = { ok: false, error: "worker_operation_unavailable" };
    runQuery.mockRejectedValueOnce(error);
    runMutation.mockRejectedValueOnce(error);
    await expectJson(await post("list-due"), 503, publicError);
    await expectJson(await post("claim", initial), 503, publicError);
  });

  it("returns raw empty and null results from the real queue handlers", async () => {
    await expectJson(await post("list-due"), 200, []);
    await expectJson(await post("claim", initial), 200, null);
    await expectJson(await post("receipt", { ...initial, outcome: "unknown" }), 200, null);
  });

  it("rotates the lease and dispatch fences while preserving raw runner responses", async () => {
    await register._handler(db.caller, { environment: "test", platform: "web" });
    const { deviceId } = await register._handler(db.recipient, {
      environment: "test",
      platform: "ios",
    });
    await db.db.patch(deviceId, { pushTokenRef, version: 2 });
    const { callId, expiresAt } = await db.runMutation(() =>
      create._handler(db.caller, {
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        recipientAdultId: GUARDIAN_ID,
        requestId: "00000000-0000-4000-8000-000000000001",
      }),
    );
    const jobId = db.tables.jobs[0]._id;
    const fence = (version: number) => ({ jobId, version, workerId });
    await expectJson(await post("list-due"), 200, [{ jobId, version: 1 }]);
    await expectJson(await post("claim", fence(1)), 200, {
      ...fence(2),
      leaseExpiresAt: ISSUED_AT + 10_000,
    });
    vi.setSystemTime(ISSUED_AT + 5_000);
    const leaseExpiresAt = ISSUED_AT + 15_000;
    await expectJson(await post("heartbeat", fence(2)), 200, { ...fence(3), leaseExpiresAt });
    await expectJson(await post("prepare", fence(2)), 200, null);
    await expectJson(await post("prepare", fence(3)), 200, {
      ...fence(4),
      leaseExpiresAt,
      idempotencyKey: db.tables.jobs[0].idempotencyKey,
      pushTokenRef,
      notification: {
        title: "StoryTime",
        body: "You have an incoming call.",
        data: { kind: "incoming_call", version: 1, environment: "test", callId, expiresAt },
      },
    });
    await expectJson(await post("authorize-dispatch", fence(3)), 200, null);
    await expectJson(await post("authorize-dispatch", fence(4)), 200, {
      ...fence(5),
      leaseExpiresAt,
    });
    await expectJson(await post("receipt", { ...fence(4), outcome: "accepted" }), 200, null);
    expect(db.tables.jobs[0]).toMatchObject({ status: "CLAIMED", dispatch: "authorized" });
    await expectJson(await post("receipt", { ...fence(5), outcome: "accepted" }), 200, null);
    expect(db.tables.jobs[0]).toMatchObject({ status: "COMPLETE", dispatch: "accepted" });
    expect(runMutation.mock.calls.map(([, args]) => args)).toEqual([
      fence(1),
      fence(2),
      fence(2),
      fence(3),
      fence(3),
      fence(4),
      { ...fence(4), outcome: "accepted" },
      { ...fence(5), outcome: "accepted" },
    ]);
  });
});
