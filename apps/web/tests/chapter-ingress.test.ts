import { createHash, createHmac } from "node:crypto";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/webhooks/livekit/route";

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
const site = "https://synthetic.convex.site";
const chapterPath = "/internal/livekit-chapter-presence";
const lobbyPath = "/internal/livekit-lobby-presence";
const webhookKey = "synthetic-livekit-key";
const webhookSecret = "synthetic-livekit-signing-material";
const ingressSecret = "synthetic-dedicated-ingress-material";
const privateMarker = "synthetic-content-do-not-forward";
const now = Date.UTC(2026, 11, 14, 12);

const normalized = {
  roomName: `st-chapter-test-${"a".repeat(40)}`,
  roomSid: "RM_chapter",
  identity: `chapter-child-${"b".repeat(40)}`,
  connectionId: "PA_child",
  eventId: "EV_join",
  kind: "joined",
  occurredAt: now,
};

const runMutation = vi.fn<(name: string, event: typeof normalized) => Promise<boolean>>();
const fetchIngress = vi.fn<typeof fetch>();

type ActionContext = {
  runMutation: (
    reference: FunctionReference<"mutation">,
    event: typeof normalized,
  ) => Promise<boolean>;
};

function handleIngress(request: Request) {
  const match = http.lookup(new URL(request.url).pathname, "POST");
  if (!match) throw new Error("Missing synthetic ingress route");
  const [action] = match as unknown as [
    { _handler: (ctx: ActionContext, request: Request) => Promise<Response> },
  ];
  return action._handler(
    { runMutation: (reference, event) => runMutation(getFunctionName(reference), event) },
    request,
  );
}

function directIngress(body: string, path = chapterPath, secret = ingressSecret) {
  return handleIngress(
    new Request(`${site}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body,
    }),
  );
}

function providerEvent(overrides: Partial<typeof normalized> = {}) {
  const event = { ...normalized, ...overrides };
  return JSON.stringify({
    event: event.kind === "left" ? "participant_left" : "participant_joined",
    id: event.eventId,
    createdAt: String(event.occurredAt / 1000),
    room: { name: event.roomName, sid: event.roomSid, metadata: privateMarker },
    participant: { identity: event.identity, sid: event.connectionId, metadata: privateMarker },
  });
}

function signature(body: string, options: { issuer?: string; expires?: number } = {}) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({
      iss: options.issuer ?? webhookKey,
      nbf: now / 1000 - 60,
      exp: options.expires ?? now / 1000 + 60,
      sha256: createHash("sha256").update(body).digest("base64"),
    }),
  ].join(".");
  return `${token}.${createHmac("sha256", webhookSecret).update(token).digest("base64url")}`;
}

function webhook(body: string, authorization: string | null = signature(body)) {
  return POST(
    new Request("https://synthetic.example/api/webhooks/livekit", {
      method: "POST",
      headers: {
        "content-type": "application/webhook+json",
        ...(authorization ? { authorization } : {}),
      },
      body,
    }),
  );
}

async function expectReply(response: Response, status: number, body: object) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual(body);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("LIVEKIT_API_KEY", webhookKey);
  vi.stubEnv("LIVEKIT_API_SECRET", webhookSecret);
  vi.stubEnv("LIVEKIT_LOBBY_INGRESS_SECRET", ingressSecret);
  vi.stubEnv("CONVEX_SITE_URL", site);
  runMutation.mockReset().mockResolvedValue(true);
  fetchIngress.mockReset().mockImplementation(async (input, init) => {
    return handleIngress(new Request(input, init));
  });
  vi.stubGlobal("fetch", fetchIngress);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("verified chapter presence ingress", () => {
  it("forwards only the seven normalized fields through the chapter action", async () => {
    await expectReply(await webhook(providerEvent()), 200, { ok: true });
    const leave = {
      ...normalized,
      kind: "left",
      identity: `chapter-remote-${"c".repeat(40)}`,
      connectionId: "PA_remote",
      eventId: "EV_left",
    };
    await expectReply(await webhook(providerEvent(leave)), 200, { ok: true });
    expect(runMutation.mock.calls).toEqual([
      ["chapterPresence:ingest", normalized],
      ["chapterPresence:ingest", leave],
    ]);
    for (const [url, options] of fetchIngress.mock.calls) {
      expect(url).toBe(`${site}${chapterPath}`);
      expect(options).toMatchObject({
        cache: "no-store",
        redirect: "error",
        headers: { authorization: `Bearer ${ingressSecret}` },
      });
      expect(options?.body).not.toContain(privateMarker);
    }
  });

  it("preserves duplicate event identity and acknowledges a mutation that returns false", async () => {
    const body = providerEvent();
    runMutation.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expectReply(await webhook(body), 200, { ok: true });
    await expectReply(await webhook(body), 200, { ok: true, ignored: true });
    expect(runMutation.mock.calls).toEqual([
      ["chapterPresence:ingest", normalized],
      ["chapterPresence:ingest", normalized],
    ]);
  });

  it("rejects bad signatures and signed malformed JSON before forwarding", async () => {
    const body = providerEvent();
    for (const [payload, token] of [
      [body, null],
      [body + " ", signature(body)],
      [body, signature(body, { issuer: "wrong-project" })],
      [body, signature(body, { expires: now / 1000 - 10 })],
      ["{", signature("{")],
    ] as const) {
      await expectReply(await webhook(payload, token), 401, {
        ok: false,
        error: "invalid_webhook",
      });
    }
    expect(fetchIngress).not.toHaveBeenCalled();
    expect(runMutation).not.toHaveBeenCalled();
  });

  it("rejects invalid chapter targets and times at both boundaries", async () => {
    for (const event of [
      { ...normalized, roomName: normalized.roomName.replace("-test-", "-development-") },
      { ...normalized, roomName: normalized.roomName.slice(0, -1) },
      { ...normalized, roomName: normalized.roomName + "a" },
      { ...normalized, roomName: normalized.roomName.replace(/a{40}$/, "A".repeat(40)) },
      { ...normalized, identity: "lobby-nearby-synthetic" },
      { ...normalized, identity: normalized.identity.slice(0, -1) },
      { ...normalized, roomSid: "" },
      { ...normalized, connectionId: "" },
      { ...normalized, eventId: "" },
      { ...normalized, occurredAt: now - 301_000 },
      { ...normalized, occurredAt: now + 1000 },
    ]) {
      const failure = { ok: false, error: "invalid_presence_event" };
      await expectReply(await webhook(providerEvent(event)), 400, failure);
      await expectReply(await directIngress(JSON.stringify(event)), 400, failure);
    }
    expect(fetchIngress).not.toHaveBeenCalled();
    expect(runMutation).not.toHaveBeenCalled();
  });

  it("routes lobby events separately and only accepts its namespace at each action", async () => {
    const lobby = {
      ...normalized,
      roomName: "st-lobby-test-synthetic-1",
      identity: "nearby-synthetic",
    };
    await expectReply(await webhook(providerEvent(lobby)), 200, { ok: true });
    expect(fetchIngress.mock.calls[0]?.[0]).toBe(`${site}${lobbyPath}`);
    await expectReply(await directIngress(JSON.stringify(lobby)), 400, {
      ok: false,
      error: "invalid_presence_event",
    });
    await expectReply(await directIngress(JSON.stringify(normalized), lobbyPath), 400, {
      ok: false,
      error: "invalid_presence_event",
    });
    await expectReply(await webhook(providerEvent({ roomName: "unrelated-room" })), 200, {
      ok: true,
      ignored: true,
    });
    expect(fetchIngress).toHaveBeenCalledTimes(1);
    expect(runMutation.mock.calls).toEqual([["lobbyIngress:ingest", lobby]]);
  });

  it("denies unauthorized direct calls and bounds raw bytes before mutation", async () => {
    await expectReply(await directIngress(JSON.stringify(normalized), chapterPath, "wrong"), 401, {
      ok: false,
      error: "unauthorized",
    });
    await expectReply(await directIngress(JSON.stringify({ ...normalized, extra: true })), 400, {
      ok: false,
      error: "invalid_presence_event",
    });
    await expectReply(await directIngress("é".repeat(1025)), 413, {
      ok: false,
      error: "event_too_large",
    });
    expect(runMutation).not.toHaveBeenCalled();
  });

  it.each(["production", "preview", undefined])(
    "denies APP_ENV=%s at both boundaries",
    async (env) => {
      vi.stubEnv("APP_ENV", env);
      const denial = { ok: false, error: "not_found" };
      await expectReply(await webhook(providerEvent()), 404, denial);
      await expectReply(await directIngress(JSON.stringify(normalized)), 404, denial);
      expect(fetchIngress).not.toHaveBeenCalled();
      expect(runMutation).not.toHaveBeenCalled();
    },
  );

  it("redacts invalid evidence and retries transient delivery failures", async () => {
    runMutation.mockRejectedValueOnce(new ConvexError(privateMarker));
    runMutation.mockRejectedValueOnce(new Error(privateMarker));
    fetchIngress.mockRejectedValueOnce(new Error(privateMarker));
    await expectReply(await webhook(providerEvent()), 502, {
      ok: false,
      error: "presence_delivery_failed",
    });
    await expectReply(await webhook(providerEvent()), 400, {
      ok: false,
      error: "invalid_presence_event",
    });
    await expectReply(await webhook(providerEvent()), 502, {
      ok: false,
      error: "presence_delivery_failed",
    });
    await expectReply(await webhook(providerEvent()), 200, { ok: true });
  });
});
