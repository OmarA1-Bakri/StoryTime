import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GRANT_ID } from "./fixtures/callDb";
import {
  FAMILY_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import { pendingDeletion, setupRecordingTest } from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args, Result = unknown, Ctx = TestContext> = {
  _handler: (ctx: Ctx, args: Args) => Promise<Result>;
  isInternal?: boolean;
};
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type Result = Lease & { roomAbsent: boolean };
type ActionCtx = {
  runMutation: (ref: FunctionReference<"mutation">, args: Job | Lease | Result) => Promise<unknown>;
};
const shutdown = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease>;
  settle: Handler<Result>;
  recoverDue: Handler<Record<string, never>>;
  process: Handler<Job, void, ActionCtx>;
}>("../../../convex/callShutdown");
const withdrawal = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  grantId: GRANT_ID,
  expectedVersion: 2,
  requestId: "withdraw-shutdown",
};
const consent = await vi.importActual<{ withdraw: Handler<typeof withdrawal> }>(
  "../../../convex/consentOps",
);

const origin = "https://storytime.synthetic.example";
const syntheticBearer = "synthetic-shutdown-unit-fixture-00000";
const confirmed = () => Response.json({ ok: true, roomAbsent: true });
const fetchLobby = vi.fn<typeof fetch>();
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", syntheticBearer);
  fetchLobby.mockReset().mockImplementation(async () => {
    throw new Error("unexpected synthetic provider request");
  });
  vi.stubGlobal("fetch", fetchLobby);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function mutate<Args, Output>(handler: Handler<Args, Output>, args: Args) {
  return fixture.invoke(handler, fixture.internal, args);
}

const actionCtx: ActionCtx = {
  runMutation(ref, args) {
    switch (getFunctionName(ref)) {
      case "callShutdown:claim":
        return mutate(shutdown.claim, args);
      case "callShutdown:heartbeat":
        if ("attempt" in args) return mutate(shutdown.heartbeat, args);
        break;
      case "callShutdown:settle":
        if ("roomAbsent" in args) return mutate(shutdown.settle, args);
        break;
    }
    throw new Error("unexpected internal mutation");
  },
};
const processJob = (job: Job) => shutdown.process._handler(actionCtx, job);

async function revoke(callCapturing = false) {
  const { db, invoke } = fixture;
  const room = await fixture.begin(await fixture.claim());
  if (callCapturing) {
    Object.assign(db.tables.callSessions[0], {
      status: "ACTIVE",
      authorityRevision: room.authorityRevision + 1,
    });
    Object.assign(db.tables.chapters[0], { status: "STORY_ACTIVE" });
    // Synthetic evidence for the pre-handoff lobby's revision as persisted by recordingOps.
    db.tables.recordingHandoffs.push({
      _id: "handoff-shutdown",
      callId: room.callId,
      chapterId: db.tables.chapters[0]._id,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      consentGrantId: GRANT_ID,
      consentGrantVersion: 2,
      committedAt: Date.now(),
      authorityRevision: room.authorityRevision,
      status: "COMMITTED",
    });
  }
  await invoke(
    consent.withdraw,
    db.asAdult(OWNER_ID, { storytime_reauthenticated_at: Date.now() }),
    withdrawal,
  );
  return { room, job: { intentId: db.tables.callShutdownIntents[0]._id } };
}

const intent = () => fixture.db.tables.callShutdownIntents[0];
const call = () => fixture.db.tables.callSessions[0];
const jobs = () =>
  fixture.db.tables.scheduledCallJobs.filter((job) => job.functionName === "callShutdown:process");

describe("leased lobby shutdown", () => {
  it("runs internally and closes an exact origin-bound lobby once across concurrent invocations", async () => {
    const { room, job } = await revoke();
    const endingVersion = call().version;
    expect(jobs()).toEqual([expect.objectContaining({ timestamp: ISSUED_AT, args: job })]);
    for (const handler of Object.values(shutdown)) expect(handler.isInternal).toBe(true);
    fetchLobby.mockImplementationOnce(async () => confirmed());
    await Promise.all([processJob(job), processJob(job)]);
    await processJob(job);

    expect(fetchLobby).toHaveBeenCalledTimes(1);
    const [url, request] = fetchLobby.mock.calls[0];
    expect(String(url)).toBe(`${origin}/api/internal/lobby-shutdown`);
    expect(request).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${syntheticBearer}`, "content-type": "application/json" },
    });
    expect(JSON.parse(String(request?.body))).toEqual({
      environment: "test",
      ...job,
      callId: room.callId,
      authorityRevision: room.authorityRevision + 1,
      roomName: room.roomName,
      roomSid: room.roomSid,
    });
    expect(call()).toMatchObject({
      status: "ENDED",
      open: false,
      version: Number(endingVersion) + 1,
    });
    expect(intent()).toMatchObject({ status: "COMPLETED", attempt: 1 });
    expect(intent()).not.toHaveProperty("leaseExpiresAt");
  });

  it.each(["stale revision", "wrong loss", "wrong chapter", "wrong room", "wrong environment"])(
    "dead-letters a %s before any outbound request",
    async (reason) => {
      const { job } = await revoke();
      if (reason === "stale revision")
        call().authorityRevision = Number(call().authorityRevision) + 1;
      if (reason === "wrong loss") fixture.db.tables.consentAuthorityLosses[0].grantVersion = 4;
      if (reason === "wrong chapter") fixture.db.tables.chapters[0].profileId = "unrelated-profile";
      if (reason === "wrong room") intent().lobbyRoom = { roomName: "other", roomSid: "other" };
      if (reason === "wrong environment") call().environment = "development";
      await processJob(job);
      expect(fetchLobby).not.toHaveBeenCalled();
      expect(call()).toMatchObject({ status: "ENDING", open: true });
      expect(intent()).toMatchObject({ status: "DEAD_LETTER" });
    },
  );

  it("renews the lease, recovers an abandoned run and fences late results even after reclaim", async () => {
    const { job } = await revoke();
    const first = await mutate(shutdown.claim, job);
    expect(first).toEqual({ ...job, attempt: 1 });
    if (!first) throw new Error("missing first lease");
    const firstExpiry = Number(intent().leaseExpiresAt);
    vi.setSystemTime(firstExpiry - 1);
    await mutate(shutdown.heartbeat, first);
    const extendedExpiry = Number(intent().leaseExpiresAt);
    expect(extendedExpiry).toBeGreaterThan(firstExpiry);
    expect(intent().heartbeatAt).toBe(firstExpiry - 1);
    vi.setSystemTime(firstExpiry);
    await processJob(job);
    expect(intent()).toMatchObject({ status: "RUNNING", attempt: 1 });

    vi.setSystemTime(extendedExpiry);
    await mutate(shutdown.settle, { ...first, roomAbsent: true });
    expect(call().status).toBe("ENDING");
    await mutate(shutdown.recoverDue, {});
    expect(intent()).toMatchObject({
      status: "PENDING",
      attempt: 1,
      notBefore: extendedExpiry + 1000,
    });
    expect(jobs().at(-1)).toMatchObject({ timestamp: extendedExpiry + 1000, args: job });
    expect(await mutate(shutdown.claim, job)).toBeNull();
    vi.setSystemTime(extendedExpiry + 1000);
    const second = await mutate(shutdown.claim, job);
    expect(second).toEqual({ ...job, attempt: 2 });
    if (!second) throw new Error("missing second lease");
    const before = fixture.db.snapshot();
    expect(await mutate(shutdown.heartbeat, first)).toBeNull();
    await mutate(shutdown.settle, { ...first, roomAbsent: true });
    expect(fixture.db.snapshot()).toEqual(before);
    await mutate(shutdown.settle, { ...second, roomAbsent: true });
    expect(call().status).toBe("ENDED");
    expect(intent().status).toBe("COMPLETED");
  });

  it("recovers an already-pending intent and backs off when a provider response is lost", async () => {
    const { job } = await revoke();
    const providerBodies: unknown[] = [];
    fetchLobby
      .mockImplementationOnce(async (_url, request) => {
        providerBodies.push(JSON.parse(String(request?.body)));
        throw new Error("synthetic response lost after room removal");
      })
      .mockImplementationOnce(async (_url, request) => {
        providerBodies.push(JSON.parse(String(request?.body)));
        return confirmed();
      });
    fixture.db.tables.scheduledCallJobs = [];
    await mutate(shutdown.recoverDue, {});
    expect(jobs()).toEqual([expect.objectContaining({ timestamp: ISSUED_AT, args: job })]);
    await processJob(job);
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1, notBefore: ISSUED_AT + 1000 });
    expect(call().status).toBe("ENDING");
    vi.setSystemTime(ISSUED_AT + 999);
    await processJob(job);
    expect(fetchLobby).toHaveBeenCalledTimes(1);
    vi.setSystemTime(ISSUED_AT + 1000);
    await processJob(job);
    expect(providerBodies).toHaveLength(2);
    expect(providerBodies[0]).toEqual(providerBodies[1]);
    expect(intent()).toMatchObject({ status: "COMPLETED", attempt: 2 });
  });

  it("backs off with unavailable configuration and dead-letters after the bounded attempts", async () => {
    const { job } = await revoke();
    vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", undefined);
    for (const [index, delay] of [1000, 2000, 4000, 8000].entries()) {
      const now = Date.now();
      await processJob(job);
      expect(intent()).toMatchObject({
        attempt: index + 1,
        notBefore: now + delay,
        status: "PENDING",
      });
      vi.setSystemTime(now + delay);
    }
    await processJob(job);
    await processJob(job);
    expect(fetchLobby).not.toHaveBeenCalled();
    expect(call().status).toBe("ENDING");
    expect(intent()).toMatchObject({ status: "DEAD_LETTER", attempt: 5 });
  });

  it("bounds a stalled request even when the transport ignores abort", async () => {
    const { job } = await revoke();
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(ISSUED_AT);
    const entered = new Promise<void>((resolve) => {
      fetchLobby.mockImplementationOnce(() => {
        resolve();
        return new Promise<Response>(() => {});
      });
    });
    const action = processJob(job);
    await entered;
    await vi.advanceTimersByTimeAsync(4999);
    expect(intent().status).toBe("RUNNING");
    await vi.advanceTimersByTimeAsync(1);
    await action;
    expect(fetchLobby.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1, notBefore: ISSUED_AT + 6000 });
    expect(call().status).toBe("ENDING");
  });

  it("does not send the bearer to an origin configured with credentials and a path", async () => {
    const { job } = await revoke();
    vi.stubEnv(
      "STORYTIME_WEB_ORIGIN",
      "https://storytime.synthetic.example@untrusted.invalid/path",
    );
    await processJob(job);
    expect(fetchLobby).not.toHaveBeenCalled();
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1 });
  });

  it.each([
    ["invalid JSON", () => new Response("{")],
    ["extra fields", () => Response.json({ ok: true, roomAbsent: true, extra: true })],
    ["unconfirmed", () => Response.json({ ok: true, roomAbsent: false })],
    ["non-200", () => Response.json({ ok: true, roomAbsent: true }, { status: 202 })],
    ["redirect", () => Response.redirect("https://other.synthetic.example")],
    ["oversized", () => new Response(" ".repeat(300) + '{"ok":true,"roomAbsent":true}')],
  ])("retries a %s response without ending the call", async (_case, response) => {
    const { job } = await revoke();
    fetchLobby.mockImplementationOnce(async () => response());
    await processJob(job);
    expect(fetchLobby).toHaveBeenCalledTimes(1);
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1 });
    expect(call().status).toBe("ENDING");
  });

  it("preserves deletion and keeps recording unverified after closing a pre-handoff lobby", async () => {
    const { room, job } = await revoke(true);
    const { db } = fixture;
    Object.assign(db.tables.chapters[0], { status: "DELETING", version: 5 });
    db.tables.dataRemovalRequests.push(pendingDeletion());
    const before = db.snapshot();
    fetchLobby.mockImplementationOnce(async () => confirmed());
    await processJob(job);
    expect(fetchLobby).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchLobby.mock.calls[0][1]?.body))).toMatchObject({
      authorityRevision: room.authorityRevision + 2,
      roomName: room.roomName,
      roomSid: room.roomSid,
    });
    expect(db.tables.chapters).toEqual(before.chapters);
    expect(db.tables.dataRemovalRequests).toEqual(before.dataRemovalRequests);
    expect(db.tables.callSessions).toEqual(before.callSessions);
    expect(intent()).toMatchObject({ status: "DEAD_LETTER", stopRecording: true });
  });

  it("rejects production execution and a revision change during an in-flight request", async () => {
    const { job } = await revoke();
    const isolated = fixture.db.snapshot();
    vi.stubEnv("APP_ENV", "production");
    await processJob(job);
    expect(fetchLobby).not.toHaveBeenCalled();
    expect(call().status).toBe("ENDING");
    expect(intent().status).toBe("DEAD_LETTER");

    vi.stubEnv("APP_ENV", "test");
    Object.assign(intent(), isolated.callShutdownIntents[0]);
    fetchLobby.mockImplementationOnce(async () => {
      call().authorityRevision = Number(call().authorityRevision) + 1;
      return confirmed();
    });
    await processJob(job);
    expect(fetchLobby).toHaveBeenCalledTimes(1);
    expect(call()).toMatchObject({ status: "ENDING", open: true });
    expect(intent().status).toBe("DEAD_LETTER");
  });
});
