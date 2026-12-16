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
const path = "/internal/livekit-chapter-segments";
const secret = "synthetic-egress-runtime-ingress-material";
const now = Date.UTC(2026, 11, 14, 12);
const occurredAtNs = BigInt(now) * 1_000_000n;
const legacy = {
  kind: "egress",
  phase: "stopped",
  eventId: "EV_terminal",
  occurredAt: now,
  roomName: "st-chapter-test-" + "a".repeat(40),
  roomSid: "RM_chapter",
  trackSid: "TR_camera",
  egressId: "EG_camera",
};
const stopped = {
  ...legacy,
  providerStartedAtNs: (occurredAtNs - 12_000_000_003n).toString(),
  providerEndedAtNs: (occurredAtNs + 999_999_999n).toString(),
};
const runMutation = vi.fn<(name: string, event: unknown) => Promise<boolean>>();
type ActionContext = {
  runMutation: (reference: FunctionReference<"mutation">, event: unknown) => Promise<boolean>;
};

function ingress(body: object) {
  const match = http.lookup(path, "POST");
  if (!match) throw new Error("Missing registered segment ingress route");
  const [action] = match as unknown as [
    { _handler: (ctx: ActionContext, request: Request) => Promise<Response> },
  ];
  return action._handler(
    { runMutation: (reference, event) => runMutation(getFunctionName(reference), event) },
    new Request("https://synthetic.convex.site" + path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("LIVEKIT_LOBBY_INGRESS_SECRET", secret);
  runMutation.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("registered Convex egress runtime ingress", () => {
  it.each([
    ["legacy terminal", legacy],
    ["stopped", stopped],
    [
      "failed with equal timestamps",
      { ...stopped, phase: "failed", providerStartedAtNs: stopped.providerEndedAtNs },
    ],
  ])("forwards %s evidence exactly", async (_label, event) => {
    const response = await ingress(event);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("");
    expect(runMutation.mock.calls).toEqual([["chapterSegments:ingest", event]]);
  });

  it.each([
    ["missing start", { providerStartedAtNs: undefined }],
    ["missing end", { providerEndedAtNs: undefined }],
    ["null timestamp", { providerStartedAtNs: null }],
    ["numeric timestamp", { providerEndedAtNs: 1 }],
    ["empty timestamp", { providerStartedAtNs: "" }],
    ["zero timestamp", { providerStartedAtNs: "0" }],
    ["negative timestamp", { providerStartedAtNs: "-1" }],
    ["leading zero", { providerStartedAtNs: "01" }],
    ["leading plus", { providerStartedAtNs: "+1" }],
    ["trailing newline", { providerEndedAtNs: stopped.providerEndedAtNs + "\n" }],
    ["fraction", { providerStartedAtNs: "1.5" }],
    ["oversized decimal", { providerStartedAtNs: "9".repeat(100) }],
    ["int64 overflow", { providerEndedAtNs: "9223372036854775808" }],
    ["reversed interval", { providerEndedAtNs: "1" }],
    ["next second", { providerEndedAtNs: (occurredAtNs + 1_000_000_000n).toString() }],
    ["requested phase", { phase: "requested" }],
    ["active phase", { phase: "active" }],
    ["stopping phase", { phase: "stopping" }],
    [
      "publication",
      {
        kind: "published",
        egressId: undefined,
        phase: undefined,
        identity: "chapter-remote-" + "b".repeat(40),
        participantSid: "PA_remote",
        source: "camera",
      },
    ],
  ])("rejects %s before invoking the mutation", async (_label, patch) => {
    const response = await ingress({ ...stopped, ...patch });
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: false, error: "invalid_segment_event" });
    expect(runMutation).not.toHaveBeenCalled();
  });
});
