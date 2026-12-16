import { describe, expect, it, vi } from "vitest";
import {
  createExpoCallNotifications,
  type CallPrompt,
  type PreparedCallPrompt,
} from "./callNotifications";

const NOW = 1_800_000_000_000;
const REFERENCE = "pushref_0123456789abcdef0123456789abcdef";
const TOKEN = "ExpoPushToken[synthetic-only]";
const TICKET = "d148dac5-92fb-402e-970e-150c23718e63";
const SEND_URL = "https://exp.host/--/api/v2/push/send";
const RECEIPT_URL = "https://exp.host/--/api/v2/push/getReceipts";

function prepared(overrides: Partial<CallPrompt> = {}): PreparedCallPrompt {
  return {
    pushTokenRef: REFERENCE,
    dispatchKey: "call-notification:opaque-job:4",
    notification: {
      kind: "incoming_call",
      version: 1,
      environment: "test",
      callId: "synthetic_call",
      expiresAt: NOW + 59_999,
      ...overrides,
    },
  };
}

function fixture(environment: "development" | "test" = "test") {
  const cancellation = new AbortController();
  const deadline = new AbortController();
  const now = vi.fn(() => NOW);
  const resolveToken = vi.fn(
    async (): Promise<{ environment: "development" | "test"; token: string } | null> => ({
      environment,
      token: TOKEN,
    }),
  );
  const confirmDispatch = vi.fn(async () => true);
  const fetchRequest = vi.fn<typeof fetch>(async () =>
    Response.json({ data: [{ status: "ok", id: TICKET }] }),
  );
  const adapter = createExpoCallNotifications({
    environment,
    resolveToken,
    confirmDispatch,
    fetchRequest,
    now,
    deadlineSignal: () => deadline.signal,
  });
  return { adapter, cancellation, deadline, now, resolveToken, confirmDispatch, fetchRequest };
}

describe("Expo call prompt submission", () => {
  it.each(["test", "development"] as const)(
    "sends only fixed generic %s data after final authorization",
    async (environment) => {
      const f = fixture(environment);
      const input = prepared({ environment });
      await expect(f.adapter.send(input, f.cancellation.signal)).resolves.toEqual({
        outcome: "accepted",
        ticketId: TICKET,
      });
      expect(f.resolveToken).toHaveBeenCalledTimes(1);
      expect(f.resolveToken).toHaveBeenCalledWith(
        { environment, pushTokenRef: REFERENCE },
        expect.any(AbortSignal),
      );
      expect(f.confirmDispatch).toHaveBeenCalledTimes(1);
      expect(f.confirmDispatch).toHaveBeenCalledWith(input, expect.any(AbortSignal));
      expect(f.resolveToken.mock.invocationCallOrder[0]).toBeLessThan(
        f.confirmDispatch.mock.invocationCallOrder[0]!,
      );
      expect(f.confirmDispatch.mock.invocationCallOrder[0]).toBeLessThan(
        f.fetchRequest.mock.invocationCallOrder[0]!,
      );
      expect(f.fetchRequest).toHaveBeenCalledTimes(1);
      expect(f.fetchRequest).toHaveBeenCalledWith(SEND_URL, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          to: TOKEN,
          title: "StoryTime",
          body: "You have an incoming call.",
          expiration: (NOW + 59_000) / 1_000,
          data: input.notification,
        }),
        cache: "no-store",
        redirect: "error",
        signal: expect.any(AbortSignal),
      });
    },
  );

  it.each([
    { ...prepared(), pushTokenRef: TOKEN },
    { ...prepared(), dispatchKey: "https://example.invalid" },
    prepared({ environment: "development" }),
    prepared({ callId: "call@fixture.invalid" }),
    prepared({ expiresAt: Infinity }),
    prepared({ expiresAt: NOW + 60_001 }),
    { ...prepared(), notification: { ...prepared().notification, childName: "synthetic" } },
    { ...prepared(), notification: { ...prepared().notification, version: 2 } },
  ])("rejects invalid input before resolving a token", async (input) => {
    const f = fixture();
    await expect(f.adapter.send(input, f.cancellation.signal)).resolves.toEqual({
      outcome: "skipped",
      reason: "invalid",
    });
    expect(f.resolveToken).not.toHaveBeenCalled();
    expect(f.confirmDispatch).not.toHaveBeenCalled();
    expect(f.fetchRequest).not.toHaveBeenCalled();
  });

  it("refuses production configuration at runtime", () => {
    expect(() =>
      createExpoCallNotifications({
        environment: "production" as "test",
        resolveToken: vi.fn(),
        confirmDispatch: vi.fn(),
        fetchRequest: vi.fn(),
      }),
    ).toThrow("call_notification_environment_invalid");
  });

  it.each([NOW - 1, NOW, NOW + 999])(
    "skips prompts that cannot survive provider expiration rounding",
    async (expiresAt) => {
      const f = fixture();
      await expect(f.adapter.send(prepared({ expiresAt }), f.cancellation.signal)).resolves.toEqual(
        { outcome: "skipped", reason: "expired" },
      );
      expect(f.resolveToken).not.toHaveBeenCalled();
      expect(f.fetchRequest).not.toHaveBeenCalled();
    },
  );

  it("rechecks expiration after the final authority check", async () => {
    const f = fixture();
    f.confirmDispatch.mockImplementationOnce(async () => {
      f.now.mockReturnValue(NOW + 59_999);
      return true;
    });
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "skipped",
      reason: "expired",
    });
    expect(f.fetchRequest).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { environment: "development" as const, token: TOKEN },
    { environment: "test" as const, token: REFERENCE },
  ])("rejects invalid or cross-environment resolutions before authorization", async (target) => {
    const f = fixture();
    f.resolveToken.mockResolvedValueOnce(target);
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "skipped",
      reason: "target_unavailable",
    });
    expect(f.confirmDispatch).not.toHaveBeenCalled();
    expect(f.fetchRequest).not.toHaveBeenCalled();
  });

  it("can retry a resolver failure because no Expo request started", async () => {
    const f = fixture();
    f.resolveToken.mockRejectedValueOnce(new Error(TOKEN));
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "retryable",
      reason: "resolver_unavailable",
    });
    expect(f.fetchRequest).not.toHaveBeenCalled();
  });

  it("times out a stalled resolver before authorization or transport", async () => {
    const f = fixture();
    f.resolveToken.mockImplementationOnce(() => {
      f.deadline.abort(TOKEN);
      return new Promise(() => undefined);
    });
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "retryable",
      reason: "resolver_unavailable",
    });
    expect(f.confirmDispatch).not.toHaveBeenCalled();
    expect(f.fetchRequest).not.toHaveBeenCalled();
  });

  it("fails closed on denied or failed final authorization", async () => {
    const f = fixture();
    f.confirmDispatch.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error(TOKEN));
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
        outcome: "skipped",
        reason: "dispatch_denied",
      });
    }
    expect(f.fetchRequest).not.toHaveBeenCalled();
  });

  it("honors cancellation arriving during final authorization", async () => {
    const f = fixture();
    f.confirmDispatch.mockImplementationOnce(async () => {
      f.cancellation.abort(TOKEN);
      return true;
    });
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "skipped",
      reason: "dispatch_denied",
    });
    expect(f.fetchRequest).not.toHaveBeenCalled();
  });

  it("submits only the contender authorized by the one-shot fence", async () => {
    const f = fixture();
    f.confirmDispatch.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const first = f.adapter.send(prepared(), f.cancellation.signal);
    const second = f.adapter.send(prepared(), f.cancellation.signal);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { outcome: "accepted", ticketId: TICKET },
      { outcome: "skipped", reason: "dispatch_denied" },
    ]);
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("accepts the documented single-message ticket object", async () => {
    const f = fixture();
    f.fetchRequest.mockResolvedValueOnce(Response.json({ data: { status: "ok", id: TICKET } }));
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "accepted",
      ticketId: TICKET,
    });
  });

  it("classifies explicit request rate rejection as retryable without sending again", async () => {
    const f = fixture();
    f.fetchRequest.mockResolvedValueOnce(
      Response.json({ errors: [{ code: "TOO_MANY_REQUESTS", message: TOKEN }] }, { status: 429 }),
    );
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "retryable",
      reason: "rate_limited",
    });
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("isolates unregistered-device evidence from token-bearing provider messages", async () => {
    const f = fixture();
    f.fetchRequest.mockResolvedValueOnce(
      Response.json({
        data: [
          {
            status: "error",
            message: TOKEN,
            details: { error: "DeviceNotRegistered", token: TOKEN },
          },
        ],
      }),
    );
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "unregistered",
    });
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["network", () => Promise.reject(new Error(TOKEN))],
    ["gateway 429", () => Promise.resolve(Response.json({}, { status: 429 }))],
    [
      "server error",
      () =>
        Promise.resolve(
          Response.json({ errors: [{ code: "TOO_MANY_REQUESTS" }] }, { status: 503 }),
        ),
    ],
    ["malformed", () => Promise.resolve(new Response(TOKEN))],
    ["oversized", () => Promise.resolve(new Response(" ".repeat(8_193)))],
    ["invalid ticket", () => Promise.resolve(Response.json({ data: { status: "ok", id: TOKEN } }))],
    [
      "conflicting evidence",
      () =>
        Promise.resolve(
          Response.json(
            { data: { status: "ok", id: TICKET }, errors: [{ code: "TOO_MANY_REQUESTS" }] },
            { status: 429 },
          ),
        ),
    ],
    [
      "extra ticket",
      () =>
        Promise.resolve(
          Response.json({
            data: [
              { status: "ok", id: TICKET },
              { status: "ok", id: TICKET },
            ],
          }),
        ),
    ],
  ] as const)("returns unknown for %s without resending", async (_, createResponse) => {
    const f = fixture();
    f.fetchRequest.mockImplementationOnce(createResponse);
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "unknown",
    });
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("returns unknown when the deadline interrupts an in-flight send", async () => {
    const f = fixture();
    f.fetchRequest.mockImplementationOnce(() => {
      f.deadline.abort(TOKEN);
      return new Promise(() => undefined);
    });
    await expect(f.adapter.send(prepared(), f.cancellation.signal)).resolves.toEqual({
      outcome: "unknown",
    });
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
  });
});

describe("Expo call prompt receipts", () => {
  it.each([
    [{}, "pending"],
    [{ [TICKET]: { status: "ok" } }, "provider_accepted"],
    [
      { [TICKET]: { status: "error", message: TOKEN, details: { error: "DeviceNotRegistered" } } },
      "unregistered",
    ],
    [
      { [TICKET]: { status: "error", message: TOKEN, details: { error: "MessageRateExceeded" } } },
      "provider_rejected",
    ],
    [{ ["other"]: { status: "ok" } }, "unavailable"],
    [{ [TICKET]: { status: "ok", details: { error: "DeviceNotRegistered" } } }, "unavailable"],
    [{ [TICKET]: { status: "error" } }, "unavailable"],
  ] as const)("returns only the normalized receipt outcome", async (data, outcome) => {
    const f = fixture();
    f.fetchRequest.mockResolvedValueOnce(Response.json({ data }));
    await expect(f.adapter.getReceipt(TICKET, f.cancellation.signal)).resolves.toEqual({
      outcome,
    });
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
    expect(f.fetchRequest).toHaveBeenCalledWith(
      RECEIPT_URL,
      expect.objectContaining({ body: JSON.stringify({ ids: [TICKET] }) }),
    );
    expect(f.resolveToken).not.toHaveBeenCalled();
    expect(f.confirmDispatch).not.toHaveBeenCalled();
  });

  it("rejects invalid ticket identifiers before network access", async () => {
    const f = fixture();
    await expect(f.adapter.getReceipt(TOKEN, f.cancellation.signal)).resolves.toEqual({
      outcome: "unavailable",
    });
    expect(f.fetchRequest).not.toHaveBeenCalled();
  });

  it("returns unavailable when the deadline interrupts receipt body reading", async () => {
    const f = fixture();
    const bodyCancelled = vi.fn();
    f.fetchRequest.mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream(
            {
              pull() {
                f.deadline.abort(TOKEN);
              },
              cancel: bodyCancelled,
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    await expect(f.adapter.getReceipt(TICKET, f.cancellation.signal)).resolves.toEqual({
      outcome: "unavailable",
    });
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
    expect(bodyCancelled).toHaveBeenCalledTimes(1);
  });
});
