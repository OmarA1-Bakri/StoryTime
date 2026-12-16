import { describe, expect, it, vi } from "vitest";
import { runCallNotificationCycle } from "../callNotificationRunner";
import { createCallNotificationClient } from "./callNotificationClient";

const NOW = 1_800_000_000_000;
const TICKET = "d148dac5-92fb-402e-970e-150c23718e63";
const SECRET = "synthetic-queue-secret-for-tests-only";
const ERROR = "call_notification_service_request_failed";
const SITE = "https://synthetic.convex.site";
const FENCE = { jobId: "synthetic_job", version: 1, workerId: "synthetic_worker" };
const LEASE = { ...FENCE, version: 2, leaseExpiresAt: NOW + 10_000 };
const PREPARED = {
  ...LEASE,
  version: 3,
  idempotencyKey: "call_notification:synthetic_call:synthetic_device",
  pushTokenRef: "pushref_0123456789abcdef0123456789abcdef",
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
const AUTHORIZED = { ...LEASE, version: 4 };

function client(fetchRequest: typeof fetch, signal?: AbortSignal) {
  return createCallNotificationClient({
    siteUrl: SITE,
    secret: SECRET,
    environment: "test",
    signal,
    fetchRequest,
  });
}

function cycle(authorization: "received" | "lost" | "malformed") {
  const cancellation = new AbortController();
  const order: string[] = [];
  const requests: unknown[] = [];
  let state: "due" | "claimed" | "prepared" | "authorized" | "accepted" | "unknown" = "due";
  const fetchQueue = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname.split("/").at(-1)!;
    order.push(path);
    requests.push([String(input), JSON.parse(String(init?.body)), init]);
    if (path === "list-due") {
      return Response.json(state === "due" ? [{ jobId: FENCE.jobId, version: 1 }] : []);
    }
    if (path === "claim" && state === "due") {
      state = "claimed";
      return Response.json(LEASE);
    }
    if (path === "prepare" && state === "claimed") {
      state = "prepared";
      return Response.json(PREPARED);
    }
    if (path === "authorize-dispatch" && state === "prepared") {
      state = "authorized";
      if (authorization === "lost") throw new Error(SECRET);
      if (authorization === "malformed") {
        return Response.json({ ...AUTHORIZED, version: PREPARED.version });
      }
      return Response.json(AUTHORIZED);
    }
    if (path === "heartbeat" && state === "authorized") {
      return Response.json({ ...AUTHORIZED, version: 5 });
    }
    if (path === "receipt" && state === "authorized") {
      state = "accepted";
      return Response.json(null);
    }
    throw new Error("Unexpected queue request");
  });
  const fetchExpo = vi.fn<typeof fetch>(async () => {
    order.push("send");
    return Response.json({ data: { status: "ok", id: TICKET } });
  });
  const persistTicket = vi.fn(async () => {
    order.push("persist");
  });
  const run = () =>
    runCallNotificationCycle(
      {
        workerId: FENCE.workerId,
        environment: "test",
        queue: client(fetchQueue, cancellation.signal),
        fetchRequest: fetchExpo,
        persistTicket,
        clearUnregisteredReference: async () => {},
        resolveToken: async () => {
          order.push("resolve");
          return { environment: "test", token: "ExpoPushToken[synthetic-only]" };
        },
        now: () => NOW,
      },
      cancellation.signal,
    );
  return {
    run,
    order,
    requests,
    fetchExpo,
    persistTicket,
    state: () => state,
    expireLease: () => {
      if (state === "authorized") state = "unknown";
    },
  };
}

describe("HTTP call notification cycle", () => {
  it("uses the returned fence at each step and records the accepted dispatch", async () => {
    const f = cycle("received");
    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.order).toEqual([
      "list-due",
      "claim",
      "prepare",
      "resolve",
      "authorize-dispatch",
      "heartbeat",
      "send",
      "persist",
      "receipt",
    ]);
    const request = (path: string, args: object) => [
      SITE + "/internal/call-notification/" + path,
      { environment: "test", ...args },
      expect.objectContaining({
        method: "POST",
        headers: { authorization: "Bearer " + SECRET, "content-type": "application/json" },
        cache: "no-store",
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    ];
    expect(f.requests).toEqual([
      request("list-due", {}),
      request("claim", FENCE),
      request("prepare", { ...FENCE, version: 2 }),
      request("authorize-dispatch", { ...FENCE, version: 3 }),
      request("heartbeat", { ...FENCE, version: 4 }),
      request("receipt", { ...FENCE, version: 5, outcome: "accepted" }),
    ]);
    expect(f.persistTicket).toHaveBeenCalledWith({
      jobId: FENCE.jobId,
      environment: "test",
      dispatchKey: PREPARED.idempotencyKey,
      pushTokenRef: PREPARED.pushTokenRef,
      expiresAt: PREPARED.notification.data.expiresAt,
      ticketId: TICKET,
    });
    expect(f.state()).toBe("accepted");
  });

  it.each(["lost", "malformed"] as const)(
    "leaves dispatch recovery to the queue after a %s authorization reply",
    async (reply) => {
      const f = cycle(reply);
      expect(await f.run()).toEqual({ examined: 1, failed: 0 });
      expect(f.state()).toBe("authorized");
      f.expireLease();
      expect(f.state()).toBe("unknown");
      expect(await f.run()).toEqual({ examined: 0, failed: 0 });
      expect(f.order).toEqual([
        "list-due",
        "claim",
        "prepare",
        "resolve",
        "authorize-dispatch",
        "list-due",
      ]);
      expect(f.fetchExpo).not.toHaveBeenCalled();
      expect(f.persistTicket).not.toHaveBeenCalled();
    },
  );
});

describe("call notification queue transport", () => {
  it("posts heartbeat and accepts only its rotated lease or null", async () => {
    const fetchQueue = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(LEASE))
      .mockResolvedValueOnce(Response.json(null));
    const queue = client(fetchQueue);
    expect(await queue.heartbeat(FENCE)).toEqual(LEASE);
    expect(await queue.heartbeat(FENCE)).toBeNull();
    expect(fetchQueue).toHaveBeenNthCalledWith(
      1,
      new URL(SITE + "/internal/call-notification/heartbeat"),
      expect.objectContaining({ body: JSON.stringify({ environment: "test", ...FENCE }) }),
    );
  });

  it.each([
    { ...LEASE, jobId: "different_job" },
    { ...LEASE, workerId: "different_worker" },
    { ...LEASE, version: 1 },
    { ...LEASE, version: 3 },
    { ...LEASE, leaseExpiresAt: 1.5 },
    { ...LEASE, token: "synthetic" },
  ])("rejects invalid heartbeat lease %# without retry", async (value) => {
    const fetchQueue = vi.fn<typeof fetch>(async () => Response.json(value));
    await expect(client(fetchQueue).heartbeat(FENCE)).rejects.toThrow(ERROR);
    expect(fetchQueue).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ...PREPARED, pushTokenRef: "ExpoPushToken[synthetic-only]" },
    { ...PREPARED, leaseExpiresAt: NOW + 40_000 },
    {
      ...PREPARED,
      notification: {
        ...PREPARED.notification,
        data: { ...PREPARED.notification.data, environment: "development" },
      },
    },
    {
      ...PREPARED,
      notification: {
        ...PREPARED.notification,
        data: { ...PREPARED.notification.data, extra: "synthetic" },
      },
    },
  ])("rejects invalid prepared notification %#", async (value) => {
    const queue = client(async () => Response.json(value));
    await expect(queue.prepare({ ...FENCE, version: 2 })).rejects.toThrow(ERROR);
  });

  it.each([
    () => Response.json({ jobs: [] }),
    () => Response.json(Array(17).fill({ jobId: FENCE.jobId, version: 1 })),
    () => Response.json([{ jobId: FENCE.jobId, version: 0 }]),
    () => new Response("["),
    () => new Response(new Uint8Array([0xff])),
    () => new Response("[]", { headers: { "content-length": "16385" } }),
    () => new Response(" ".repeat(16_385)),
    () => Response.redirect(SITE),
    () => new Response(SECRET, { status: 500 }),
  ])("sanitizes invalid listings and transport responses %#", async (response) => {
    await expect(client(async () => response()).listDue({})).rejects.toEqual(new Error(ERROR));
  });

  it("requires JSON null on receipt and never replays a failed receipt", async () => {
    const fetchQueue = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    await expect(client(fetchQueue).receipt({ ...FENCE, outcome: "unknown" })).rejects.toThrow(
      ERROR,
    );
    expect(fetchQueue).toHaveBeenCalledTimes(1);
  });

  it("rejects unsafe configuration and malformed requests before transport", async () => {
    const fetchQueue = vi.fn<typeof fetch>();
    const configuration = {
      siteUrl: SITE,
      secret: SECRET,
      environment: "test",
      fetchRequest: fetchQueue,
    } as const;
    expect(() =>
      createCallNotificationClient({ ...configuration, siteUrl: "https://example.com" }),
    ).toThrow("call_notification_service_configuration_invalid");
    expect(() => createCallNotificationClient({ ...configuration, secret: SECRET + "\n" })).toThrow(
      "call_notification_service_configuration_invalid",
    );
    expect(() =>
      // @ts-expect-error Exercise the runtime boundary with an unsupported environment.
      createCallNotificationClient({ ...configuration, environment: "production" }),
    ).toThrow("call_notification_service_configuration_invalid");
    const queue = client(fetchQueue);
    const invalidFence = { ...FENCE, environment: "development" };
    await expect(queue.claim(invalidFence)).rejects.toThrow(ERROR);
    await expect(queue.listDue({ environment: undefined as never })).rejects.toThrow(ERROR);
    expect(fetchQueue).not.toHaveBeenCalled();
  });

  it("stops a hanging fetch on deadline even if the injected transport ignores abort", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    try {
      const fetchQueue = vi.fn<typeof fetch>(() => new Promise(() => {}));
      const request = client(fetchQueue).claim(FENCE);
      expect(timeout).toHaveBeenCalledWith(2_000);
      deadline.abort(new Error(SECRET));
      await expect(request).rejects.toEqual(new Error(ERROR));
      expect(fetchQueue).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });

  it("cancels a hanging response body and skips subsequent requests after caller abort", async () => {
    const cancellation = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const fetchQueue = vi.fn<typeof fetch>(async () => new Response(body));
    const queue = client(fetchQueue, cancellation.signal);
    const result = queue.listDue({});
    await Promise.resolve();
    expect(body.locked).toBe(true);
    cancellation.abort();
    await expect(result).rejects.toThrow(ERROR);
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(queue.listDue({})).rejects.toThrow(ERROR);
    expect(fetchQueue).toHaveBeenCalledTimes(1);
  });
});
