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
const segmentPath = "/internal/livekit-chapter-segments";
const webhookKey = "synthetic-livekit-key";
const webhookSecret = "synthetic-livekit-signing-material";
const ingressSecret = "synthetic-dedicated-ingress-material";
const privateMarker = "synthetic-content-do-not-forward";
const now = Date.UTC(2026, 11, 14, 12);
const providerStartedAtNs = (BigInt(now - 19_000) * 1_000_000n + 123n).toString();
const providerEndedAtNs = (BigInt(now) * 1_000_000n + 999_999_999n).toString();

const roomName = `st-chapter-test-${"a".repeat(40)}`;
const roomSid = "RM_chapter_track_1";
const remoteIdentity = `chapter-remote-${"b".repeat(40)}`;
const childIdentity = `chapter-child-${"c".repeat(40)}`;
const remoteParticipantSid = "PA_remote_track_1";
const childParticipantSid = "PA_child_track_1";
const remoteCamera = "TR_remote_camera_1";
const childMicrophone = "TR_child_microphone_1";
const egressId = "EG_chapter_segment_1";

type PublishedEvent = {
  eventId: string;
  occurredAt: number;
  roomName: string;
  roomSid: string;
  kind: "published" | "unpublished";
  identity: string;
  participantSid: string;
  trackSid: string;
  source: "camera" | "microphone";
};

type EgressEvent = {
  eventId: string;
  occurredAt: number;
  roomName: string;
  roomSid: string;
  kind: "egress";
  egressId: string;
  trackSid: string;
  phase: "requested" | "active" | "stopping" | "stopped" | "failed";
  providerStartedAtNs?: string;
  providerEndedAtNs?: string;
};

type SegmentEvent = PublishedEvent | EgressEvent;

const runMutation = vi.fn<(name: string, event: SegmentEvent) => Promise<boolean>>();
const fetchIngress = vi.fn<typeof fetch>();

type ActionContext = {
  runMutation: (reference: FunctionReference<"mutation">, event: SegmentEvent) => Promise<boolean>;
};

function handleIngress(request: Request) {
  const match = http.lookup(new URL(request.url).pathname, "POST");
  if (!match) throw new Error("Missing synthetic segment ingress route");
  const [action] = match as unknown as [
    { _handler: (ctx: ActionContext, request: Request) => Promise<Response> },
  ];
  return action._handler(
    { runMutation: (reference, event) => runMutation(getFunctionName(reference), event) },
    request,
  );
}

function directIngress(body: string, path = segmentPath, secret = ingressSecret) {
  return handleIngress(
    new Request(`${site}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body,
    }),
  );
}

/** Protojson wire fixture: only the fields LiveKit actually sends for track events. */
function trackPayload(overrides: Record<string, unknown> = {}) {
  return {
    event: "track_published",
    id: "EV_track_published",
    createdAt: String(now / 1000),
    room: { sid: roomSid, name: roomName, metadata: privateMarker },
    participant: { sid: remoteParticipantSid, identity: remoteIdentity, metadata: privateMarker },
    track: {
      sid: remoteCamera,
      type: "VIDEO",
      source: "CAMERA",
      name: privateMarker,
      mimeType: privateMarker,
    },
    ...overrides,
  };
}

/** Protojson wire fixture: a single-track egress carries its track request inline. */
function egressPayload(
  info: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
) {
  return {
    event: "egress_updated",
    id: "EV_egress_updated",
    createdAt: String(now / 1000),
    egressInfo: {
      egressId,
      roomId: roomSid,
      roomName,
      status: "EGRESS_ACTIVE",
      track: {
        roomName,
        trackId: remoteCamera,
        output: { file: { filepath: privateMarker } },
      },
      fileResults: [{ filename: privateMarker, size: "1024", duration: "900000000" }],
      error: privateMarker,
      details: privateMarker,
      ...info,
    },
    ...overrides,
  };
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

function deliver(payload: object) {
  return webhook(JSON.stringify(payload));
}

async function expectReply(response: Response, status: number, body: object) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual(body);
}

async function expectEmpty(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).toBe("");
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

describe("verified chapter track and egress ingress", () => {
  it("forwards only the normalized publication fields for both chapter roles", async () => {
    const publish = trackPayload();
    const unpublish = trackPayload({
      event: "track_unpublished",
      id: "EV_track_unpublished",
      participant: { sid: childParticipantSid, identity: childIdentity },
      // AUDIO is the protojson zero value and may be omitted; source still identifies a microphone.
      track: { sid: childMicrophone, source: "MICROPHONE" },
    });

    await expectReply(await deliver(publish), 200, { ok: true });
    await expectReply(await deliver(unpublish), 200, { ok: true });

    const expectedPublish: PublishedEvent = {
      eventId: "EV_track_published",
      occurredAt: now,
      roomName,
      roomSid,
      kind: "published",
      identity: remoteIdentity,
      participantSid: remoteParticipantSid,
      trackSid: remoteCamera,
      source: "camera",
    };
    const expectedUnpublish: PublishedEvent = {
      eventId: "EV_track_unpublished",
      occurredAt: now,
      roomName,
      roomSid,
      kind: "unpublished",
      identity: childIdentity,
      participantSid: childParticipantSid,
      trackSid: childMicrophone,
      source: "microphone",
    };
    expect(runMutation.mock.calls).toEqual([
      ["chapterSegments:ingest", expectedPublish],
      ["chapterSegments:ingest", expectedUnpublish],
    ]);
    expect(fetchIngress).toHaveBeenCalledTimes(2);
    for (const [url, options] of fetchIngress.mock.calls) {
      expect(url).toBe(`${site}${segmentPath}`);
      expect(options).toMatchObject({
        cache: "no-store",
        redirect: "error",
        headers: { authorization: `Bearer ${ingressSecret}` },
      });
      expect(String(options?.body)).not.toContain(privateMarker);
    }
    expect(JSON.parse(String(fetchIngress.mock.calls[0]?.[1]?.body))).toEqual(expectedPublish);
    expect(JSON.parse(String(fetchIngress.mock.calls[1]?.[1]?.body))).toEqual(expectedUnpublish);
  });

  it("derives single-track egress phases and forwards no object data", async () => {
    const deliveries = [
      {
        event: "egress_started",
        id: "EV_egress_requested",
        info: { status: undefined, startedAt: providerStartedAtNs, endedAt: providerEndedAtNs },
        phase: "requested",
      },
      {
        event: "egress_started",
        id: "EV_egress_active",
        info: {
          status: "EGRESS_ACTIVE",
          startedAt: providerStartedAtNs,
          endedAt: providerEndedAtNs,
        },
        phase: "active",
      },
      {
        event: "egress_updated",
        id: "EV_egress_ending",
        info: {
          status: "EGRESS_ENDING",
          startedAt: providerStartedAtNs,
          endedAt: providerEndedAtNs,
        },
        phase: "stopping",
      },
      {
        event: "egress_ended",
        id: "EV_egress_stopped",
        info: { status: "EGRESS_COMPLETE" },
        phase: "stopped",
      },
      {
        event: "egress_ended",
        id: "EV_egress_failed",
        info: { status: "EGRESS_FAILED" },
        phase: "failed",
      },
    ] as const;

    for (const delivery of deliveries) {
      await expectReply(
        await deliver(egressPayload(delivery.info, { event: delivery.event, id: delivery.id })),
        200,
        { ok: true },
      );
    }

    const expected = deliveries.map((delivery) => [
      "chapterSegments:ingest",
      {
        eventId: delivery.id,
        occurredAt: now,
        roomName,
        roomSid,
        kind: "egress",
        egressId,
        trackSid: remoteCamera,
        phase: delivery.phase,
      },
    ]);
    expect(runMutation.mock.calls).toEqual(expected);
    expect(fetchIngress).toHaveBeenCalledTimes(deliveries.length);
    fetchIngress.mock.calls.forEach(([, options], index) => {
      expect(String(options?.body)).not.toContain(privateMarker);
      expect(JSON.parse(String(options?.body))).toEqual(expected[index]?.[1]);
    });
  });

  it("forwards exact terminal nanoseconds through registered ingress on delivery and replay", async () => {
    const stopped = egressPayload(
      { status: "EGRESS_COMPLETE", startedAt: providerStartedAtNs, endedAt: providerEndedAtNs },
      { event: "egress_ended", id: "EV_terminal_stopped" },
    );
    const failed = egressPayload(
      { status: "EGRESS_FAILED", startedAt: providerStartedAtNs, endedAt: providerStartedAtNs },
      { event: "egress_updated", id: "EV_terminal_failed" },
    );
    const stoppedEvent: EgressEvent = {
      eventId: stopped.id,
      occurredAt: now,
      roomName,
      roomSid,
      kind: "egress",
      egressId,
      trackSid: remoteCamera,
      phase: "stopped",
      providerStartedAtNs,
      providerEndedAtNs,
    };
    const failedEvent: EgressEvent = {
      ...stoppedEvent,
      eventId: failed.id,
      phase: "failed",
      providerEndedAtNs: providerStartedAtNs,
    };

    runMutation
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await expectReply(await deliver(stopped), 200, { ok: true });
    await expectReply(await deliver(failed), 200, { ok: true });
    await expectReply(await deliver(stopped), 200, { ok: true, ignored: true });
    const expected = [stoppedEvent, failedEvent, stoppedEvent];
    expect(runMutation.mock.calls).toEqual(
      expected.map((event) => ["chapterSegments:ingest", event]),
    );
    expect(fetchIngress.mock.calls.map(([url]) => url)).toEqual(
      expected.map(() => `${site}${segmentPath}`),
    );
    expect(fetchIngress.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))).toEqual(
      expected,
    );
  });

  it.each([
    ["legacy zero", "0", "0"],
    ["missing start", undefined, providerEndedAtNs],
    ["missing end", providerStartedAtNs, undefined],
    ["negative start", "-1", providerEndedAtNs],
    ["reversed", providerEndedAtNs, providerStartedAtNs],
    ["future by one nanosecond", providerStartedAtNs, (BigInt(providerEndedAtNs) + 1n).toString()],
  ])(
    "omits %s provider timing and forwards the core terminal event",
    async (_, startedAt, endedAt) => {
      const payload = egressPayload(
        { status: "EGRESS_COMPLETE", startedAt, endedAt },
        { event: "egress_ended", id: "EV_optional_timing" },
      );
      const expected: EgressEvent = {
        eventId: payload.id,
        occurredAt: now,
        roomName,
        roomSid,
        kind: "egress",
        egressId,
        trackSid: remoteCamera,
        phase: "stopped",
      };
      await expectReply(await deliver(payload), 200, { ok: true });
      expect(runMutation.mock.calls).toEqual([["chapterSegments:ingest", expected]]);
      expect(fetchIngress).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetchIngress.mock.calls[0]?.[1]?.body))).toEqual(expected);
    },
  );

  it("acknowledges non-track, lobby and unrelated events without forwarding", async () => {
    const ignored = { ok: true, ignored: true };
    for (const payload of [
      // Room-composite/web egress is not the single-track chapter contract.
      egressPayload({ track: undefined, web: { url: privateMarker } }, { id: "EV_egress_web" }),
      egressPayload(
        {
          roomName: "st-lobby-test-synthetic-1",
          roomId: "RM_lobby_track",
          track: { roomName: "st-lobby-test-synthetic-1", trackId: remoteCamera },
        },
        { id: "EV_egress_lobby" },
      ),
      egressPayload(
        {
          roomName: "unrelated-room",
          roomId: "RM_unrelated",
          track: { roomName: "unrelated-room", trackId: remoteCamera },
        },
        { id: "EV_egress_unrelated" },
      ),
      // The adult lobby is never chapter media, even when a track is present.
      trackPayload({
        id: "EV_track_lobby",
        room: { sid: "RM_lobby", name: "st-lobby-test-synthetic-1" },
      }),
      trackPayload({
        id: "EV_track_unrelated",
        room: { sid: "RM_unrelated", name: "unrelated-room" },
      }),
      // A provider track event without the track object carries no track evidence.
      trackPayload({ id: "EV_track_missing", track: undefined }),
      trackPayload({ id: "EV_track_missing_participant", participant: undefined }),
      // Egress without a room belongs to another provider object, not this chapter.
      egressPayload({ roomName: undefined }, { id: "EV_egress_missing_room" }),
      { event: "room_started", id: "EV_room_started", createdAt: String(now / 1000) },
      { event: "ingress_started", id: "EV_ingress_started", createdAt: String(now / 1000) },
    ]) {
      await expectReply(await deliver(payload), 200, ignored);
    }
    expect(fetchIngress).not.toHaveBeenCalled();
    expect(runMutation).not.toHaveBeenCalled();
  });

  it("rejects invalid chapter track evidence before forwarding", async () => {
    for (const payload of [
      trackPayload({ id: "" }),
      trackPayload({ createdAt: String(now / 1000 - 301) }),
      trackPayload({ createdAt: String(now / 1000 + 1) }),
      trackPayload({ room: undefined }),
      trackPayload({
        room: { name: roomName.replace("-test-", "-development-"), sid: roomSid },
      }),
      trackPayload({ room: { name: roomName.slice(0, -1), sid: roomSid } }),
      trackPayload({ room: { name: roomName, sid: "not-a-room" } }),
      trackPayload({ participant: { sid: "not-a-participant", identity: remoteIdentity } }),
      trackPayload({ participant: { sid: remoteParticipantSid, identity: "nearby-synthetic" } }),
      trackPayload({ track: { sid: "not-a-track", type: "VIDEO", source: "CAMERA" } }),
      trackPayload({ track: { sid: remoteCamera, type: "VIDEO", source: "SCREEN_SHARE" } }),
      trackPayload({ track: { sid: remoteCamera, type: "AUDIO", source: "CAMERA" } }),
      trackPayload({ track: { sid: remoteCamera, source: "UNKNOWN" } }),
    ]) {
      await expectReply(await deliver(payload), 400, {
        ok: false,
        error: "invalid_track_event",
      });
    }
    expect(fetchIngress).not.toHaveBeenCalled();
    expect(runMutation).not.toHaveBeenCalled();
  });

  it("rejects invalid chapter egress evidence before forwarding", async () => {
    for (const payload of [
      egressPayload({}, { event: "egress_ended" }),
      egressPayload({ status: "EGRESS_COMPLETE" }, { event: "egress_started" }),
      egressPayload({}, { egressInfo: undefined }),
      egressPayload({ egressId: "not-an-egress" }),
      egressPayload({ track: { roomName, trackId: "not-a-track" } }),
      egressPayload({ roomId: "not-a-room" }),
      egressPayload({ status: 9 }),
      egressPayload({ roomId: "RM_other" }, { room: { name: roomName, sid: roomSid } }),
      egressPayload({ roomName: roomName.replace("-test-", "-development-") }),
      egressPayload({}, { createdAt: String(now / 1000 - 301) }),
      egressPayload({}, { createdAt: String(now / 1000 + 1) }),
    ]) {
      await expectReply(await deliver(payload), 400, {
        ok: false,
        error: "invalid_egress_event",
      });
    }
    expect(fetchIngress).not.toHaveBeenCalled();
    expect(runMutation).not.toHaveBeenCalled();
  });

  it("rejects unsigned, tampered, expired and malformed signatures before forwarding", async () => {
    const body = JSON.stringify(trackPayload());
    for (const [payload, authorization] of [
      [body, null],
      [body + " ", signature(body)],
      [body, signature(body, { issuer: "wrong-project" })],
      [body, signature(body, { expires: now / 1000 - 10 })],
      [body, signature(body).slice(0, -2)],
      ["{", signature("{")],
    ] as const) {
      await expectReply(await webhook(payload, authorization), 401, {
        ok: false,
        error: "invalid_webhook",
      });
    }
    expect(fetchIngress).not.toHaveBeenCalled();
    expect(runMutation).not.toHaveBeenCalled();
  });

  it.each(["production", "preview", undefined])(
    "denies APP_ENV=%s at both boundaries",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment);
      const denial = { ok: false, error: "not_found" };
      await expectReply(await deliver(trackPayload()), 404, denial);
      await expectReply(await deliver(egressPayload()), 404, denial);
      await expectReply(
        await directIngress(
          JSON.stringify(trackPayload({ room: { name: roomName, sid: roomSid } })),
        ),
        404,
        denial,
      );
      expect(fetchIngress).not.toHaveBeenCalled();
      expect(runMutation).not.toHaveBeenCalled();
    },
  );

  it("bounds and normalizes direct ingress before the mutation", async () => {
    const validPublished = {
      eventId: "EV_direct_publish",
      occurredAt: now,
      roomName,
      roomSid,
      kind: "published",
      identity: remoteIdentity,
      participantSid: remoteParticipantSid,
      trackSid: remoteCamera,
      source: "camera",
    } as const;
    const validEgress = {
      eventId: "EV_direct_egress",
      occurredAt: now,
      roomName,
      roomSid,
      kind: "egress",
      egressId,
      trackSid: remoteCamera,
      phase: "active",
    } as const;

    await expectReply(
      await directIngress(JSON.stringify(validPublished), segmentPath, "wrong"),
      401,
      { ok: false, error: "unauthorized" },
    );
    await expectReply(await directIngress("é".repeat(1025)), 413, {
      ok: false,
      error: "event_too_large",
    });
    for (const body of [
      "{",
      JSON.stringify({ ...validPublished, extra: true }),
      JSON.stringify({ ...validPublished, occurredAt: now + 1 }),
      JSON.stringify({ ...validPublished, occurredAt: now - 301_000 }),
      JSON.stringify({ ...validPublished, source: 1 }),
      JSON.stringify({ ...validPublished, identity: "nearby-synthetic" }),
      JSON.stringify({ ...validPublished, participantSid: 1 }),
      JSON.stringify({ ...validPublished, kind: "egress" }),
      JSON.stringify({ ...validEgress, phase: "EGRESS_ACTIVE" }),
      JSON.stringify({ ...validEgress, identity: remoteIdentity }),
      JSON.stringify({
        ...validPublished,
        roomName: roomName.replace("-test-", "-development-"),
      }),
    ]) {
      await expectReply(await directIngress(body), 400, {
        ok: false,
        error: "invalid_segment_event",
      });
    }
    expect(runMutation).not.toHaveBeenCalled();

    runMutation.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expectEmpty(await directIngress(JSON.stringify(validPublished)), 200);
    await expectEmpty(await directIngress(JSON.stringify(validEgress)), 204);
    expect(runMutation.mock.calls).toEqual([
      ["chapterSegments:ingest", validPublished],
      ["chapterSegments:ingest", validEgress],
    ]);
  });

  it("preserves duplicate identity, isolates wrong environments, and retries transient failures", async () => {
    const published = trackPayload();
    runMutation.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expectReply(await deliver(published), 200, { ok: true });
    await expectReply(await deliver(published), 200, { ok: true, ignored: true });
    expect(runMutation.mock.calls).toEqual([
      [
        "chapterSegments:ingest",
        {
          eventId: "EV_track_published",
          occurredAt: now,
          roomName,
          roomSid,
          kind: "published",
          identity: remoteIdentity,
          participantSid: remoteParticipantSid,
          trackSid: remoteCamera,
          source: "camera",
        },
      ],
      [
        "chapterSegments:ingest",
        {
          eventId: "EV_track_published",
          occurredAt: now,
          roomName,
          roomSid,
          kind: "published",
          identity: remoteIdentity,
          participantSid: remoteParticipantSid,
          trackSid: remoteCamera,
          source: "camera",
        },
      ],
    ]);

    vi.stubEnv("APP_ENV", "development");
    await expectReply(await deliver(trackPayload({ id: "EV_wrong_environment" })), 400, {
      ok: false,
      error: "invalid_track_event",
    });
    await expectReply(
      await directIngress(
        JSON.stringify({
          eventId: "EV_wrong_environment_direct",
          occurredAt: now,
          roomName,
          roomSid,
          kind: "published",
          identity: remoteIdentity,
          participantSid: remoteParticipantSid,
          trackSid: remoteCamera,
          source: "camera",
        }),
      ),
      400,
      { ok: false, error: "invalid_segment_event" },
    );
    vi.stubEnv("APP_ENV", "test");

    fetchIngress.mockRejectedValueOnce(new Error(privateMarker));
    await expectReply(await deliver(trackPayload({ id: "EV_retry" })), 502, {
      ok: false,
      error: "segment_delivery_failed",
    });
    runMutation.mockRejectedValueOnce(new ConvexError(privateMarker));
    await expectReply(await deliver(trackPayload({ id: "EV_rejected" })), 400, {
      ok: false,
      error: "invalid_track_event",
    });
    runMutation.mockRejectedValueOnce(new ConvexError(privateMarker));
    await expectReply(await deliver(egressPayload({}, { id: "EV_egress_rejected" })), 400, {
      ok: false,
      error: "invalid_egress_event",
    });
    runMutation.mockRejectedValueOnce(new Error(privateMarker));
    await expectReply(await deliver(trackPayload({ id: "EV_unavailable" })), 502, {
      ok: false,
      error: "segment_delivery_failed",
    });
    expect(String(runMutation.mock.calls.at(-1)?.[1])).not.toContain(privateMarker);
  });

  it("fails closed when the dedicated ingress credential is missing", async () => {
    vi.stubEnv("LIVEKIT_LOBBY_INGRESS_SECRET", "short");
    await expectReply(await deliver(trackPayload()), 503, {
      ok: false,
      error: "presence_unavailable",
    });
    expect(fetchIngress).not.toHaveBeenCalled();
    expect(runMutation).not.toHaveBeenCalled();
  });
});
