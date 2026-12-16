import { describe, expect, it, vi } from "vitest";
import {
  runCallNotificationCycle,
  type CallNotificationQueue,
  type CallNotificationRunnerDependencies,
} from "./callNotificationRunner";

const NOW = 1_800_000_000_000;
const EXPIRES_AT = NOW + 59_999;
const REFERENCE = "pushref_0123456789abcdef0123456789abcdef";
const TICKET = "d148dac5-92fb-402e-970e-150c23718e63";
const JOB = "synthetic_job";
const WORKER = "synthetic_worker";
const KEY = `call_notification:${JOB}:synthetic_device`;
const DATA = {
  kind: "incoming_call",
  version: 1,
  environment: "test",
  callId: "synthetic_call",
  expiresAt: EXPIRES_AT,
} as const;

type PersistTicket = CallNotificationRunnerDependencies<string>["persistTicket"];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

function holdTicketWrite() {
  let started!: () => void;
  let fail!: (reason: Error) => void;
  const waiting = new Promise<void>((resolve) => (started = resolve));
  const response = new Promise<void>((_, reject) => (fail = reject));
  return { started, fail, waiting, response };
}

function fixture(jobIds: string[] = [JOB], expiresAt = EXPIRES_AT) {
  type Queue = CallNotificationQueue<string>;
  type Job = {
    version: number;
    leaseExpiresAt: number;
    phase: "due" | "claimed" | "prepared" | "authorized" | "terminal";
  };
  const jobs = new Map(
    jobIds.map((id): [string, Job] => [id, { version: 1, leaseExpiresAt: 0, phase: "due" }]),
  );
  let time = NOW;
  const terminal = new Map<string, "accepted" | "unknown" | "cancelled">();
  const cancellation = new AbortController();

  function lease(jobId: string, phase: Job["phase"], version: number) {
    const job = jobs.get(jobId);
    if (job?.phase === phase && job.version === version && time < job.leaseExpiresAt) return job;
  }

  const authorize = vi.fn<Queue["authorizeDispatch"]>(async ({ jobId, version, workerId }) => {
    const job = lease(jobId, "prepared", version);
    if (!job) return null;
    job.phase = "authorized";
    return { jobId, version: ++job.version, workerId, leaseExpiresAt: job.leaseExpiresAt };
  });
  const receipt = vi.fn<Queue["receipt"]>(async ({ jobId, version, outcome }) => {
    const job = lease(jobId, "authorized", version);
    if (!job) return;
    job.version++;
    job.phase = outcome === "retryable" ? "due" : "terminal";
    if (outcome !== "retryable") terminal.set(jobId, outcome);
  });
  const queue = {
    listDue: vi.fn<Queue["listDue"]>(async () =>
      jobIds.flatMap((jobId) => {
        const job = jobs.get(jobId);
        return job?.phase === "due" ? [{ jobId, version: job.version }] : [];
      }),
    ),
    claim: vi.fn<Queue["claim"]>(async ({ jobId, version, workerId }) => {
      const job = jobs.get(jobId);
      if (job?.phase !== "due" || job.version !== version) return null;
      job.phase = "claimed";
      job.leaseExpiresAt = Math.min(time + 10_000, expiresAt);
      return { jobId, version: ++job.version, workerId, leaseExpiresAt: job.leaseExpiresAt };
    }),
    heartbeat: vi.fn<Queue["heartbeat"]>(async ({ jobId, version, workerId }) => {
      const job = lease(jobId, "authorized", version);
      if (!job) return null;
      job.leaseExpiresAt = Math.min(time + 10_000, expiresAt);
      return { jobId, version: ++job.version, workerId, leaseExpiresAt: job.leaseExpiresAt };
    }),
    prepare: vi.fn<Queue["prepare"]>(async ({ jobId, version, workerId }) => {
      const job = lease(jobId, "claimed", version);
      if (!job) return null;
      job.phase = "prepared";
      return {
        jobId,
        version: ++job.version,
        workerId,
        leaseExpiresAt: job.leaseExpiresAt,
        idempotencyKey: `call_notification:${jobId}:synthetic_device`,
        pushTokenRef: REFERENCE,
        notification: {
          title: "StoryTime",
          body: "You have an incoming call.",
          data: { ...DATA, expiresAt },
        },
      };
    }),
    authorizeDispatch: vi.fn(authorize),
    receipt: vi.fn(receipt),
  } satisfies Queue;

  const dependencies = {
    queue,
    workerId: WORKER,
    environment: "test" as const,
    now: () => time,
    deadlineSignal: vi.fn(() => new AbortController().signal),
    resolveToken: vi.fn(async () => ({
      environment: "test" as const,
      token: "ExpoPushToken[synthetic-only]",
    })),
    fetchRequest: vi.fn<typeof fetch>(async () =>
      Response.json({ data: { status: "ok", id: TICKET } }),
    ),
    persistTicket: vi.fn<PersistTicket>(async () => {}),
    clearUnregisteredReference: vi.fn(async () => {}),
  };

  function recoverExpiredLeases() {
    time += 10_000;
    for (const [jobId, job] of jobs) {
      if (job.leaseExpiresAt > time) continue;
      if (job.phase === "authorized") {
        job.phase = "terminal";
        terminal.set(jobId, "unknown");
      } else if (job.phase === "prepared" || job.phase === "claimed") {
        job.phase = "due";
      }
      job.version++;
    }
  }

  return {
    ...dependencies,
    cancellation,
    authorize,
    receipt,
    terminal,
    cancelAuthorizedJob(jobId: string) {
      const job = jobs.get(jobId)!;
      expect(job.phase).toBe("authorized");
      job.version++;
      job.phase = "terminal";
      job.leaseExpiresAt = 0;
      terminal.set(jobId, "cancelled");
    },
    recoverExpiredLeases,
    advance: (ms: number) => (time += ms),
    run: () => runCallNotificationCycle(dependencies, cancellation.signal),
  };
}

describe("call notification cycle", () => {
  it("resolves privately, authorizes once, and records the ticket with the rotated receipt fence", async () => {
    const f = fixture();
    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.queue.listDue).toHaveBeenCalledWith({});
    expect(f.queue.claim).toHaveBeenCalledWith({ jobId: JOB, workerId: WORKER, version: 1 });
    expect(f.queue.prepare).toHaveBeenCalledWith({ jobId: JOB, workerId: WORKER, version: 2 });
    expect(f.resolveToken).toHaveBeenCalledWith(
      { environment: "test", pushTokenRef: REFERENCE },
      expect.any(AbortSignal),
    );
    expect(f.queue.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(f.queue.authorizeDispatch).toHaveBeenCalledWith({
      jobId: JOB,
      workerId: WORKER,
      version: 3,
    });
    expect(f.queue.heartbeat.mock.calls).toEqual([[{ jobId: JOB, workerId: WORKER, version: 4 }]]);
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
    expect(f.fetchRequest).toHaveBeenCalledWith(
      "https://exp.host/--/api/v2/push/send",
      expect.objectContaining({
        body: JSON.stringify({
          to: "ExpoPushToken[synthetic-only]",
          title: "StoryTime",
          body: "You have an incoming call.",
          expiration: Math.floor(EXPIRES_AT / 1000),
          data: DATA,
        }),
      }),
    );
    expect(f.resolveToken.mock.invocationCallOrder[0]).toBeLessThan(
      f.queue.authorizeDispatch.mock.invocationCallOrder[0]!,
    );
    expect(f.queue.authorizeDispatch.mock.invocationCallOrder[0]).toBeLessThan(
      f.queue.heartbeat.mock.invocationCallOrder[0]!,
    );
    expect(f.queue.heartbeat.mock.invocationCallOrder[0]).toBeLessThan(
      f.fetchRequest.mock.invocationCallOrder[0]!,
    );
    expect(f.persistTicket).toHaveBeenCalledTimes(1);
    expect(f.persistTicket).toHaveBeenCalledWith({
      environment: "test",
      pushTokenRef: REFERENCE,
      jobId: JOB,
      dispatchKey: KEY,
      ticketId: TICKET,
      expiresAt: EXPIRES_AT,
    });
    expect(f.queue.receipt).toHaveBeenCalledTimes(1);
    expect(f.queue.receipt).toHaveBeenCalledWith({
      jobId: JOB,
      workerId: WORKER,
      version: 5,
      outcome: "accepted",
    });
  });

  it("lets an expired lease reconcile after private resolution without sending", async () => {
    const f = fixture();
    f.resolveToken.mockImplementationOnce(async () => {
      f.advance(10_000);
      return { environment: "test", token: "ExpoPushToken[synthetic-only]" };
    });
    await f.run();
    expect(f.queue.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(f.fetchRequest).not.toHaveBeenCalled();
    expect(f.queue.receipt).not.toHaveBeenCalled();
  });

  it("lets a lost prepare response recover the job before any dispatch", async () => {
    const f = fixture();
    const prepare = f.queue.prepare.getMockImplementation()!;
    f.queue.prepare.mockImplementationOnce(async (args) => {
      await prepare(args);
      throw new Error("synthetic reply lost");
    });
    expect(await f.run()).toEqual({ examined: 1, failed: 1 });
    expect(f.resolveToken).not.toHaveBeenCalled();
    expect(f.queue.receipt).not.toHaveBeenCalled();
    f.recoverExpiredLeases();
    await f.run();
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("lets a resolver failure recover the job without writing a prepared receipt", async () => {
    const f = fixture();
    f.resolveToken.mockRejectedValueOnce(new Error("synthetic resolver unavailable"));
    await f.run();
    expect(f.queue.authorizeDispatch).not.toHaveBeenCalled();
    expect(f.queue.receipt).not.toHaveBeenCalled();
    f.recoverExpiredLeases();
    await f.run();
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("never sends when the authorization response is lost after commit", async () => {
    const f = fixture();
    f.queue.authorizeDispatch.mockImplementationOnce(async (args) => {
      await f.authorize(args);
      throw new Error("synthetic reply lost");
    });
    await f.run();
    expect(f.fetchRequest).not.toHaveBeenCalled();
    expect(f.queue.receipt).not.toHaveBeenCalled();
    f.recoverExpiredLeases();
    expect(f.terminal.get(JOB)).toBe("unknown");
    expect(await f.run()).toEqual({ examined: 0, failed: 0 });
  });

  it("never sends when cancellation commits while the successful authorization reply is held", async () => {
    const f = fixture();
    const committed = deferred();
    const release = deferred();
    f.queue.authorizeDispatch.mockImplementationOnce(async (args) => {
      const authorized = await f.authorize(args);
      committed.resolve();
      await release.promise;
      return authorized;
    });

    const cycle = f.run();
    await committed.promise;
    f.cancelAuthorizedJob(JOB);
    release.resolve();
    expect(await cycle).toEqual({ examined: 1, failed: 0 });
    expect(f.fetchRequest).not.toHaveBeenCalled();
    expect(f.persistTicket).not.toHaveBeenCalled();
    expect(f.queue.receipt).not.toHaveBeenCalled();
    expect(f.queue.heartbeat.mock.calls).toEqual([[{ jobId: JOB, workerId: WORKER, version: 4 }]]);
    expect(f.terminal.get(JOB)).toBe("cancelled");
    expect(await f.run()).toEqual({ examined: 0, failed: 0 });
  });

  it("honors cancellation at the initial dispatch authority check and advances to the next job", async () => {
    const f = fixture([JOB, "next_job"]);
    f.queue.authorizeDispatch.mockResolvedValueOnce(null);
    await f.run();
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
    expect(f.queue.receipt).toHaveBeenCalledTimes(1);
    expect(f.queue.receipt).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: "next_job", outcome: "accepted" }),
    );
  });

  it.each([
    { jobId: "wrong_job" },
    { workerId: "wrong_worker" },
    { version: 4 },
    { version: 6 },
    { leaseExpiresAt: NOW },
    { leaseExpiresAt: Number.NaN },
    { leaseExpiresAt: EXPIRES_AT + 1 },
  ])("does not send on an invalid heartbeat fence %j", async (override) => {
    const f = fixture();
    const heartbeat = f.queue.heartbeat.getMockImplementation()!;
    f.queue.heartbeat.mockImplementationOnce(async (args) => {
      const refreshed = await heartbeat(args);
      return refreshed && { ...refreshed, ...override };
    });

    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.queue.heartbeat).toHaveBeenCalledTimes(1);
    expect(f.fetchRequest).not.toHaveBeenCalled();
    expect(f.persistTicket).not.toHaveBeenCalled();
    expect(f.queue.receipt).not.toHaveBeenCalled();
    f.recoverExpiredLeases();
    expect(f.terminal.get(JOB)).toBe("unknown");
    expect(await f.run()).toEqual({ examined: 0, failed: 0 });
  });

  it.each(["deadline", "cancellation", "lease expiry", "rounded prompt expiry"] as const)(
    "does not send when %s intervenes during heartbeat",
    async (interruption) => {
      const expiresAt = interruption === "rounded prompt expiry" ? NOW + 3_500 : EXPIRES_AT;
      const f = fixture([JOB], expiresAt);
      const deadline = new AbortController();
      f.deadlineSignal.mockReturnValue(deadline.signal);
      const committed = deferred();
      const release = deferred();
      const heartbeat = f.queue.heartbeat.getMockImplementation()!;
      f.queue.heartbeat.mockImplementationOnce(async (args) => {
        const refreshed = await heartbeat(args);
        committed.resolve();
        await release.promise;
        return refreshed;
      });

      const cycle = f.run();
      await committed.promise;
      if (interruption === "deadline") deadline.abort();
      if (interruption === "cancellation") f.cancellation.abort();
      if (interruption === "lease expiry") f.advance(10_000);
      if (interruption === "rounded prompt expiry") f.advance(3_000);
      release.resolve();

      expect(await cycle).toEqual({ examined: 1, failed: 0 });
      expect(f.queue.heartbeat).toHaveBeenCalledTimes(1);
      expect(f.fetchRequest).not.toHaveBeenCalled();
      expect(f.persistTicket).not.toHaveBeenCalled();
      expect(f.queue.receipt).not.toHaveBeenCalled();
      f.recoverExpiredLeases();
      expect(f.terminal.get(JOB)).toBe("unknown");
      expect(await f.run()).toEqual({ examined: 0, failed: 0 });
    },
  );

  it("stops an aborted batch during authorization without sending or claiming another job", async () => {
    const f = fixture([JOB, "next_job"]);
    f.queue.authorizeDispatch.mockImplementationOnce(async (args) => {
      const authorized = await f.authorize(args);
      f.cancellation.abort();
      return authorized;
    });
    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.fetchRequest).not.toHaveBeenCalled();
    expect(f.queue.receipt).not.toHaveBeenCalled();
    f.recoverExpiredLeases();
    expect(f.terminal.get(JOB)).toBe("unknown");
  });

  it("deduplicates a stale listing and relies on the claim fence across concurrent cycles", async () => {
    const f = fixture([JOB, JOB]);
    await Promise.all([f.run(), f.run()]);
    expect(f.queue.claim).toHaveBeenCalledTimes(2);
    expect(f.queue.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("records terminal unknown on transport loss and progresses to the next job", async () => {
    const f = fixture([JOB, "next_job"]);
    f.fetchRequest.mockRejectedValueOnce(new Error("synthetic transport reply lost"));
    await f.run();
    expect(f.queue.receipt).toHaveBeenNthCalledWith(1, {
      jobId: JOB,
      workerId: WORKER,
      version: 5,
      outcome: "unknown",
    });
    expect(f.terminal.get(JOB)).toBe("unknown");
    expect(f.terminal.get("next_job")).toBe("accepted");
    expect(await f.run()).toEqual({ examined: 0, failed: 0 });
    expect(f.fetchRequest).toHaveBeenCalledTimes(2);
  });

  it("never resends when the receipt write response is lost before commit", async () => {
    const f = fixture([JOB, "next_job"]);
    f.queue.receipt.mockRejectedValueOnce(new Error("synthetic queue reply lost"));
    expect(await f.run()).toEqual({ examined: 2, failed: 1 });
    f.recoverExpiredLeases();
    expect(f.terminal.get(JOB)).toBe("unknown");
    expect(f.terminal.get("next_job")).toBe("accepted");
    expect(await f.run()).toEqual({ examined: 0, failed: 0 });
    expect(f.fetchRequest).toHaveBeenCalledTimes(2);
  });

  it("records a definite rate rejection as retryable with the same dispatch key on recovery", async () => {
    const f = fixture();
    f.fetchRequest.mockResolvedValueOnce(
      Response.json({ errors: [{ code: "TOO_MANY_REQUESTS" }] }, { status: 429 }),
    );
    await f.run();
    expect(f.queue.receipt).toHaveBeenCalledTimes(1);
    expect(f.queue.receipt).toHaveBeenCalledWith({
      jobId: JOB,
      workerId: WORKER,
      version: 5,
      outcome: "retryable",
    });
    expect(f.persistTicket).not.toHaveBeenCalled();
    await f.run();
    expect(f.persistTicket).toHaveBeenCalledTimes(1);
    expect(f.persistTicket).toHaveBeenCalledWith(expect.objectContaining({ dispatchKey: KEY }));
  });

  it("clears only the unregistered reference and leaves a terminal queue receipt", async () => {
    const f = fixture();
    f.fetchRequest.mockResolvedValueOnce(
      Response.json({ data: { status: "error", details: { error: "DeviceNotRegistered" } } }),
    );
    await f.run();
    expect(f.clearUnregisteredReference).toHaveBeenCalledTimes(1);
    expect(f.clearUnregisteredReference).toHaveBeenCalledWith({
      environment: "test",
      pushTokenRef: REFERENCE,
    });
    expect(f.persistTicket).not.toHaveBeenCalled();
    expect(f.terminal.get(JOB)).toBe("unknown");
    expect(await f.run()).toEqual({ examined: 0, failed: 0 });
  });

  it.each([false, true])(
    "replays the same private write when its response is lost (first write committed: %s)",
    async (committed) => {
      const f = fixture();
      const write = holdTicketWrite();
      const stored = new Map<string, Parameters<PersistTicket>[0]>();
      f.persistTicket.mockImplementation(async (ticket) => {
        const existing = stored.get(ticket.dispatchKey);
        if (existing) expect(ticket).toEqual(existing);
        else stored.set(ticket.dispatchKey, ticket);
      });
      const persist = f.persistTicket.getMockImplementation()!;
      f.persistTicket.mockImplementationOnce(async (ticket) => {
        if (committed) await persist(ticket);
        write.started();
        return write.response;
      });

      const cycle = f.run();
      await write.waiting;
      expect(f.queue.receipt).not.toHaveBeenCalled();
      expect(stored.size).toBe(committed ? 1 : 0);
      write.fail(new Error("synthetic ticket reply lost"));

      expect(await cycle).toEqual({ examined: 1, failed: 0 });
      expect(f.persistTicket).toHaveBeenCalledTimes(2);
      expect(f.persistTicket.mock.calls[1]).toEqual(f.persistTicket.mock.calls[0]);
      expect(stored.size).toBe(1);
      expect(f.queue.authorizeDispatch).toHaveBeenCalledTimes(1);
      expect(f.fetchRequest).toHaveBeenCalledTimes(1);
      expect(f.queue.receipt).toHaveBeenCalledTimes(1);
      expect(f.terminal.get(JOB)).toBe("accepted");
    },
  );

  it("reports exhausted ticket writes while retaining the accepted queue outcome", async () => {
    const f = fixture();
    const first = holdTicketWrite();
    const second = holdTicketWrite();
    f.persistTicket
      .mockImplementationOnce(() => {
        first.started();
        return first.response;
      })
      .mockImplementationOnce(() => {
        second.started();
        return second.response;
      });

    const cycle = f.run();
    await first.waiting;
    first.fail(new Error("synthetic ticket storage unavailable"));
    await second.waiting;
    expect(f.queue.receipt).not.toHaveBeenCalled();
    second.fail(new Error("synthetic ticket storage still unavailable"));

    expect(await cycle).toEqual({ examined: 1, failed: 1 });
    expect(f.persistTicket).toHaveBeenCalledTimes(2);
    expect(f.queue.receipt).toHaveBeenCalledTimes(1);
    expect(f.terminal.get(JOB)).toBe("accepted");
    expect(await f.run()).toEqual({ examined: 0, failed: 0 });
    expect(f.queue.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
  });

  it("retries a private ticket write within the refreshed lease after the original lease expired", async () => {
    const f = fixture();
    const authorize = f.queue.authorizeDispatch.getMockImplementation()!;
    f.queue.authorizeDispatch.mockImplementationOnce(async (args) => {
      const authorized = await authorize(args);
      f.advance(2_000);
      return authorized;
    });
    f.persistTicket.mockImplementationOnce(async () => {
      f.advance(8_000);
      throw new Error("synthetic ticket reply lost");
    });

    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
    expect(f.persistTicket).toHaveBeenCalledTimes(2);
    expect(f.persistTicket.mock.calls[1]).toEqual(f.persistTicket.mock.calls[0]);
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
    expect(f.queue.receipt.mock.calls).toEqual([
      [{ jobId: JOB, workerId: WORKER, version: 5, outcome: "accepted" }],
    ]);
    expect(f.terminal.get(JOB)).toBe("accepted");
  });

  it("does not replay a failed write after abort and still attempts the accepted acknowledgement", async () => {
    const f = fixture([JOB, "next_job"]);
    const write = holdTicketWrite();
    f.persistTicket.mockImplementationOnce(() => {
      write.started();
      return write.response;
    });

    const cycle = f.run();
    await write.waiting;
    f.cancellation.abort();
    write.fail(new Error("synthetic ticket reply lost"));

    expect(await cycle).toEqual({ examined: 1, failed: 1 });
    expect(f.persistTicket).toHaveBeenCalledTimes(1);
    expect(f.queue.claim).toHaveBeenCalledTimes(1);
    expect(f.queue.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
    expect(f.queue.receipt).toHaveBeenCalledTimes(1);
    expect(f.terminal.get(JOB)).toBe("accepted");
  });

  it.each([
    { bound: "lease", expiresAt: EXPIRES_AT, elapsed: 10_000 },
    { bound: "prompt", expiresAt: NOW + 3_000, elapsed: 3_000 },
  ])("does not replay a failed write at the $bound expiry", async ({ expiresAt, elapsed }) => {
    const f = fixture([JOB], expiresAt);
    const write = holdTicketWrite();
    f.persistTicket.mockImplementationOnce(() => {
      write.started();
      return write.response;
    });

    const cycle = f.run();
    await write.waiting;
    f.advance(elapsed);
    write.fail(new Error("synthetic ticket reply lost"));

    expect(await cycle).toEqual({ examined: 1, failed: 1 });
    expect(f.persistTicket).toHaveBeenCalledTimes(1);
    expect(f.queue.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(f.fetchRequest).toHaveBeenCalledTimes(1);
    expect(f.queue.receipt.mock.calls).toEqual([
      [{ jobId: JOB, workerId: WORKER, version: 5, outcome: "accepted" }],
    ]);
  });

  it("caps the number of candidates inspected by one cycle", async () => {
    const f = fixture(Array.from({ length: 17 }, (_, i) => `job_${i}`));
    expect(await f.run()).toEqual({ examined: 16, failed: 0 });
    expect(f.queue.claim).toHaveBeenCalledTimes(16);
    expect(await f.run()).toEqual({ examined: 1, failed: 0 });
  });
});
