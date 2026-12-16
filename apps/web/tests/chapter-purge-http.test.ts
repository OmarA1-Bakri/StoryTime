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
const purgeSecret = "synthetic-purge-service-credential";
const retentionSecret = "synthetic-other-service-credential";
const fence = { deletionId: "deletion", targetId: "target", attempt: 2 };
const sha256 = "ab".repeat(32);
const runQuery = vi.fn<(name: string, args: unknown) => Promise<unknown>>();
const runMutation = vi.fn<(name: string, args: unknown) => Promise<unknown>>();

type Context = {
  runQuery: (reference: FunctionReference<"query">, args: unknown) => Promise<unknown>;
  runMutation: (reference: FunctionReference<"mutation">, args: unknown) => Promise<unknown>;
};

type Action = { _handler: (ctx: Context, request: Request) => Promise<Response> };

function post(operation: string, body: unknown, secret: string | null = purgeSecret) {
  const path = `/internal/chapter-purge/${operation}`;
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing registered route ${path}`);
  const action = match[0] as unknown as Action;
  return action._handler(
    {
      runQuery: (reference, args) => runQuery(getFunctionName(reference), args),
      runMutation: (reference, args) => runMutation(getFunctionName(reference), args),
    },
    new Request(`https://synthetic.convex.site${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(secret === null ? {} : { authorization: `Bearer ${secret}` }),
      },
      body: JSON.stringify(body),
    }),
  );
}

async function expectRejected(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ ok: false, error });
  expect(runQuery).not.toHaveBeenCalled();
  expect(runMutation).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", purgeSecret);
  vi.stubEnv("CHAPTER_RETENTION_WORKER_SECRET", retentionSecret);
});

afterEach(() => vi.unstubAllEnvs());

describe("registered purge list-ready HTTP route", () => {
  it.each([
    { description: "legacy request", body: {}, result: ["deletion"] },
    { description: "legacy limit", body: { limit: 16 }, result: ["deletion"] },
    {
      description: "first page",
      body: { cursor: null, limit: 1 },
      result: { deletions: ["deletion"], cursor: "next" },
    },
    {
      description: "continuation cursor at maximum length",
      body: { cursor: "x".repeat(4096) },
      result: { deletions: ["deletion"], cursor: null },
    },
  ])("forwards $description and returns its result", async ({ body, result }) => {
    runQuery.mockResolvedValueOnce(result);
    const response = await post("list-ready", body);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(result);
    expect(runQuery.mock.calls).toEqual([["chapterPurge:listReady", body]]);
    expect(runMutation).not.toHaveBeenCalled();
  });

  it.each([
    ["empty cursor", { cursor: "" }],
    ["overlong cursor", { cursor: "x".repeat(4097) }],
    ["numeric cursor", { cursor: 1 }],
    ["zero limit", { limit: 0 }],
    ["fractional limit", { limit: 1.5 }],
    ["over-limit page", { limit: 17 }],
    ["unknown field", { cursor: null, extra: true }],
  ])("rejects %s before dispatch", async (_description, body) => {
    await expectRejected(await post("list-ready", body), 400, "invalid_command");
  });
});

describe("registered purge commit HTTP route", () => {
  it.each([
    ["deleted", "committed"],
    ["absent", "committed"],
    ["retryable", "committed"],
    ["conflict", "committed"],
    ["provider_pending", "duplicate"],
    ["provider_final", "stale"],
  ])("forwards %s and returns %s", async (outcome, result) => {
    const body = { fence, outcome, ...(outcome === "provider_final" ? { sha256 } : {}) };
    runMutation.mockResolvedValueOnce(result);
    const response = await post("commit", body);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toBe(result);
    expect(runMutation.mock.calls).toEqual([["chapterPurge:commit", body]]);
    expect(runQuery).not.toHaveBeenCalled();
  });

  it.each([
    ["missing final digest", { fence, outcome: "provider_final" }],
    ["null final digest", { fence, outcome: "provider_final", sha256: null }],
    ["uppercase final digest", { fence, outcome: "provider_final", sha256: sha256.toUpperCase() }],
    ["short final digest", { fence, outcome: "provider_final", sha256: sha256.slice(1) }],
    ["non-hex final digest", { fence, outcome: "provider_final", sha256: "z".repeat(64) }],
    ["pending with digest", { fence, outcome: "provider_pending", sha256 }],
    ["legacy outcome with digest", { fence, outcome: "deleted", sha256 }],
    ["unknown outcome", { fence, outcome: "unknown" }],
    ["invalid target ID", { fence: { ...fence, targetId: "wrong/id" }, outcome: "deleted" }],
    ["invalid attempt", { fence: { ...fence, attempt: 0 }, outcome: "deleted" }],
    ["unknown fence field", { fence: { ...fence, extra: true }, outcome: "provider_pending" }],
    ["unknown command field", { fence, outcome: "provider_pending", extra: true }],
  ])("rejects %s before dispatch", async (_description, body) => {
    await expectRejected(await post("commit", body), 400, "invalid_command");
  });
});

describe.each([
  { operation: "list-ready", body: { cursor: null } },
  { operation: "commit", body: { fence, outcome: "provider_final", sha256 } },
])("registered purge $operation access", ({ operation, body }) => {
  it("requires a worker credential", async () => {
    await expectRejected(await post(operation, body, null), 401, "unauthorized");
  });

  it("rejects the retention worker credential", async () => {
    await expectRejected(await post(operation, body, retentionSecret), 401, "unauthorized");
  });

  it("is unavailable in production", async () => {
    vi.stubEnv("APP_ENV", "production");
    await expectRejected(await post(operation, body), 404, "not_found");
  });
});
