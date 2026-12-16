import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { httpAction: convex.httpActionGeneric };
});
vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const path = "/internal/chapter-vault/played";
const gatewayKey = "synthetic-replay-gateway-key-played";
const command = { chapterId: "chapter-fixture", grantId: "grant-fixture" };
const json = JSON.stringify(command);
const secretDetail = "https://synthetic.example/internal-provider-detail";

function getUserIdentity() {
  return Promise.resolve({ subject: "synthetic-adult" });
}

function runMutation(_ref: FunctionReference<"mutation">, _args: typeof command): Promise<unknown> {
  return Promise.resolve(true);
}

function requestContext() {
  return {
    auth: { getUserIdentity: vi.fn<() => Promise<unknown>>(getUserIdentity) },
    runMutation: vi.fn(runMutation),
  };
}

async function post(
  ctx: ReturnType<typeof requestContext>,
  body: BodyInit | null = json,
  headers = new Headers({ "x-storytime-replay-gateway-key": gatewayKey }),
) {
  const route = http.lookup(path, "POST");
  if (!route) throw new Error("Playback report route is missing");
  const { _handler } = route[0] as unknown as {
    _handler: (ctx: ReturnType<typeof requestContext>, request: Request) => Promise<Response>;
  };
  return _handler(
    ctx,
    new Request(`https://synthetic.example${path}`, { method: "POST", headers, body }),
  );
}

async function expectResponse(response: Response, status: number, body: true | { code: string }) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await response.json()).toEqual(body);
}

beforeEach(() => vi.stubEnv("REPLAY_GATEWAY_KEY", gatewayKey));
afterEach(() => vi.unstubAllEnvs());

it("accepts only the registered POST and forwards only the parsed chapter and grant IDs", async () => {
  expect(http.lookup(path, "GET")).toBeNull();
  expect(http.lookup(`${path}/extra`, "POST")).toBeNull();
  const ctx = requestContext();
  await expectResponse(await post(ctx, json.padEnd(1024)), 200, true);
  expect(ctx.auth.getUserIdentity).toHaveBeenCalledTimes(1);
  expect(ctx.runMutation).toHaveBeenCalledTimes(1);
  const [ref, args] = ctx.runMutation.mock.calls[0]!;
  expect(getFunctionName(ref)).toBe("chapterVault:recordPlayback");
  expect(args).toEqual(command);
});

it.each([
  ["missing", null],
  ["malformed", "short"],
  ["incorrect", "x".repeat(gatewayKey.length)],
])("denies a %s gateway key before checking the actor", async (_label, key) => {
  const ctx = requestContext();
  const headers = new Headers({ authorization: "Bearer synthetic-fixture-token" });
  if (key !== null) headers.set("x-storytime-replay-gateway-key", key);
  await expectResponse(await post(ctx, json, headers), 403, { code: "replay_denied" });
  expect(ctx.auth.getUserIdentity).not.toHaveBeenCalled();
  expect(ctx.runMutation).not.toHaveBeenCalled();
});

it("denies a valid gateway without an authenticated actor before parsing the body", async () => {
  const ctx = requestContext();
  ctx.auth.getUserIdentity.mockResolvedValue(null);
  await expectResponse(await post(ctx, "{"), 403, { code: "replay_denied" });
  expect(ctx.runMutation).not.toHaveBeenCalled();
});

it.each<[string, BodyInit | null]>([
  ["missing", null],
  ["invalid JSON", "{"],
  ["invalid UTF-8", new Uint8Array([0xff])],
  ["oversized body without Content-Length", json.padEnd(1025)],
  ["missing grant ID", JSON.stringify({ chapterId: command.chapterId })],
  ["invalid chapter ID", JSON.stringify({ ...command, chapterId: "../chapter" })],
  ["invalid grant ID", JSON.stringify({ ...command, grantId: 1 })],
  ["extra resource", JSON.stringify({ ...command, resource: "video" })],
  ["extra playback data", JSON.stringify({ ...command, reportedAt: 123, playhead: 3 })],
])("rejects %s without calling the mutation", async (_label, body) => {
  const ctx = requestContext();
  await expectResponse(await post(ctx, body), 400, { code: "replay_request_invalid" });
  expect(ctx.runMutation).not.toHaveBeenCalled();
});

it("rejects an oversized declared length", async () => {
  const ctx = requestContext();
  const headers = new Headers({
    "content-length": "1025",
    "x-storytime-replay-gateway-key": gatewayKey,
  });
  await expectResponse(await post(ctx, json, headers), 400, { code: "replay_request_invalid" });
  expect(ctx.runMutation).not.toHaveBeenCalled();
});

it.each([false, "true", { objectKey: secretDetail }])(
  "returns a fixed denial for a non-boolean-true mutation result",
  async (result) => {
    const ctx = requestContext();
    ctx.runMutation.mockResolvedValue(result);
    await expectResponse(await post(ctx), 403, { code: "replay_denied" });
    expect(ctx.runMutation).toHaveBeenCalledTimes(1);
  },
);

it("returns unavailable when the gateway is unconfigured", async () => {
  vi.stubEnv("REPLAY_GATEWAY_KEY", undefined);
  const ctx = requestContext();
  await expectResponse(await post(ctx), 503, { code: "replay_unavailable" });
  expect(ctx.auth.getUserIdentity).not.toHaveBeenCalled();
  expect(ctx.runMutation).not.toHaveBeenCalled();
});

it("returns unavailable without leaking an authentication exception", async () => {
  const ctx = requestContext();
  ctx.auth.getUserIdentity.mockRejectedValue(new Error(secretDetail));
  await expectResponse(await post(ctx), 503, { code: "replay_unavailable" });
  expect(ctx.runMutation).not.toHaveBeenCalled();
});

it("returns unavailable without leaking a mutation exception", async () => {
  const ctx = requestContext();
  ctx.runMutation.mockRejectedValue(new Error(secretDetail));
  await expectResponse(await post(ctx), 503, { code: "replay_unavailable" });
  expect(ctx.runMutation).toHaveBeenCalledTimes(1);
});
