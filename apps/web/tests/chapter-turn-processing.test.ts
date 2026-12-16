import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chapterTurnProcessingResponses,
  chapterTurnStages,
  type ChapterTurnLease,
  type ChapterTurnUsage,
} from "../../../packages/validators/src/chapterTurnProcessing";
import { GRANT_ID } from "./fixtures/callDb";
import { FAMILY_ID, ISSUED_AT, PROFILE_ID, type TestContext } from "./fixtures/invitationDb";
import { createRecordingFixture, devices, request } from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const server = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: server.httpActionGeneric,
    action: server.actionGeneric,
    internalAction: server.internalActionGeneric,
    internalMutation: server.internalMutationGeneric,
    internalQuery: server.internalQueryGeneric,
    mutation: server.mutationGeneric,
    query: server.queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const secret = "synthetic-turn-service-credential";
const fence = {
  jobId: "job",
  workerId: "worker",
  leaseToken: "123e4567-e89b-42d3-a456-426614174000",
};
const run = vi.fn<(name: string, args: unknown) => Promise<unknown>>();
const setupAuthority = vi.hoisted(() => ({ live: vi.fn(), setup: vi.fn() }));
vi.mock("../../../convex/lib/chapterSetup", async (importOriginal) => {
  const chapterSetup = await importOriginal<Record<string, unknown>>();
  return {
    ...chapterSetup,
    readLiveSetupAuthority: setupAuthority.live,
    readSetupAuthority: setupAuthority.live,
    readLockedSetup: setupAuthority.setup,
  };
});

type Handler = { _handler: (ctx: TestContext, args: unknown) => Promise<unknown> };
const turnHandlers = await vi.importActual<Record<string, Handler>>("../../../convex/chapterTurns");

function approved(durationMs: number) {
  const usage = chapterTurnStages.map((stage, index): ChapterTurnUsage => ({
    stage,
    status: "succeeded",
    provider: "fixture",
    model: `fixture-${stage}`,
    units: index === 0 ? durationMs : 1,
    unit: index === 0 ? "audio_ms" : "request",
    costMicros: 0,
  }));
  return {
    kind: "approved",
    caption: "The stars are gone, but one little sparkle is waiting by the path.",
    storyBeat: "discarded-fixture-story-beat",
    nextTurnPrompt: "discarded-fixture-prompt",
    image: { art: "stars" },
    usage,
  };
}

type Context = {
  runQuery: (ref: FunctionReference<"query">, args: unknown) => Promise<unknown>;
  runMutation: (ref: FunctionReference<"mutation">, args: unknown) => Promise<unknown>;
};
type Action = { _handler: (ctx: Context, request: Request) => Promise<Response> };

function post(operation: string, body: unknown, credential: string | null = secret) {
  const path = `/internal/chapter-turn/${operation}`;
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing registered route ${path}`);
  const action = match[0] as unknown as Action;
  return action._handler(
    {
      runQuery: (ref, args) => run(getFunctionName(ref), args),
      runMutation: (ref, args) => run(getFunctionName(ref), args),
    },
    new Request(`https://synthetic.convex.site${path}`, {
      method: "POST",
      headers: credential ? { authorization: `Bearer ${credential}` } : {},
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  run.mockReset();
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("CHAPTER_TURN_WORKER_SECRET", secret);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("registered submitted-turn worker HTTP routes", () => {
  it.each([
    ["list-ready", "listWorkerReady", { limit: 8 }, { jobIds: ["job"] }],
    ["claim", "claimWorker", { jobId: "job", workerId: "worker" }, { job: null }],
    ["heartbeat", "heartbeatWorker", fence, { job: null }],
    ["finish", "finishWorker", { ...fence, output: approved(500) }, { accepted: true }],
    ["fail", "failWorker", { ...fence, code: "source_unavailable", usage: [] }, { accepted: true }],
  ])("dispatches %s with the validated request", async (operation, handler, body, result) => {
    run.mockResolvedValueOnce(result);
    const response = await post(operation, body);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(result);
    expect(run.mock.calls).toEqual([[`chapterTurns:${handler}`, body]]);
  });

  it.each([
    ["list-ready", { limit: 0 }],
    ["claim", { jobId: "job", workerId: "worker", startMs: 0 }],
    ["heartbeat", { ...fence, leaseToken: "stale" }],
    ["finish", { ...fence, output: { transcript: "synthetic" } }],
    ["fail", { ...fence, code: "provider error text", usage: [] }],
  ])("rejects malformed %s requests before dispatch", async (operation, body) => {
    const response = await post(operation, body);
    expect(response.status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([null, "synthetic-other-service-credential"])(
    "rejects missing or mismatched worker credentials",
    async (credential) => {
      const response = await post("heartbeat", fence, credential);
      expect(response.status).toBe(401);
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["APP_ENV", "production"],
    ["NODE_ENV", "production"],
    ["CHAPTER_TURN_PROCESSING", "sample"],
  ])("keeps the worker lane closed with %s=%s", async (key, value) => {
    vi.stubEnv(key, value);
    const response = await post("list-ready", {});
    expect(response.status).toBe(404);
    expect(run).not.toHaveBeenCalled();
  });
});

// The existing chapter-turn suites exercise the complete recording and setup handshake. This
// fixture starts at that boundary so worker tests can isolate races and drive real HTTP handlers.
async function activeTurn(enableProcessingConsent = true) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");

  const fixture = createRecordingFixture();
  await fixture.runMutation(() =>
    devices.register._handler(fixture.caller, { environment: "test", platform: "ios" }),
  );
  const call = {
    _id: "call",
    version: 8,
    authorityRevision: 4,
    environment: "test",
    chapterId: "chapter",
    profileId: PROFILE_ID,
    familyId: FAMILY_ID,
    open: true,
    status: "ACTIVE",
    consentGrantId: GRANT_ID,
    consentGrantVersion: 2,
  };
  const chapter = { _id: call.chapterId, version: 6, status: "STORY_ACTIVE" };
  const binding = {
    environment: "test",
    callId: call._id,
    chapterId: chapter._id,
    authorityRevision: 3,
    chapterRoomName: "room-chapter",
    roomSid: "RM_fixture",
    remoteParticipantId: "confirmed-remote",
    childParticipantId: "confirmed-child",
    supervisorParticipantId: "confirmed-supervisor",
  };
  const provision = {
    roomSid: binding.roomSid,
    handoffRevision: binding.authorityRevision,
    authorityRevision: call.authorityRevision,
  };
  const recording = {
    _id: "recording",
    callId: call._id,
    chapterId: chapter._id,
    version: 3,
    startedAt: ISSUED_AT - 1000,
    binding: { ...binding },
  };
  const connections = { remote: "PA_remote_fixture", child: "PA_child_fixture" };
  const setup = {
    _id: "setup",
    callId: call._id,
    recordingId: recording._id,
    choices: [
      { category: "character", optionId: "character-moon-cat" },
      { category: "setting", optionId: "setting-cloud-garden" },
      { category: "problem", optionId: "problem-lost-stars" },
      { category: "tone", optionId: "tone-cozy" },
      { category: "visualFormat", optionId: "visual-format-picture-book" },
    ],
  };
  const baton = {
    _id: "baton",
    schemaVersion: 1,
    setupId: setup._id,
    callId: call._id,
    callVersion: call.version,
    chapterId: chapter._id,
    chapterVersion: chapter.version,
    authorityRevision: call.authorityRevision,
    holderRole: "remote",
    holderParticipantId: binding.remoteParticipantId,
    status: "OPEN",
    openedAt: ISSUED_AT,
    expiresAt: ISSUED_AT + 120_000,
    version: 1,
  };
  const segment = {
    _id: "microphone-segment",
    chapter: { ...binding },
    recordingId: recording._id,
    role: "remote",
    source: "microphone",
    participantSid: connections.remote,
    trackSid: "TR_microphone_fixture",
    publishedAt: ISSUED_AT,
    confirmedAt: ISSUED_AT,
    open: true,
    stopRequested: false,
  };
  Object.assign(fixture.tables, {
    callSessions: [call],
    chapters: [chapter],
    chapterRecordings: [recording],
    chapterSetups: [setup],
    chapterBatons: [baton],
    chapterSegments: [segment],
  });
  await fixture.db.patch(GRANT_ID, {
    scopes: [
      "child_session",
      "chapter_capture",
      ...(enableProcessingConsent ? ["submitted_turn_processing"] : []),
    ],
  });
  setupAuthority.setup.mockReturnValue(setup);
  setupAuthority.live.mockImplementation(() => ({
    environment: "test",
    call,
    chapter,
    recording,
    connections,
    role: "remote",
    profile: { ageBand: "6-8" },
    room: { binding, media: { ...binding }, provision },
  }));
  const ctx = fixture.asAdult(null);
  const runAt = vi.fn(async () => "scheduled");
  Object.assign(ctx, { scheduler: { runAt } });
  Object.assign(fixture.caller, { scheduler: { runAt } });
  const invoke = (handler: string, args: unknown) =>
    fixture.runMutation(() =>
      turnHandlers[handler]._handler(handler === "command" ? fixture.caller : ctx, args),
    );
  run.mockImplementation((ref, args) => invoke(ref.split(":")[1], args));

  const readArgs = { callId: call._id, participantSid: connections.remote };
  const command = (kind: string, requestId: string, version = baton.version) =>
    invoke("command", {
      ...readArgs,
      command: kind,
      requestId,
      expectedCallVersion: call.version,
      expectedAuthorityRevision: call.authorityRevision,
      expectedChapterVersion: chapter.version,
      expectedBatonVersion: version,
    });
  expect(await command("start", request(201))).toMatchObject({ phase: "capturing" });
  vi.setSystemTime(ISSUED_AT + 500);
  const submitVersion = baton.version;
  const submit = () => command("submit", request(202), submitVersion);
  return { fixture, call, chapter, recording, binding, provision, segment, runAt, invoke, submit };
}

async function rpc(operation: string, body: unknown): Promise<unknown> {
  const response = await post(operation, body);
  expect(response.status).toBe(200);
  return response.json();
}

async function leaseJob(jobId: string, workerId = "worker"): Promise<ChapterTurnLease> {
  const { job } = chapterTurnProcessingResponses.claim.parse(
    await rpc("claim", { jobId, workerId }),
  );
  expect(job).not.toBeNull();
  if (!job) throw new Error("Missing test lease");
  return job;
}

function leaseFence({ jobId, workerId, leaseToken }: ChapterTurnLease) {
  return { jobId, workerId, leaseToken };
}

describe("synthetic submitted-turn job lifecycle", () => {
  it.each([
    "segment at live revision",
    "stale interval",
    "recording revision",
    "room revision",
    "provision handoff",
    "provision authority",
    "other participant",
  ])("refuses a ready job with a mismatched %s", async (change) => {
    const { fixture, call, segment, recording, binding, provision, submit } = await activeTurn();
    await submit();
    const [{ _id: jobId }] = fixture.tables.chapterTurnJobs;
    expect(await rpc("list-ready", {})).toEqual({ jobIds: [jobId] });
    switch (change) {
      case "segment at live revision":
        segment.chapter.authorityRevision = call.authorityRevision;
        break;
      case "stale interval": {
        const state = fixture.tables.chapterTurns[0].state as {
          interval: { authorityRevision: number };
        };
        state.interval.authorityRevision = binding.authorityRevision;
        break;
      }
      case "recording revision":
        recording.binding.authorityRevision--;
        break;
      case "room revision":
        binding.authorityRevision--;
        break;
      case "provision handoff":
        provision.handoffRevision--;
        break;
      case "provision authority":
        provision.authorityRevision--;
        break;
      case "other participant":
        segment.chapter.childParticipantId = "different-child";
        break;
    }
    expect(await rpc("claim", { jobId, workerId: "worker" })).toEqual({ job: null });
    expect(fixture.tables.chapterTurnJobs[0]).toMatchObject({ status: "cancelled" });
    expect(fixture.tables.chapterTurnScenes).toBeUndefined();
  });

  it("seals once, binds the exact microphone, and publishes a reviewed scene and usage once", async () => {
    const current = await activeTurn();
    expect(await current.submit()).toMatchObject({ phase: "processing" });
    expect(await current.submit()).toMatchObject({ phase: "processing" });
    const jobs = current.fixture.tables.chapterTurnJobs;
    expect(jobs).toHaveLength(1);
    const [{ _id: jobId }] = jobs;
    expect(
      current.runAt.mock.calls.filter(
        (args: unknown[]) => (args[2] as { jobId?: string })?.jobId === jobId,
      ),
    ).toHaveLength(1);
    expect(await rpc("list-ready", { limit: 1 })).toEqual({ jobIds: [jobId] });
    const job = await leaseJob(jobId);
    expect(job.seal).toEqual({
      status: "submitted",
      turnId: jobs[0].turnId,
      sealedBatonVersion: 3,
      authorityRevision: current.call.authorityRevision,
      startMs: 1000,
      endMs: 1500,
      track: {
        environment: "test",
        callId: current.call._id,
        chapterId: current.chapter._id,
        recordingId: current.recording._id,
        segmentId: current.segment._id,
        speaker: "remote",
        participantSid: current.segment.participantSid,
        trackSid: current.segment.trackSid,
      },
    });
    expect(await rpc("claim", { jobId, workerId: "other-worker" })).toEqual({ job: null });
    expect(await rpc("heartbeat", { ...leaseFence(job), workerId: "other-worker" })).toEqual({
      job: null,
    });
    expect(await rpc("heartbeat", leaseFence(job))).toMatchObject({ job: { seal: job.seal } });
    const finished = { ...leaseFence(job), output: approved(500) };
    expect(await rpc("finish", finished)).toEqual({ accepted: true });
    expect(await rpc("finish", finished)).toEqual({ accepted: true });
    expect(await rpc("finish", { ...finished, output: approved(499) })).toEqual({
      accepted: false,
    });
    expect(
      await rpc("finish", { ...finished, output: { ...finished.output, image: { art: "ocean" } } }),
    ).toEqual({ accepted: false });
    expect(jobs[0]).toMatchObject({
      status: "published",
      settlements: [{ usage: finished.output.usage }],
    });
    expect(current.fixture.tables.chapterTurnScenes).toHaveLength(1);
    expect(current.fixture.tables.chapterTurnScenes[0]).toMatchObject({
      caption: finished.output.caption,
      fallback: false,
    });
    expect(current.fixture.tables.chapterBatons[0]).toMatchObject({
      status: "OPEN",
      holderRole: "child",
    });
    expect(current.fixture.storedJson()).not.toContain("discarded-fixture");
    expect(current.fixture.storedJson()).not.toContain(job.leaseToken);
  });

  it("denies submit when recording is permitted without submitted-turn processing consent", async () => {
    const current = await activeTurn(false);
    expect(await current.submit()).toBeNull();
    expect(await rpc("list-ready", {})).toEqual({ jobIds: [] });
    expect(current.fixture.tables.chapterTurnJobs).toBeUndefined();
  });

  it.each(["withdrawal", "quarantine", "microphone replacement", "supersession"])(
    "refuses heartbeat and publication after %s",
    async (change) => {
      const current = await activeTurn();
      await current.submit();
      const [{ _id: jobId }] = current.fixture.tables.chapterTurnJobs;
      const job = await leaseJob(jobId);
      if (change === "withdrawal") {
        await current.fixture.db.patch(GRANT_ID, { scopes: ["child_session", "chapter_capture"] });
      } else if (change === "quarantine") {
        await current.fixture.db.insert("chapterDeletionRequests", {
          chapterId: current.chapter._id,
          status: "quarantined",
        });
      } else if (change === "microphone replacement") {
        await current.fixture.db.patch(current.segment._id, { trackSid: "TR_replacement" });
      } else {
        current.call.version++;
      }
      if (change === "microphone replacement" || change === "withdrawal") {
        expect(await rpc("heartbeat", leaseFence(job))).toEqual({ job: null });
      }
      expect(await rpc("finish", { ...leaseFence(job), output: approved(500) })).toEqual({
        accepted: false,
      });
      expect(current.fixture.tables.chapterTurnJobs[0]).toMatchObject({ status: "cancelled" });
      expect(current.fixture.tables.chapterTurnScenes).toBeUndefined();
    },
  );

  it("publishes a reviewed fallback when the worker caption is outside the catalogue", async () => {
    const current = await activeTurn();
    await current.submit();
    const [{ _id: jobId }] = current.fixture.tables.chapterTurnJobs;
    const job = await leaseJob(jobId);
    const caption = "Unreviewed synthetically generated caption";
    expect(
      await rpc("finish", { ...leaseFence(job), output: { ...approved(500), caption } }),
    ).toEqual({ accepted: true });
    expect(current.fixture.tables.chapterTurnScenes[0]).toMatchObject({ fallback: true });
    expect(current.fixture.storedJson()).not.toContain(caption);
  });

  it("fences dead workers, honors retry backoff, and settles exhaustion with a reviewed fallback", async () => {
    const current = await activeTurn();
    await current.submit();
    const [{ _id: jobId }] = current.fixture.tables.chapterTurnJobs;
    const first = await leaseJob(jobId);
    vi.setSystemTime(first.leaseUntil);
    const second = await leaseJob(jobId, "restart");
    expect(second).toMatchObject({ attempt: 2, seal: first.seal });
    expect(await rpc("heartbeat", leaseFence(first))).toEqual({ job: null });
    const failure = { ...leaseFence(second), code: "provider_unavailable", usage: [] };
    expect(await rpc("fail", failure)).toEqual({ accepted: true });
    expect(await rpc("fail", failure)).toEqual({ accepted: true });
    expect(await rpc("list-ready", {})).toEqual({ jobIds: [] });
    vi.setSystemTime(Date.now() + 750);
    const third = await leaseJob(jobId, "restart");
    expect(third).toMatchObject({ attempt: 3, seal: first.seal });
    expect(await rpc("fail", { ...failure, ...leaseFence(third) })).toEqual({ accepted: true });
    expect(current.fixture.tables.chapterTurnJobs[0]).toMatchObject({
      status: "published",
      attempt: 3,
    });
    expect(current.fixture.tables.chapterTurnScenes[0]).toMatchObject({ fallback: true });
    expect(current.fixture.tables.chapterBatons[0]).toMatchObject({ holderRole: "child" });
  });

  it("expires the lease at the canonical deadline and recovers a missed fallback timer", async () => {
    const current = await activeTurn();
    await current.submit();
    const [{ _id: jobId }] = current.fixture.tables.chapterTurnJobs;
    const lease = await leaseJob(jobId);
    vi.setSystemTime(lease.fallbackAt);
    expect(await rpc("finish", { ...leaseFence(lease), output: approved(500) })).toEqual({
      accepted: false,
    });
    await current.invoke("recoverDue", {});
    expect(current.fixture.tables.chapterTurnScenes).toEqual([
      expect.objectContaining({ fallback: true }),
    ]);
    expect(await rpc("list-ready", {})).toEqual({ jobIds: [] });
  });
});
