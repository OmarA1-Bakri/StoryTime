import { afterEach, describe, expect, it, vi } from "vitest";
import { runCallReceiptCycle, type CallReceiptQueue } from "./callReceiptRunner";
import { createCallReceiptClient } from "./providers/callReceiptClient";

const NOW = 1_000;
const TICKET = "00000000-1111-2222-3333-abcdef123456";
const A = { receiptId: "receipt_a", version: 2 };
const B = { receiptId: "receipt_b", version: 4 };
const WORKER = "worker_1";
const EXPO_RECEIPTS = "https://exp.host/--/api/v2/push/getReceipts";

function fixture() {
  const clock = vi.fn(() => NOW);
  const deadline = new AbortController();
  const shutdown = new AbortController();
  const fetchRequest = vi.fn<typeof fetch>();
  const queue = {
    listDue: vi.fn<CallReceiptQueue["listDue"]>().mockResolvedValue([A]),
    claim: vi.fn<CallReceiptQueue["claim"]>().mockImplementation(async (fence) => ({
      ...fence,
      version: fence.version + 1,
      leaseExpiresAt: NOW + 1_000,
      ticketId: TICKET,
    })),
    finish: vi.fn<CallReceiptQueue["finish"]>().mockResolvedValue(null),
  };
  const dependencies = {
    queue,
    environment: "test" as const,
    workerId: WORKER,
    now: clock,
    fetchRequest,
    deadlineSignal: () => deadline.signal,
  };
  return {
    queue,
    fetchRequest,
    shutdown,
    deadline,
    clock,
    run: () => runCallReceiptCycle(dependencies, shutdown.signal),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("bounded Expo call receipt cycle", () => {
  it.each([
    ["pending", { data: {} }],
    ["provider_accepted", { data: { [TICKET]: { status: "ok" } } }],
    [
      "provider_rejected",
      { data: { [TICKET]: { status: "error", details: { error: "MessageTooBig" } } } },
    ],
    [
      "unregistered",
      { data: { [TICKET]: { status: "error", details: { error: "DeviceNotRegistered" } } } },
    ],
    ["unavailable", { data: { unexpected: { status: "ok" } } }],
  ])(
    "finishes %s with only the current fence and never sends a prompt",
    async (outcome, response) => {
      const { queue, fetchRequest, run } = fixture();
      fetchRequest.mockResolvedValue(Response.json(response));

      await expect(run()).resolves.toEqual({ examined: 1, failed: 0 });
      expect(queue.claim).toHaveBeenCalledOnce();
      expect(queue.claim).toHaveBeenCalledWith({ ...A, workerId: WORKER }, expect.any(AbortSignal));
      expect(fetchRequest).toHaveBeenCalledOnce();
      expect(fetchRequest).toHaveBeenCalledWith(EXPO_RECEIPTS, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ ids: [TICKET] }),
        cache: "no-store",
        redirect: "error",
        signal: expect.any(AbortSignal),
      });
      expect(queue.finish).toHaveBeenCalledOnce();
      expect(queue.finish).toHaveBeenCalledWith(
        { receiptId: A.receiptId, version: A.version + 1, workerId: WORKER, outcome },
        expect.any(AbortSignal),
      );
    },
  );

  it("does not poll denied or expired claims and continues after a claim error", async () => {
    const { queue, fetchRequest, run } = fixture();
    queue.listDue.mockResolvedValue([
      A,
      B,
      { ...A, receiptId: "expired" },
      { ...A, receiptId: "valid" },
    ]);
    queue.claim
      .mockRejectedValueOnce(new Error("lost response"))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        receiptId: "expired",
        version: 3,
        workerId: WORKER,
        ticketId: TICKET,
        leaseExpiresAt: NOW,
      });
    fetchRequest.mockResolvedValue(Response.json({ data: {} }));

    await expect(run()).resolves.toEqual({ examined: 4, failed: 1 });
    expect(fetchRequest).toHaveBeenCalledOnce();
    expect(queue.finish).toHaveBeenCalledOnce();
    expect(queue.finish).toHaveBeenCalledWith(
      { receiptId: "valid", version: 3, workerId: WORKER, outcome: "pending" },
      expect.any(AbortSignal),
    );
  });

  it("caps candidates and checks a repeated receipt only once in a cycle", async () => {
    const { queue, fetchRequest, run } = fixture();
    queue.claim.mockResolvedValue(null);
    queue.listDue.mockResolvedValue([
      A,
      { ...A, version: 3 },
      ...Array.from({ length: 16 }, (_, i) => ({ ...B, receiptId: `candidate_${i}` })),
    ]);

    await expect(run()).resolves.toEqual({ examined: 15, failed: 0 });
    expect(queue.claim).toHaveBeenCalledTimes(15);
    expect(queue.claim.mock.calls.at(-1)?.[0].receiptId).toBe("candidate_13");
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it("discards a response that arrives at the lease boundary", async () => {
    const { queue, fetchRequest, clock, run } = fixture();
    fetchRequest.mockImplementation(async () => {
      clock.mockReturnValue(NOW + 1_000);
      return Response.json({ data: { [TICKET]: { status: "ok" } } });
    });

    await expect(run()).resolves.toEqual({ examined: 1, failed: 0 });
    expect(fetchRequest).toHaveBeenCalledOnce();
    expect(queue.finish).not.toHaveBeenCalled();
  });

  it("cancels an in-flight receipt at lease expiry without publishing an outcome", async () => {
    const { queue, fetchRequest, run } = fixture();
    const expiry = new AbortController();
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(expiry.signal);
    fetchRequest.mockImplementation(() => {
      expiry.abort();
      return new Promise(() => {});
    });

    await expect(run()).resolves.toEqual({ examined: 1, failed: 0 });
    expect(timer).toHaveBeenCalledOnce();
    expect(timer).toHaveBeenCalledWith(1_000);
    expect(fetchRequest.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(queue.finish).not.toHaveBeenCalled();
  });

  it("records unavailable on an Expo timeout while its fence is still current", async () => {
    const { queue, fetchRequest, deadline, run } = fixture();
    fetchRequest.mockImplementation(() => {
      deadline.abort();
      return new Promise(() => {});
    });

    await expect(run()).resolves.toEqual({ examined: 1, failed: 0 });
    expect(queue.finish).toHaveBeenCalledOnce();
    expect(queue.finish).toHaveBeenCalledWith(
      { receiptId: A.receiptId, version: 3, workerId: WORKER, outcome: "unavailable" },
      expect.any(AbortSignal),
    );
  });

  it("stops on shutdown without finishing the in-flight receipt or claiming the next", async () => {
    const { queue, fetchRequest, shutdown, run } = fixture();
    queue.listDue.mockResolvedValue([A, B]);
    fetchRequest.mockImplementation(() => {
      shutdown.abort();
      return new Promise(() => {});
    });

    await expect(run()).resolves.toEqual({ examined: 1, failed: 0 });
    await expect(run()).resolves.toEqual({ examined: 0, failed: 0 });
    expect(queue.listDue).toHaveBeenCalledOnce();
    expect(queue.claim).toHaveBeenCalledOnce();
    expect(queue.finish).not.toHaveBeenCalled();
  });

  it("sanitizes a failed listing and starts no Expo requests", async () => {
    const { queue, fetchRequest, run } = fixture();
    queue.listDue.mockRejectedValue(new Error("raw fixture error"));

    await expect(run()).rejects.toMatchObject({ message: "call_receipt_list_failed" });
    expect(queue.claim).not.toHaveBeenCalled();
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it("leaves a lost finish acknowledgement to the authoritative queue and continues the batch", async () => {
    const { fetchRequest, shutdown, clock } = fixture();
    const privateFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([A, B]))
      .mockResolvedValueOnce(
        Response.json({
          ...A,
          version: 3,
          workerId: WORKER,
          leaseExpiresAt: NOW + 1_000,
          ticketId: TICKET,
        }),
      )
      .mockRejectedValueOnce(new Error("lost finish acknowledgement"))
      .mockResolvedValueOnce(
        Response.json({
          ...B,
          version: 5,
          workerId: WORKER,
          leaseExpiresAt: NOW + 1_000,
          ticketId: TICKET,
        }),
      )
      .mockResolvedValueOnce(Response.json(null))
      .mockResolvedValueOnce(Response.json([]));
    const queue = createCallReceiptClient({
      siteUrl: "https://synthetic-receipt.convex.site",
      secret: "synthetic-worker-credential-for-fixtures",
      environment: "test",
      fetchRequest: privateFetch,
    });
    fetchRequest.mockImplementation(async () =>
      Response.json({ data: { [TICKET]: { status: "ok" } } }),
    );
    const run = () =>
      runCallReceiptCycle(
        { queue, environment: "test", workerId: WORKER, fetchRequest, now: clock },
        shutdown.signal,
      );

    await expect(run()).resolves.toEqual({ examined: 2, failed: 1 });
    await expect(run()).resolves.toEqual({ examined: 0, failed: 0 });
    expect(
      privateFetch.mock.calls.map(([url]) => new URL(String(url)).pathname.split("/").at(-1)),
    ).toEqual(["list-due", "claim", "finish", "claim", "finish", "list-due"]);
    expect(fetchRequest.mock.calls.map(([url]) => url)).toEqual([EXPO_RECEIPTS, EXPO_RECEIPTS]);
  });
});
