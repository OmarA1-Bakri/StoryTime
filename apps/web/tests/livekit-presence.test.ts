import { createHash, createHmac } from "node:crypto";
import type { HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/webhooks/livekit/route";
import { ISSUED_AT, type TestContext } from "./fixtures/invitationDb";
import { setupRecordingTest } from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const { httpActionGeneric, internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: httpActionGeneric,
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

const { ingressRef } = vi.hoisted(() => ({ ingressRef: "lobbyIngress:ingest" }));
vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internal: new Proxy(anyApi, {
      get(target, module, receiver) {
        if (module === "lobbyIngress") return { ingest: ingressRef };
        return Reflect.get(target, module, receiver);
      },
    }),
  };
});

type PresenceEvent = {
  roomName: string;
  roomSid: string;
  identity: string;
  connectionId: string;
  eventId: string;
  kind: "joined" | "left";
  occurredAt: number;
};
type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
type Room = Awaited<ReturnType<Fixture["begin"]>>;
type ActionContext = {
  runMutation: (reference: string, event: PresenceEvent) => Promise<boolean>;
};

const { ingest } = await vi.importActual<{
  ingest: {
    isInternal: boolean;
    _handler: (ctx: TestContext, event: PresenceEvent) => Promise<boolean>;
  };
}>("../../../convex/lobbyIngress");
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");

const site = "https://synthetic.convex.site";
const ingressPath = "/internal/livekit-lobby-presence";
const webhookKey = "synthetic-livekit-key";
const webhookSecret = "synthetic-livekit-signing-material";
const ingressSecret = "synthetic-dedicated-ingress-material";
const privateMarker = "synthetic-content-do-not-forward";

let fixture: Fixture;
let room: Room;
let fetchIngress: ReturnType<typeof vi.fn<typeof fetch>>;
let runMutation: ReturnType<typeof vi.fn<ActionContext["runMutation"]>>;

function providerEvent(role: "remote" | "nearby" = "remote") {
  return {
    event: "participant_joined",
    id: `EV_${role}_join`,
    createdAt: String(Math.floor(Date.now() / 1000)),
    room: { name: room.roomName, sid: room.roomSid, metadata: privateMarker },
    participant: {
      identity: role === "remote" ? room.remoteIdentity : room.nearbyIdentity,
      sid: `PA_${role}`,
      metadata: privateMarker,
    },
  };
}

function signature(body: string, overrides: { issuer?: string; expires?: number } = {}) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const token = [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({
      iss: overrides.issuer ?? webhookKey,
      nbf: now,
      exp: overrides.expires ?? now + 60,
      sha256: createHash("sha256").update(body).digest("base64"),
    }),
  ].join(".");
  return `${token}.${createHmac("sha256", webhookSecret).update(token).digest("base64url")}`;
}

function webhook(body: BodyInit, authorization?: string) {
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

function deliver(event: ReturnType<typeof providerEvent>) {
  const body = JSON.stringify(event, null, 2);
  return webhook(body, signature(body));
}

function ingressRequest(request: Request) {
  const match = http.lookup(new URL(request.url).pathname, "POST");
  if (!match) throw new Error("Missing synthetic ingress route");
  const [action] = match;
  const handler = action as typeof action & {
    _handler: (ctx: ActionContext, request: Request) => Promise<Response>;
  };
  return handler._handler({ runMutation }, request);
}

function directIngress(event: unknown, secret = ingressSecret) {
  return ingressRequest(
    new Request(`${site}${ingressPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(event),
    }),
  );
}

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("LIVEKIT_API_KEY", webhookKey);
  vi.stubEnv("LIVEKIT_API_SECRET", webhookSecret);
  vi.stubEnv("LIVEKIT_LOBBY_INGRESS_SECRET", ingressSecret);
  vi.stubEnv("CONVEX_SITE_URL", site);
  const accepted = await fixture.claim();
  vi.setSystemTime(ISSUED_AT + 123);
  room = await fixture.begin(accepted);

  const context = {
    ...fixture.internal,
    db: {
      ...fixture.internal.db,
      normalizeId: (table: string, id: string) =>
        table === "callSessions" && id === room.callId ? id : null,
    },
  };
  runMutation = vi.fn(async (reference, event) => {
    expect(reference).toBe(ingressRef);
    return fixture.db.runMutation(() => ingest._handler(context, event));
  });
  fetchIngress = vi.fn(async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe(`${site}${ingressPath}`);
    return ingressRequest(request);
  });
  vi.stubGlobal("fetch", fetchIngress);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("verified LiveKit adult lobby presence", () => {
  it("persists only normalized presence and requires both bound adults", async () => {
    expect(ingest.isInternal).toBe(true);
    expect((await deliver(providerEvent())).status).toBe(200);
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "JOINING",
      version: room.version + 1,
      adultLobby: { remote: { presence: { kind: "joined", occurredAt: ISSUED_AT + 123 } } },
    });

    expect((await deliver(providerEvent("nearby"))).status).toBe(200);
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "ADULT_LOBBY",
      version: room.version + 2,
    });
    expect(runMutation).toHaveBeenNthCalledWith(1, ingressRef, {
      kind: "joined",
      roomName: room.roomName,
      roomSid: room.roomSid,
      identity: room.remoteIdentity,
      connectionId: "PA_remote",
      eventId: "EV_remote_join",
      occurredAt: ISSUED_AT,
    });
    expect(fetchIngress.mock.calls[0]?.[1]).toMatchObject({
      redirect: "error",
      cache: "no-store",
      headers: { authorization: `Bearer ${ingressSecret}` },
    });
    expect(JSON.stringify(fetchIngress.mock.calls[0]?.[1]?.body)).not.toContain(privateMarker);
    expect(fixture.db.storedJson()).not.toContain(privateMarker);
  });

  it("applies departures once and ignores delayed joins and departures after reconnection", async () => {
    const join = providerEvent();
    await deliver(join);
    await deliver(providerEvent("nearby"));
    const connected = fixture.db.snapshot();
    expect((await deliver(join)).status).toBe(200);
    expect(fixture.db.snapshot()).toEqual(connected);

    vi.setSystemTime(ISSUED_AT + 1000);
    const leave = { ...providerEvent(), event: "participant_left", id: "EV_remote_left" };
    expect((await deliver(leave)).status).toBe(200);
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "JOINING",
      version: room.version + 3,
      adultLobby: { remote: { presence: { kind: "left", eventId: leave.id } } },
    });
    const waiting = fixture.db.snapshot();
    await deliver(leave);
    await deliver(join);
    expect(fixture.db.snapshot()).toEqual(waiting);

    vi.setSystemTime(ISSUED_AT + 2000);
    const reconnect = providerEvent();
    reconnect.id = "EV_remote_reconnect";
    reconnect.participant.sid = "PA_remote_replacement";
    expect((await deliver(reconnect)).status).toBe(200);
    const reconnected = fixture.db.snapshot();
    expect(reconnected.callSessions[0]).toMatchObject({
      status: "ADULT_LOBBY",
      version: room.version + 4,
    });
    await deliver(leave);
    expect(fixture.db.snapshot()).toEqual(reconnected);
  });

  it("keeps equal-second departures authoritative when delivered before their join", async () => {
    await deliver(providerEvent("nearby"));
    const join = providerEvent();
    await deliver({ ...join, event: "participant_left", id: "EV_left_first" });
    const snapshot = fixture.db.snapshot();
    await deliver(join);
    expect(fixture.db.snapshot()).toEqual(snapshot);
    expect(snapshot.callSessions[0].status).toBe("JOINING");
  });

  it("rejects unsigned, tampered, expired and wrong-project signatures before forwarding", async () => {
    const body = JSON.stringify(providerEvent());
    const before = fixture.db.snapshot();
    for (const [raw, authorization] of [
      [body, undefined],
      [body + " ", signature(body)],
      [body, signature(body, { issuer: "wrong-project" })],
      [body, signature(body, { expires: ISSUED_AT / 1000 - 10 })],
    ] as const) {
      const response = await webhook(raw, authorization);
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ ok: false, error: "invalid_webhook" });
    }
    expect(fetchIngress).not.toHaveBeenCalled();
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it("bounds raw bytes even when the request has no content length", async () => {
    const body = "é".repeat(32 * 1024 + 1);
    const response = await webhook(body, signature(body));
    expect(response.status).toBe(413);
    expect(fetchIngress).not.toHaveBeenCalled();
  });

  it("ignores other event types without forwarding room or participant data", async () => {
    const response = await deliver({ ...providerEvent(), event: "track_published" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ignored: true });
    expect(fetchIngress).not.toHaveBeenCalled();
  });

  it("rejects stale and future timestamps, incomplete events and cross-environment rooms", async () => {
    const base = providerEvent();
    for (const event of [
      { ...base, createdAt: String(ISSUED_AT / 1000 - 300) },
      { ...base, createdAt: String(ISSUED_AT / 1000 + 1) },
      { ...base, id: "" },
      { ...base, room: { ...base.room, name: room.roomName.replace("-test-", "-development-") } },
    ]) {
      expect((await deliver(event)).status).toBe(400);
    }
    expect(fetchIngress).not.toHaveBeenCalled();
  });

  it("discards events for stale room SIDs, revisions, and unbound participants", async () => {
    const base = providerEvent();
    const before = fixture.db.snapshot();
    for (const event of [
      { ...base, room: { ...base.room, sid: "RM_stale" } },
      {
        ...base,
        room: { ...base.room, name: `st-lobby-test-${room.callId}-${room.authorityRevision + 1}` },
      },
      { ...base, participant: { ...base.participant, identity: "child-synthetic" } },
      { ...base, createdAt: String(ISSUED_AT / 1000 - 1) },
    ]) {
      const response = await deliver(event);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, ignored: true });
    }
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it.each(["production", "preview", undefined])(
    "fails closed at both boundaries for APP_ENV=%s",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment);
      expect((await deliver(providerEvent())).status).toBe(404);
      expect((await directIngress({})).status).toBe(404);
      expect(fetchIngress).not.toHaveBeenCalled();
      expect(runMutation).not.toHaveBeenCalled();
    },
  );

  it("requires a dedicated credential and rejects malformed ingress before the mutation", async () => {
    expect((await directIngress({}, "synthetic-unrelated-clerk-sync-secret")).status).toBe(401);
    expect((await directIngress({ roomName: room.roomName })).status).toBe(400);
    expect(runMutation).not.toHaveBeenCalled();
  });

  it("redacts internal failures and returns a retryable provider response", async () => {
    const before = fixture.db.snapshot();
    runMutation.mockRejectedValueOnce(new Error(privateMarker));
    const response = await deliver(providerEvent());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ ok: false, error: "presence_delivery_failed" });
    expect(fixture.db.snapshot()).toEqual(before);
  });
});
