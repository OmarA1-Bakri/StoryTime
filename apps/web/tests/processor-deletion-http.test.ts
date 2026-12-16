import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
const secret = "synthetic-processor-service-credential";
const purgeSecret = "synthetic-purge-worker-only-credential";
const deletionId = "deletion";
const lease = { deletionId, targetId: "target", attempt: 2 };
const task = {
  targetDigest: "ab".repeat(32),
  operationDigest: "cd".repeat(32),
  attempt: lease.attempt,
  mode: "delete",
};
const evidenceDigest = "ef".repeat(32);
const result = { ...task, state: "confirmed", evidenceDigest };
const claim = { lease, phase: "verify", task };
const runMutation = vi.fn<(name: string, args: unknown) => Promise<unknown>>();

type Action = {
  _handler: (
    ctx: {
      runMutation: (reference: FunctionReference<"mutation">, args: unknown) => Promise<unknown>;
    },
    request: Request,
  ) => Promise<Response>;
};

function post(
  operation: string,
  body: unknown,
  {
    credential = secret,
    rawBody,
    headers,
  }: { credential?: string | null; rawBody?: string; headers?: Record<string, string> } = {},
) {
  const path = `/internal/processor-deletion/${operation}`;
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing registered route ${path}`);
  const action = match[0] as unknown as Action;
  return action._handler(
    { runMutation: (reference, args) => runMutation(getFunctionName(reference), args) },
    new Request(`https://synthetic.convex.site${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(credential === null ? {} : { authorization: `Bearer ${credential}` }),
        ...headers,
      },
      body: rawBody ?? JSON.stringify(body),
    }),
  );
}

async function expectResponse(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual(body);
}

async function expectRejected(response: Response, status: number, error: string) {
  await expectResponse(response, status, { ok: false, error });
  expect(runMutation).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("PROCESSOR_DELETION_WORKER_SECRET", secret);
  vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", purgeSecret);
});

afterEach(() => vi.unstubAllEnvs());

const operations = [
  { operation: "claim", body: { deletionId }, value: claim },
  { operation: "authorize", body: { lease }, value: true },
  { operation: "heartbeat", body: { lease }, value: false },
  { operation: "settle", body: { lease, result }, value: "committed" },
];

describe.each(operations)("processor deletion $operation route", ({ operation, body, value }) => {
  it.each(["development", "test"])("forwards the exact command in %s", async (environment) => {
    vi.stubEnv("APP_ENV", environment);
    runMutation.mockResolvedValueOnce(value);
    await expectResponse(await post(operation, body), 200, value);
    expect(runMutation.mock.calls).toEqual([[`processorDeletion:${operation}`, body]]);
  });

  it.each(["production", "preview", undefined])("fails closed in %s", async (environment) => {
    vi.stubEnv("APP_ENV", environment);
    await expectRejected(await post(operation, body), 404, "not_found");
  });

  it.each([null, purgeSecret, `${secret.slice(0, -1)}x`])(
    "rejects missing or unrelated credentials (%s)",
    async (credential) => {
      await expectRejected(await post(operation, body, { credential }), 401, "unauthorized");
    },
  );

  it("redacts mutation failures", async () => {
    runMutation.mockRejectedValueOnce(new Error("synthetic private provider detail"));
    await expectResponse(await post(operation, body), 503, {
      ok: false,
      error: "worker_operation_unavailable",
    });
    expect(runMutation.mock.calls).toEqual([[`processorDeletion:${operation}`, body]]);
  });
});

describe("processor deletion route boundary", () => {
  it("registers only the four worker POST operations", () => {
    expect(
      http.getRoutes().filter(([path]) => path.startsWith("/internal/processor-deletion/")),
    ).toEqual(
      ["authorize", "claim", "heartbeat", "settle"].map((operation) => [
        `/internal/processor-deletion/${operation}`,
        "POST",
        expect.any(Function),
      ]),
    );
  });

  it.each([undefined, "short-secret"])(
    "rejects unavailable credential configuration (%s)",
    async (credential) => {
      vi.stubEnv("PROCESSOR_DELETION_WORKER_SECRET", credential);
      await expectRejected(
        await post("claim", { deletionId }, { credential }),
        401,
        "unauthorized",
      );
    },
  );

  it("requires a JSON media type", async () => {
    await expectRejected(
      await post("claim", { deletionId }, { headers: { "content-type": "text/plain" } }),
      400,
      "invalid_command",
    );
  });

  it("rejects malformed JSON", async () => {
    await expectRejected(await post("claim", null, { rawBody: "{" }), 400, "invalid_command");
  });

  it.each([null, "16385"])("bounds request bytes with content length %s", async (length) => {
    const rawBody = `${JSON.stringify({ deletionId })}${" ".repeat(16 * 1024)}`;
    const headers: Record<string, string> = length === null ? {} : { "content-length": length };
    await expectRejected(await post("claim", null, { rawBody, headers }), 413, "payload_too_large");
  });

  it.each([
    { operation: "claim", body: {} },
    { operation: "claim", body: { deletionId: "with/slash" } },
    { operation: "claim", body: { deletionId, extra: true } },
    { operation: "authorize", body: lease },
    { operation: "authorize", body: { lease: { ...lease, targetId: "" } } },
    { operation: "authorize", body: { lease: { ...lease, extra: true } } },
    { operation: "heartbeat", body: { lease: { ...lease, attempt: 0 } } },
    { operation: "heartbeat", body: { lease: { ...lease, attempt: 1.5 } } },
    { operation: "heartbeat", body: { lease: { ...lease, attempt: 2 ** 53 } } },
    { operation: "heartbeat", body: { lease, extra: true } },
    { operation: "settle", body: { lease, result: { ...task, state: "confirmed" } } },
    { operation: "settle", body: { lease, result: { ...result, state: "executed" } } },
    { operation: "settle", body: { lease, result: { ...result, state: "future_state" } } },
    { operation: "settle", body: { lease, result: { ...result, evidenceDigest: "bad" } } },
    { operation: "settle", body: { lease, result: { ...result, operationDigest: "bad" } } },
    { operation: "settle", body: { lease, result: { ...result, targetDigest: "bad" } } },
    { operation: "settle", body: { lease, result: { ...result, attempt: 0 } } },
    { operation: "settle", body: { lease, result: { ...result, mode: "invalid" } } },
    { operation: "settle", body: { lease, result: { ...result, privateReference: "fixture" } } },
    { operation: "settle", body: { lease, result, extra: true } },
  ])("rejects invalid $operation command $body", async ({ operation, body }) => {
    await expectRejected(await post(operation, body), 400, "invalid_command");
  });

  it("returns a raw null when the queue is empty", async () => {
    runMutation.mockResolvedValueOnce(null);
    await expectResponse(await post("claim", { deletionId }), 200, null);
    expect(runMutation.mock.calls).toEqual([["processorDeletion:claim", { deletionId }]]);
  });

  it("redacts a malformed claim containing an unexpected task field", async () => {
    runMutation.mockResolvedValueOnce({ ...claim, task: { ...task, privateReference: "fixture" } });
    await expectResponse(await post("claim", { deletionId }), 503, {
      ok: false,
      error: "worker_operation_unavailable",
    });
  });

  it.each(["duplicate", "stale"])("returns the raw %s settlement result", async (value) => {
    runMutation.mockResolvedValueOnce(value);
    const body = { lease, result: { ...task, state: "executed" } };
    await expectResponse(await post("settle", body), 200, value);
    expect(runMutation.mock.calls).toEqual([["processorDeletion:settle", body]]);
  });
});
