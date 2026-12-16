import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProcessorDeletionResult } from "../../../../packages/validators/src/processorDeletion";
import { createProcessorDeletionClient } from "./processorDeletionClient";

const options = {
  environment: "test",
  siteUrl: "https://fixture.convex.site/",
  secret: "synthetic-test-secret".repeat(2),
  deletionId: "deletion-1",
};
const lease = { deletionId: options.deletionId, targetId: "target-1", attempt: 2 };
const task = {
  targetDigest: "a".repeat(64),
  operationDigest: "b".repeat(64),
  attempt: lease.attempt,
  mode: "delete",
} as const;
const claim = { lease, task, phase: "request" } as const;
const result: ProcessorDeletionResult = { ...task, state: "requested" };
const requestFailed = "processor_deletion_service_request_failed";
const json = (value: unknown) => Response.json(value);
const signal = () => new AbortController().signal;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("processor deletion queue transport", () => {
  it("sends exact mutation arguments and reads raw results with no transport retries", async () => {
    const fetchRequest = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(claim))
      .mockResolvedValueOnce(json(true))
      .mockResolvedValueOnce(json(false))
      .mockResolvedValueOnce(json("committed"))
      .mockResolvedValueOnce(json("duplicate"))
      .mockResolvedValueOnce(json("stale"))
      .mockResolvedValueOnce(json(null));
    const queue = createProcessorDeletionClient({ ...options, fetchRequest });
    const active = signal();

    const claimed = await queue.claim(active);
    expect(claimed).toEqual(claim);
    if (!claimed) throw new Error("Expected a processor deletion claim");
    expect(await queue.authorize(claimed.lease, active)).toBe(true);
    expect(await queue.heartbeat(claimed.lease, active)).toBe(false);
    expect(await queue.settle(claimed.lease, result, active)).toBe("committed");
    expect(await queue.settle(claimed.lease, result, active)).toBe("duplicate");
    expect(await queue.settle(claimed.lease, result, active)).toBe("stale");
    expect(await queue.claim(active)).toBeNull();

    const expected = [
      ["claim", { deletionId: options.deletionId }],
      ["authorize", { lease }],
      ["heartbeat", { lease }],
      ["settle", { lease, result }],
      ["settle", { lease, result }],
      ["settle", { lease, result }],
      ["claim", { deletionId: options.deletionId }],
    ];
    expect(fetchRequest).toHaveBeenCalledTimes(expected.length);
    for (const [index, [operation, body]] of expected.entries()) {
      expect(fetchRequest).toHaveBeenNthCalledWith(
        index + 1,
        new URL(`/internal/processor-deletion/${operation}`, options.siteUrl),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.secret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          cache: "no-store",
          redirect: "error",
          signal: expect.any(AbortSignal),
        },
      );
    }
  });

  it.each([
    { environment: "production" },
    { siteUrl: "https://fixture.convex.site.example.test" },
    { siteUrl: "https://fixture.convex.site/internal" },
    { siteUrl: "https://user@fixture.convex.site" },
    { siteUrl: "http://fixture.convex.site" },
    { secret: "short" },
    { secret: `${options.secret}\n` },
    { secret: "s".repeat(513) },
    { deletionId: "deletion-1\n" },
    { deletionId: "d".repeat(129) },
  ])("rejects invalid sandbox configuration %j", (override) => {
    const fetchRequest = vi.fn<typeof fetch>();
    expect(() => createProcessorDeletionClient({ ...options, ...override, fetchRequest })).toThrow(
      "processor_deletion_service_configuration_invalid",
    );
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it("accepts a loopback Convex site in development", async () => {
    const fetchRequest = vi.fn<typeof fetch>().mockResolvedValue(json(null));
    const queue = createProcessorDeletionClient({
      ...options,
      environment: "development",
      siteUrl: "http://127.0.0.1:3211",
      fetchRequest,
    });
    await expect(queue.claim(signal())).resolves.toBeNull();
    expect(fetchRequest.mock.calls[0]?.[0]).toEqual(
      new URL("http://127.0.0.1:3211/internal/processor-deletion/claim"),
    );
  });

  it.each([
    { ...claim, lease: { ...lease, deletionId: "another-deletion" } },
    { ...claim, lease: { ...lease, attempt: lease.attempt + 1 } },
    { ...claim, lease: { ...lease, attempt: 0 } },
    { ...claim, lease: { ...lease, targetId: "untrusted/target" } },
    { ...claim, task: { ...task, mode: "unknown" } },
    { ...claim, task: { ...task, privateData: "synthetic-content" } },
    { ...claim, phase: "settled" },
    { ...claim, extra: true },
  ])("fails closed on a mismatched or malformed claim %#", async (reply) => {
    const fetchRequest = vi.fn<typeof fetch>().mockResolvedValue(json(reply));
    const queue = createProcessorDeletionClient({ ...options, fetchRequest });
    await expect(queue.claim(signal())).rejects.toThrow(requestFailed);
    expect(fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("rejects cross-deletion leases and invalid settlement payloads before fetch", async () => {
    const fetchRequest = vi.fn<typeof fetch>();
    const queue = createProcessorDeletionClient({ ...options, fetchRequest });
    const otherLease = { ...lease, deletionId: "another-deletion" };
    const malformedLease = { ...lease, surplus: "synthetic-content" };
    const malformedResult = { ...result, evidenceDigest: "c".repeat(64) };

    await expect(queue.authorize(otherLease, signal())).rejects.toThrow(requestFailed);
    await expect(queue.heartbeat(otherLease, signal())).rejects.toThrow(requestFailed);
    await expect(queue.settle(otherLease, result, signal())).rejects.toThrow(requestFailed);
    await expect(queue.authorize(malformedLease, signal())).rejects.toThrow(requestFailed);
    await expect(queue.settle(lease, { ...result, attempt: 3 }, signal())).rejects.toThrow(
      requestFailed,
    );
    await expect(queue.settle(lease, malformedResult, signal())).rejects.toThrow(requestFailed);
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it("rejects wrapped or coerced mutation results", async () => {
    const fetchRequest = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ authorized: true }))
      .mockResolvedValueOnce(json("true"))
      .mockResolvedValueOnce(json("completed"));
    const queue = createProcessorDeletionClient({ ...options, fetchRequest });
    await expect(queue.authorize(lease, signal())).rejects.toThrow(requestFailed);
    await expect(queue.heartbeat(lease, signal())).rejects.toThrow(requestFailed);
    await expect(queue.settle(lease, result, signal())).rejects.toThrow(requestFailed);
    expect(fetchRequest).toHaveBeenCalledTimes(3);
  });

  it.each([
    () => Response.redirect("https://elsewhere.example.test"),
    () => Object.defineProperty(json(null), "redirected", { value: true }),
    () => new Response("synthetic-error", { status: 503 }),
    () => new Response("null"),
    () => new Response("{broken", { headers: { "content-type": "application/json" } }),
    () => new Response(Uint8Array.of(0xff), { headers: { "content-type": "application/json" } }),
    () =>
      new Response("null", {
        headers: { "content-type": "application/json", "content-length": "16385" },
      }),
    () =>
      new Response(`${" ".repeat(16_384)}null`, {
        headers: { "content-type": "application/json" },
      }),
  ])("redacts redirect, HTTP, and invalid response failures %#", async (reply) => {
    const fetchRequest = vi.fn<typeof fetch>().mockImplementation(async () => reply());
    const queue = createProcessorDeletionClient({ ...options, fetchRequest });
    await expect(queue.claim(signal())).rejects.toEqual(new Error(requestFailed));
    expect(fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("redacts fetch failures and leaves retries with the caller", async () => {
    const fetchRequest = vi.fn<typeof fetch>().mockRejectedValue(new Error(options.secret));
    const queue = createProcessorDeletionClient({ ...options, fetchRequest });
    await expect(queue.settle(lease, result, signal())).rejects.toEqual(new Error(requestFailed));
    expect(fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("sends no request on pre-abort and cancels an active fetch", async () => {
    const fetchRequest = vi.fn<typeof fetch>(() => new Promise(() => undefined));
    const queue = createProcessorDeletionClient({ ...options, fetchRequest });
    const controller = new AbortController();
    const stop = new Error("private abort reason");
    controller.abort(stop);
    await expect(queue.claim(controller.signal)).rejects.toEqual(new Error(requestFailed));
    expect(fetchRequest).not.toHaveBeenCalled();

    const running = new AbortController();
    const pending = queue.claim(running.signal);
    running.abort(stop);
    await expect(pending).rejects.toEqual(new Error(requestFailed));
    expect(fetchRequest.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("limits a stalled response body with the same deadline as the fetch", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const read = vi.spyOn(ReadableStreamDefaultReader.prototype, "read");
    const response = new Response(body, { headers: { "content-type": "application/json" } });
    const fetchRequest = vi.fn<typeof fetch>().mockResolvedValue(response);
    const queue = createProcessorDeletionClient({ ...options, fetchRequest });
    const pending = queue.claim(signal());
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    deadline.abort();

    await expect(pending).rejects.toEqual(new Error(requestFailed));
    expect(timeout).toHaveBeenCalledOnce();
    expect(timeout).toHaveBeenCalledWith(8_000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchRequest.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
