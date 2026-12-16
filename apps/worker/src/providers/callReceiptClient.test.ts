import { afterEach, describe, expect, it, vi } from "vitest";
import { runCallNotificationCycle } from "../callNotificationRunner";
import { createCallReceiptClient } from "./callReceiptClient";

const SITE = "https://synthetic-receipt.convex.site";
const SECRET = "synthetic-worker-credential-for-fixtures";
const TICKET = "00000000-1111-2222-3333-abcdef123456";
const DUE = { receiptId: "receipt_a", version: 2 };
const FENCE = { ...DUE, workerId: "worker_1" };
const LEASE = { ...FENCE, version: 3, leaseExpiresAt: 20_000, ticketId: TICKET };
const PERSIST = {
  environment: "test" as const,
  jobId: "job_a",
  pushTokenRef: "pushref_" + "a".repeat(32),
  dispatchKey: "dispatch:job_a",
  ticketId: TICKET,
  expiresAt: 10_000,
};
const FAILED = { message: "call_receipt_service_request_failed" };

function fixture(signal?: AbortSignal) {
  const fetchRequest = vi.fn<typeof fetch>();
  const client = createCallReceiptClient({
    siteUrl: SITE,
    environment: "test",
    secret: SECRET,
    fetchRequest,
    signal,
  });
  const cancellation = new AbortController();
  return { client, fetchRequest, cancellation };
}

afterEach(() => vi.restoreAllMocks());

describe("private call receipt HTTP client", () => {
  it("persists the actual dispatch runner's accepted Expo ticket before acknowledging the job", async () => {
    const { client, fetchRequest, cancellation } = fixture();
    const { jobId, dispatchKey, pushTokenRef, expiresAt } = PERSIST;
    const lease = { jobId, workerId: FENCE.workerId, version: 2, leaseExpiresAt: expiresAt };
    const events: string[] = [];
    fetchRequest.mockImplementation(async () => {
      events.push("persist");
      return Response.json(null);
    });
    const expoFetch = vi.fn<typeof fetch>(async () => {
      events.push("send");
      return Response.json({ data: { status: "ok", id: TICKET } });
    });
    const receipt = vi.fn(async () => {
      events.push("acknowledge");
    });

    await expect(
      runCallNotificationCycle(
        {
          queue: {
            listDue: async () => [{ jobId, version: 1 }],
            claim: async () => lease,
            heartbeat: async (fence) => {
              events.push("heartbeat");
              return fence.jobId === jobId &&
                fence.workerId === lease.workerId &&
                fence.version === 4
                ? { ...lease, version: 5 }
                : null;
            },
            prepare: async () => ({
              ...lease,
              version: 3,
              idempotencyKey: dispatchKey,
              pushTokenRef,
              notification: {
                title: "StoryTime",
                body: "You have an incoming call.",
                data: {
                  kind: "incoming_call",
                  version: 1,
                  environment: "test",
                  callId: "call_a",
                  expiresAt,
                },
              },
            }),
            authorizeDispatch: async () => {
              events.push("authorize");
              return { ...lease, version: 4 };
            },
            receipt,
          },
          environment: "test",
          workerId: FENCE.workerId,
          fetchRequest: expoFetch,
          resolveToken: async () => ({
            environment: "test",
            token: "ExpoPushToken[synthetic-only]",
          }),
          clearUnregisteredReference: async () => {},
          persistTicket: client.persistTicket,
          now: () => expiresAt - 2_000,
        },
        cancellation.signal,
      ),
    ).resolves.toEqual({ examined: 1, failed: 0 });

    expect(events).toEqual(["authorize", "heartbeat", "send", "persist", "acknowledge"]);
    expect(String(fetchRequest.mock.calls[0]?.[0])).toBe(SITE + "/internal/call-receipt/persist");
    expect(JSON.parse(String(fetchRequest.mock.calls[0]?.[1]?.body))).toEqual(PERSIST);
    expect(receipt).toHaveBeenCalledWith({
      jobId,
      version: 5,
      workerId: FENCE.workerId,
      outcome: "accepted",
    });
  });

  it("uses the exact environment-scoped commands and raw responses", async () => {
    const { client, fetchRequest, cancellation } = fixture();
    fetchRequest
      .mockResolvedValueOnce(Response.json(null))
      .mockResolvedValueOnce(Response.json([DUE]))
      .mockResolvedValueOnce(Response.json(LEASE))
      .mockResolvedValueOnce(Response.json(null))
      .mockResolvedValueOnce(Response.json(null));
    const completion = { ...FENCE, version: LEASE.version, outcome: "unregistered" as const };

    await expect(client.persistTicket(PERSIST)).resolves.toBeUndefined();
    await expect(client.listDue(cancellation.signal)).resolves.toEqual([DUE]);
    await expect(client.claim(FENCE, cancellation.signal)).resolves.toEqual(LEASE);
    await expect(client.finish(completion, cancellation.signal)).resolves.toBeNull();
    await expect(client.claim(FENCE, cancellation.signal)).resolves.toBeNull();

    expect(
      fetchRequest.mock.calls.map(([url, init]) => [String(url), JSON.parse(String(init?.body))]),
    ).toEqual([
      [SITE + "/internal/call-receipt/persist", PERSIST],
      [SITE + "/internal/call-receipt/list-due", { environment: "test" }],
      [SITE + "/internal/call-receipt/claim", { ...FENCE, environment: "test" }],
      [SITE + "/internal/call-receipt/finish", { ...completion, environment: "test" }],
      [SITE + "/internal/call-receipt/claim", { ...FENCE, environment: "test" }],
    ]);
    for (const [, init] of fetchRequest.mock.calls) {
      expect(init).toMatchObject({
        method: "POST",
        headers: { authorization: "Bearer " + SECRET, "content-type": "application/json" },
        redirect: "error",
        cache: "no-store",
        signal: expect.any(AbortSignal),
      });
    }
  });

  it.each([
    { siteUrl: "https://synthetic-receipt.convex.cloud" },
    { siteUrl: "https://synthetic-receipt.convex.site/other" },
    { secret: "short" },
    { environment: "production" as "test" },
  ])("rejects invalid configuration before transport %#", (overrides) => {
    const fetchRequest = vi.fn<typeof fetch>();
    expect(() =>
      createCallReceiptClient({
        siteUrl: SITE,
        environment: "test",
        secret: SECRET,
        fetchRequest,
        ...overrides,
      }),
    ).toThrow("call_receipt_service_configuration_invalid");
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it.each([
    { environment: "development" as const },
    { pushTokenRef: "not-a-reference" },
    { jobId: "invalid/id" },
    { dispatchKey: "invalid/key" },
    { ticketId: "not-a-ticket" },
    { expiresAt: Number.MAX_SAFE_INTEGER + 1 },
    { token: "unexpected-field" },
  ])("rejects invalid ticket persistence before transport %#", async (overrides) => {
    const { client, fetchRequest } = fixture();
    await expect(client.persistTicket({ ...PERSIST, ...overrides })).rejects.toMatchObject(FAILED);
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it("does not send extra or malformed fields on fenced commands", async () => {
    const { client, fetchRequest, cancellation } = fixture();
    const extra = { ...FENCE, ticketId: TICKET };
    await expect(
      client.claim({ ...FENCE, workerId: "bad worker" }, cancellation.signal),
    ).rejects.toMatchObject(FAILED);
    await expect(
      client.finish({ ...extra, outcome: "pending" }, cancellation.signal),
    ).rejects.toMatchObject(FAILED);
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it.each([
    { receiptId: "another_receipt" },
    { workerId: "another_worker" },
    { version: 2 },
    { version: 4 },
    { leaseExpiresAt: 0 },
    { ticketId: "bad-ticket" },
    { pushTokenRef: PERSIST.pushTokenRef },
  ])("rejects an invalid claim response %#", async (overrides) => {
    const { client, fetchRequest, cancellation } = fixture();
    fetchRequest.mockResolvedValue(Response.json({ ...LEASE, ...overrides }));
    await expect(client.claim(FENCE, cancellation.signal)).rejects.toMatchObject(FAILED);
  });

  it.each([
    () => Response.json(Array.from({ length: 17 }, () => DUE)),
    () => Response.json([{ ...DUE, version: 0 }]),
    () => Response.json({ value: [DUE] }),
    () => Response.json([], { status: 403 }),
    () => Response.redirect(SITE + "/other"),
    () => Object.defineProperty(Response.json([]), "redirected", { value: true }),
    () => new Response("[]", { headers: { "content-type": "text/plain" } }),
    () => new Response("{", { headers: { "content-type": "application/json" } }),
    () => Response.json([], { headers: { "content-length": "16385" } }),
    () =>
      new Response(" ".repeat(16_385) + "[]", { headers: { "content-type": "application/json" } }),
  ])("rejects nonconforming batch responses %#", async (response) => {
    const { client, fetchRequest, cancellation } = fixture();
    fetchRequest.mockResolvedValue(response());
    await expect(client.listDue(cancellation.signal)).rejects.toMatchObject(FAILED);
  });

  it("requires raw null for both mutation acknowledgements", async () => {
    const { client, fetchRequest, cancellation } = fixture();
    fetchRequest.mockImplementation(async () => Response.json({ value: null }));
    await expect(client.persistTicket(PERSIST)).rejects.toMatchObject(FAILED);
    await expect(
      client.finish({ ...FENCE, outcome: "pending" }, cancellation.signal),
    ).rejects.toMatchObject(FAILED);
  });

  it("propagates cancellation to fetch and releases an active response body", async () => {
    const { client, fetchRequest, cancellation } = fixture();
    const cancel = vi.fn();
    let onRead!: () => void;
    const reading = new Promise<void>((resolve) => {
      onRead = resolve;
    });
    const body = new ReadableStream({ pull: onRead, cancel }, { highWaterMark: 0 });
    fetchRequest.mockResolvedValue(
      new Response(body, { headers: { "content-type": "application/json" } }),
    );
    const result = expect(client.listDue(cancellation.signal)).rejects.toMatchObject(FAILED);
    await reading;
    cancellation.abort(new Error("raw fixture error"));
    await result;
    expect(fetchRequest.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("bounds a transport that ignores cancellation and sanitizes the result", async () => {
    const { client, fetchRequest } = fixture();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    fetchRequest.mockReturnValue(new Promise(() => {}));
    const result = expect(client.persistTicket(PERSIST)).rejects.toMatchObject(FAILED);
    expect(timeout).toHaveBeenCalledWith(2_000);
    deadline.abort(new Error("raw transport timeout"));
    await result;
    expect(fetchRequest).toHaveBeenCalledOnce();
  });

  it("honors global shutdown without starting a request and sanitizes transport errors", async () => {
    const shutdown = new AbortController();
    const { client, fetchRequest, cancellation } = fixture(shutdown.signal);
    fetchRequest.mockRejectedValue(new Error("raw fixture error"));
    await expect(client.listDue(cancellation.signal)).rejects.toMatchObject(FAILED);
    shutdown.abort();
    await expect(client.persistTicket(PERSIST)).rejects.toMatchObject(FAILED);
    expect(fetchRequest).toHaveBeenCalledOnce();
  });
});
