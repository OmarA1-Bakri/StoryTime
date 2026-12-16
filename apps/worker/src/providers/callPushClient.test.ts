import { describe, expect, it, vi } from "vitest";
import { runCallNotificationCycle } from "../callNotificationRunner";
import { createCallNotificationClient } from "./callNotificationClient";
import { createCallPushClient } from "./callPushClient";

const SITE = "https://synthetic.convex.site";
const SECRET = "synthetic-worker-credential-for-tests-only";
const ERROR = "call_notification_service_request_failed";
const NOW = 1_800_000_000_000;
const REFERENCE = `pushref_${"a".repeat(32)}`;
const ROTATED = `pushref_${"b".repeat(32)}`;
const TOKEN = "ExpoPushToken[synthetic-only]";
const TICKET = "d148dac5-92fb-402e-970e-150c23718e63";
const TARGET = { environment: "test", pushTokenRef: REFERENCE } as const;
const DESTINATION = { environment: "test", token: TOKEN } as const;
const FENCE = { jobId: "synthetic_job", version: 1, workerId: "synthetic_worker" };
const LEASE = { ...FENCE, version: 2, leaseExpiresAt: NOW + 10_000 };
const PREPARED = {
  ...LEASE,
  version: 3,
  idempotencyKey: "call_notification:synthetic_call:synthetic_device",
  pushTokenRef: REFERENCE,
  notification: {
    title: "StoryTime",
    body: "You have an incoming call.",
    data: {
      kind: "incoming_call",
      version: 1,
      environment: "test",
      callId: "synthetic_call",
      expiresAt: NOW + 30_000,
    },
  },
};

function config(fetchRequest: typeof fetch, signal?: AbortSignal) {
  return { siteUrl: SITE, secret: SECRET, environment: "test" as const, fetchRequest, signal };
}

function privateJson(value: unknown) {
  return Response.json(value, { headers: { "cache-control": "no-store" } });
}

function pendingRequest() {
  let started!: (signal: AbortSignal | null | undefined) => void;
  const startedSignal = new Promise<AbortSignal | null | undefined>((resolve) => {
    started = resolve;
  });
  const fetchRequest = vi.fn<typeof fetch>((_, init) => {
    started(init?.signal);
    return new Promise<Response>(() => {});
  });
  return { startedSignal, fetchRequest };
}

function cycle(
  options: {
    destination?: typeof DESTINATION | null;
    resolve?: typeof fetch;
    rotateBeforeAuthorization?: boolean;
    rotateBeforeHeartbeat?: boolean;
    unregistered?: boolean;
    rotateBeforeClear?: boolean;
  } = {},
) {
  const cancellation = new AbortController();
  const order: string[] = [];
  const privateRequestValid: boolean[] = [];
  const receipts: unknown[] = [];
  let currentReference: string | undefined = REFERENCE;
  const service = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const operation = url.pathname.split("/").at(-1)!;
    const body = JSON.parse(String(init?.body));
    order.push(operation);

    if (operation === "resolve" || operation === "compare-clear") {
      const headers = new Headers(init?.headers);
      privateRequestValid.push(
        url.href === `${SITE}/internal/call-notification/${operation}` &&
          init?.method === "POST" &&
          init.cache === "no-store" &&
          init.redirect === "error" &&
          init.signal instanceof AbortSignal &&
          headers.get("authorization") === `Bearer ${SECRET}` &&
          headers.get("content-type") === "application/json" &&
          Object.keys(body).sort().join(",") === "environment,pushTokenRef" &&
          body.environment === TARGET.environment &&
          body.pushTokenRef === TARGET.pushTokenRef,
      );
    }

    switch (operation) {
      case "list-due":
        return Response.json([{ jobId: FENCE.jobId, version: FENCE.version }]);
      case "claim":
        return Response.json(LEASE);
      case "prepare":
        return Response.json(PREPARED);
      case "resolve":
        return options.resolve
          ? options.resolve(input, init)
          : privateJson(options.destination === undefined ? DESTINATION : options.destination);
      case "authorize-dispatch":
        if (options.rotateBeforeAuthorization) currentReference = ROTATED;
        return Response.json(
          currentReference === PREPARED.pushTokenRef ? { ...LEASE, version: 4 } : null,
        );
      case "heartbeat":
        if (options.rotateBeforeHeartbeat) currentReference = ROTATED;
        return Response.json(
          currentReference === PREPARED.pushTokenRef && body.version === 4
            ? { ...LEASE, version: 5 }
            : null,
        );
      case "compare-clear": {
        if (options.rotateBeforeClear) currentReference = ROTATED;
        const matched = currentReference === body.pushTokenRef;
        if (matched) currentReference = undefined;
        return privateJson(matched);
      }
      case "receipt":
        receipts.push(body);
        return Response.json(null);
      default:
        throw new Error("unexpected synthetic service operation");
    }
  });
  const expo = vi.fn<typeof fetch>(async () => {
    order.push("send");
    return Response.json({
      data: options.unregistered
        ? { status: "error", details: { error: "DeviceNotRegistered" } }
        : { status: "ok", id: TICKET },
    });
  });
  const persistTicket = vi.fn(async () => {
    order.push("persist");
  });
  const serviceConfig = config(service);
  const run = () =>
    runCallNotificationCycle(
      {
        ...createCallPushClient(serviceConfig),
        queue: createCallNotificationClient(serviceConfig),
        environment: "test",
        workerId: FENCE.workerId,
        fetchRequest: expo,
        persistTicket,
        now: () => NOW,
      },
      cancellation.signal,
    );

  return {
    run,
    cancellation,
    order,
    privateRequestValid,
    receipts,
    expo,
    persistTicket,
    referenceState: () =>
      currentReference === ROTATED ? "rotated" : currentReference ? "original" : "cleared",
  };
}

describe("call push private destinations through the notification runner", () => {
  const resolutionSteps = ["list-due", "claim", "prepare", "resolve"];

  it("resolves the destination, authorizes one send, and stores an accepted ticket", async () => {
    const f = cycle();
    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.order).toEqual([
      ...resolutionSteps,
      "authorize-dispatch",
      "heartbeat",
      "send",
      "persist",
      "receipt",
    ]);
    expect(f.privateRequestValid).toEqual([true]);
    expect(JSON.parse(String(f.expo.mock.calls[0]?.[1]?.body)).to === TOKEN).toBe(true);
    expect(f.persistTicket).toHaveBeenCalledTimes(1);
    expect(f.receipts).toEqual([
      { ...FENCE, version: 5, environment: "test", outcome: "accepted" },
    ]);
  });

  it("stops a resolved destination from sending when rotation invalidates authorization", async () => {
    const f = cycle({ rotateBeforeAuthorization: true });
    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.order).toEqual([...resolutionSteps, "authorize-dispatch"]);
    expect(f.referenceState()).toBe("rotated");
    expect(f.expo.mock.calls).toHaveLength(0);
  });

  it("stops a null destination before authorization", async () => {
    const f = cycle({ destination: null });
    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.order).toEqual(resolutionSteps);
  });

  it("stops a resolved destination when rotation invalidates the authorized fence", async () => {
    const f = cycle({ rotateBeforeHeartbeat: true });
    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.order).toEqual([...resolutionSteps, "authorize-dispatch", "heartbeat"]);
    expect(f.referenceState()).toBe("rotated");
    expect(f.expo).not.toHaveBeenCalled();
    expect(f.persistTicket).not.toHaveBeenCalled();
    expect(f.receipts).toEqual([]);
  });

  it.each([false, true])(
    "compare-clears an unregistered destination with rotation=%s",
    async (rotateBeforeClear) => {
      const f = cycle({ unregistered: true, rotateBeforeClear });
      expect(await f.run()).toEqual({ examined: 1, failed: 0 });
      expect(f.order).toEqual([
        ...resolutionSteps,
        "authorize-dispatch",
        "heartbeat",
        "send",
        "compare-clear",
        "receipt",
      ]);
      expect(f.privateRequestValid).toEqual([true, true]);
      expect(f.referenceState()).toBe(rotateBeforeClear ? "rotated" : "cleared");
      expect(f.persistTicket.mock.calls).toHaveLength(0);
      expect(f.receipts).toEqual([
        { ...FENCE, version: 5, environment: "test", outcome: "unknown" },
      ]);
    },
  );

  it("cancels an in-flight resolve during the runner cycle", async () => {
    const pending = pendingRequest();
    const f = cycle({ resolve: pending.fetchRequest });
    const result = f.run();
    const active = await pending.startedSignal;
    f.cancellation.abort();
    expect(await result).toEqual({ examined: 1, failed: 0 });
    expect(active?.aborted).toBe(true);
    expect(f.order).toEqual(resolutionSteps);
  });

  it.each([
    [
      "malformed JSON",
      () => new Response("{", { headers: { "content-type": "application/json" } }),
    ],
    ["wrong environment", () => privateJson({ ...DESTINATION, environment: "development" })],
    ["invalid token format", () => privateJson({ ...DESTINATION, token: "invalid" })],
    ["extra fields", () => privateJson({ ...DESTINATION, extra: true })],
  ] as const)("stops before authorization on %s", async (_, reply) => {
    const f = cycle({ resolve: async () => reply() });
    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.order).toEqual(resolutionSteps);
  });
});

describe("call push private transport", () => {
  it("rejects unsafe origins, environments and credentials before making a request", () => {
    const transport = vi.fn<typeof fetch>();
    for (const siteUrl of [
      "http://synthetic.convex.site",
      "https://synthetic.invalid",
      `${SITE}/path`,
    ]) {
      expect(() => createCallPushClient({ ...config(transport), siteUrl })).toThrow(
        "call_notification_service_configuration_invalid",
      );
    }
    expect(() =>
      createCallPushClient({ ...config(transport), environment: "production" as "test" }),
    ).toThrow("call_notification_service_configuration_invalid");
    expect(() => createCallPushClient({ ...config(transport), secret: "short" })).toThrow(
      "call_notification_service_configuration_invalid",
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it("allows the queue's development loopback configuration", async () => {
    const transport = vi.fn<typeof fetch>(async () => privateJson(null));
    const siteUrl = "http://127.0.0.1:3211";
    const client = createCallPushClient({
      ...config(transport),
      siteUrl,
      environment: "development",
    });
    const result = await client.resolveToken(
      { ...TARGET, environment: "development" },
      new AbortController().signal,
    );
    expect(result).toBeNull();
    expect(String(transport.mock.calls[0]?.[0])).toBe(
      `${siteUrl}/internal/call-notification/resolve`,
    );
  });

  it("rejects invalid, cross-environment and extended targets before transport", async () => {
    const transport = vi.fn<typeof fetch>();
    const client = createCallPushClient(config(transport));
    const signal = new AbortController().signal;
    const extended = { ...TARGET, token: TOKEN };
    await expect(client.resolveToken(extended, signal)).rejects.toThrow(ERROR);
    await expect(
      client.resolveToken({ ...TARGET, environment: "development" }, signal),
    ).rejects.toThrow(ERROR);
    await expect(
      client.clearUnregisteredReference({ ...TARGET, pushTokenRef: REFERENCE.toUpperCase() }),
    ).rejects.toThrow(ERROR);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ["non-boolean clear reply", () => privateJson({ cleared: true })],
    ["redirect response", () => Response.redirect(SITE)],
    ["non-200 success", () => Response.json(true, { status: 201 })],
    ["non-JSON body", () => new Response("true")],
    ["oversized body", () => privateJson("a".repeat(16_384))],
    [
      "oversized declared length",
      () => Response.json(true, { headers: { "content-length": "16385" } }),
    ],
    [
      "invalid UTF-8",
      () => new Response(Uint8Array.of(0xff), { headers: { "content-type": "application/json" } }),
    ],
  ] as const)("rejects a %s in a single attempt with a sanitized error", async (_, reply) => {
    const transport = vi.fn<typeof fetch>(async () => reply());
    await expect(
      createCallPushClient(config(transport)).clearUnregisteredReference(TARGET),
    ).rejects.toThrow(ERROR);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("drops transport error details and the error cause", async () => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error(SECRET));
    const client = createCallPushClient(config(transport));
    const error: unknown = await client
      .resolveToken(TARGET, new AbortController().signal)
      .catch((failure: unknown) => failure);
    expect(error instanceof Error && error.message === ERROR && error.cause === undefined).toBe(
      true,
    );
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("cancels an open response body with the configured signal", async () => {
    const cancellation = new AbortController();
    const cancelBody = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel: cancelBody });
    const read = vi.spyOn(body, "getReader");
    const transport = vi.fn<typeof fetch>(
      async () => new Response(body, { headers: { "content-type": "application/json" } }),
    );
    const client = createCallPushClient(config(transport, cancellation.signal));
    const result = client.clearUnregisteredReference(TARGET);
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    cancellation.abort();
    await expect(result).rejects.toThrow(ERROR);
    expect(cancelBody).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("bounds compare-clear even when the transport ignores the deadline", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      const pending = pendingRequest();
      const result = createCallPushClient(config(pending.fetchRequest)).clearUnregisteredReference(
        TARGET,
      );
      const signal = await pending.startedSignal;
      expect(timeout).toHaveBeenCalledWith(2_000);
      deadline.abort();
      await expect(result).rejects.toThrow(ERROR);
      expect(signal?.aborted).toBe(true);
      expect(pending.fetchRequest).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });
});
