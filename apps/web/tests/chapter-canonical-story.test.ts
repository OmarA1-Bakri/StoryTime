import { createHash } from "node:crypto";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  chapterTurnProcessingRequests,
  chapterTurnProcessingResponses,
  type ChapterTurnUsage,
} from "../../../packages/validators/src/chapterTurnProcessing";
import {
  runChapterTurnBatch,
  type ChapterTurnProcessingDependencies,
} from "../../worker/src/jobs/chapterTurnProcessing";
import {
  createChapterTurnClient,
  type ChapterTurnClient,
  type ChapterTurnSeal,
} from "../../worker/src/providers/chapterTurnClient";
import { OpenAiSafetyProvider } from "../../worker/src/providers/safety/SafetyProvider";
import { OpenAiStructuredStoryProvider } from "../../worker/src/providers/story/StructuredStoryProvider";
import { createSyntheticSubmittedTurnSource } from "../../worker/src/providers/storage/SubmittedTurnSource";
import { GRANT_ID } from "./fixtures/callDb";
import { FAMILY_ID, ISSUED_AT, PROFILE_ID, type TestContext } from "./fixtures/invitationDb";
import { createRecordingFixture, devices, request } from "./fixtures/recordingDb";

const periodicDelay = vi.hoisted(() => vi.fn<(signal: AbortSignal) => Promise<void>>());
vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...timers,
    setTimeout: (ms?: number, value?: unknown, options?: { signal?: AbortSignal }) =>
      ms === 1000 && options?.signal
        ? periodicDelay(options.signal).then(() => value)
        : timers.setTimeout(ms, value, options),
  };
});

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

const setupAuthority = vi.hoisted(() => ({ live: vi.fn(), locked: vi.fn() }));
vi.mock("../../../convex/lib/chapterSetup", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readLiveSetupAuthority: setupAuthority.live,
  readSetupAuthority: setupAuthority.live,
  readLockedSetup: setupAuthority.locked,
}));

type Handler = { _handler: (ctx: TestContext, args: unknown) => Promise<unknown> };
type RunFunction = (
  ref: FunctionReference<"query" | "mutation">,
  args: unknown,
) => Promise<unknown>;
type HttpAction = {
  _handler: (
    ctx: { runQuery: RunFunction; runMutation: RunFunction },
    request: Request,
  ) => Promise<Response>;
};
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const turnHandlers = await vi.importActual<Record<string, Handler>>("../../../convex/chapterTurns");

const queueOrigin = "https://synthetic.convex.site";
const routePrefix = "/internal/chapter-turn/";
const serviceKey = "chapter-canonical-story-fixture-key";
const workerId = "chapter-canonical-story-worker";
const durationMs = 500;
const submittedAt = ISSUED_AT + durationMs;
const transcript = "A paper crane circles the clock tower.";
const candidateStory = {
  storyBeat: "The crane finds a striped envelope.",
  childSafeCaption: "The stars are gone, but one little sparkle is waiting by the path.",
  nextTurnPrompt: "Where should the crane take the envelope?",
  imagePrompt: "Illustrate a paper crane holding a striped envelope.",
  continuitySummary: "The clock tower and striped envelope remain in the crane story.",
  safetyDisposition: "allowed",
};
const candidateImage = { art: "ocean" };
const reviewedFallback = {
  art: "stars",
  caption: "A soft light glows while the story takes a breath.",
  fallback: true,
};
const network = vi.fn(() => {
  throw new Error("Unexpected network request in chapter canonical story test");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(ISSUED_AT);
  periodicDelay.mockReset();
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("CHAPTER_TURN_WORKER_SECRET", serviceKey);
  vi.stubEnv("STORYTIME_SYNTHETIC_PROCESSOR_RETENTION", undefined);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  network.mockClear();
  vi.stubGlobal("fetch", network);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(network).not.toHaveBeenCalled();
});

// Reuse the recording DB fixture and start at the locked setup boundary. The turn commands,
// processing-consent checks, worker routes, and settlement all run their registered handlers.
async function submitTurn() {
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
  const recording = {
    _id: "recording",
    callId: call._id,
    chapterId: chapter._id,
    version: 3,
    startedAt: ISSUED_AT - 1000,
    binding,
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
    chapter: binding,
    recordingId: recording._id,
    role: "remote",
    source: "microphone",
    participantSid: connections.remote,
    trackSid: "TR_microphone_fixture",
    publishedAt: ISSUED_AT - 100,
    confirmedAt: ISSUED_AT - 100,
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
    scopes: ["child_session", "chapter_capture", "submitted_turn_processing"],
  });
  setupAuthority.locked.mockReturnValue(setup);
  setupAuthority.live.mockReturnValue({
    environment: "test",
    call,
    chapter,
    recording,
    connections,
    role: "remote",
    profile: { ageBand: "6-8" },
    room: {
      binding,
      media: binding,
      provision: {
        roomSid: binding.roomSid,
        handoffRevision: binding.authorityRevision,
        authorityRevision: call.authorityRevision,
      },
    },
  });
  const internal = fixture.asAdult(null);
  const scheduler = { runAt: async () => "scheduled" };
  Object.assign(internal, { scheduler });
  Object.assign(fixture.caller, { scheduler });
  const command = (kind: "start" | "submit", requestId: string) =>
    fixture.runMutation(() =>
      turnHandlers.command._handler(fixture.caller, {
        callId: call._id,
        participantSid: connections.remote,
        command: kind,
        requestId,
        expectedCallVersion: call.version,
        expectedAuthorityRevision: call.authorityRevision,
        expectedChapterVersion: chapter.version,
        expectedBatonVersion: baton.version,
      }),
    );
  expect(await command("start", request(301))).toMatchObject({ phase: "capturing" });
  vi.setSystemTime(submittedAt);
  expect(await command("submit", request(302))).toMatchObject({ phase: "processing" });
  expect(fixture.tables.chapterTurnJobs).toHaveLength(1);

  const track: ChapterTurnSeal["track"] = {
    environment: "test",
    callId: call._id,
    chapterId: chapter._id,
    recordingId: recording._id,
    segmentId: segment._id,
    speaker: "remote",
    participantSid: connections.remote,
    trackSid: segment.trackSid,
  };
  const invoke: RunFunction = (ref, args) => {
    const [module, name] = getFunctionName(ref).split(":");
    if (module !== "chapterTurns" || !Object.hasOwn(turnHandlers, name)) {
      throw new Error("Unexpected synthetic Convex function");
    }
    return fixture.runMutation(() => turnHandlers[name]._handler(internal, args));
  };
  return { fixture, track, invoke };
}

const models = {
  stt: "submitted-wav-v1",
  transcript_safety: "synthetic-text-review-v1",
  story: "synthetic-story-v1",
  story_safety: "synthetic-text-review-v1",
  image: "synthetic-art-v1",
  image_safety: "reviewed-art-catalogue-v1",
} satisfies Record<ChapterTurnUsage["stage"], string>;

const seed = {
  character: "character-moon-cat",
  setting: "setting-cloud-garden",
  problem: "problem-lost-stars",
  tone: "tone-cozy",
  visualFormat: "visual-format-picture-book",
};
const summaryCategory = "synthetic-summary-hit";
const reviewedText = [
  candidateStory.storyBeat,
  candidateStory.childSafeCaption,
  candidateStory.nextTurnPrompt,
  candidateStory.imagePrompt,
  candidateStory.continuitySummary,
].join("\n");

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

function holdPeriodicHeartbeat() {
  let armed = false;
  let tick: (() => void) | undefined;
  periodicDelay.mockImplementation(
    (signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const cancel = () => {
          tick = undefined;
          reject(signal.reason);
        };
        signal.addEventListener("abort", cancel, { once: true });
        armed = true;
        tick = () => {
          tick = undefined;
          signal.removeEventListener("abort", cancel);
          resolve();
        };
      }),
  );
  return {
    get armed() {
      return armed;
    },
    release() {
      if (!tick) return false;
      tick();
      return true;
    },
  };
}

const cases = [
  { scenario: "allowed", settlement: "finish", blockedStage: null },
  { scenario: "summary blocked", settlement: "fail", blockedStage: "story_safety" },
  { scenario: "disposition replaced", settlement: "fail", blockedStage: "story" },
  { scenario: "consent withdrawn", settlement: null, blockedStage: null },
] as const;

it.each(cases)(
  "runs canonical story and moderation through the chapter worker when $scenario",
  async ({ scenario, settlement, blockedStage }) => {
    const { fixture, track, invoke } = await submitTurn();
    const [pendingJob] = fixture.tables.chapterTurnJobs;
    const [submittedTurn] = fixture.tables.chapterTurns;
    expect(pendingJob).toMatchObject({ status: "pending", attempt: 0, turnId: submittedTurn._id });
    expect(submittedTurn.state).toMatchObject({ kind: "submitted" });
    expect(fixture.tables.chapterBatons).toEqual([
      expect.objectContaining({
        status: "PROCESSING",
        currentTurnId: submittedTurn._id,
        version: 3,
      }),
    ]);
    expect(fixture.tables.chapterTurnScenes).toBeUndefined();
    const existingEvents = fixture.tables.chapterSetupEvents.length;

    const routes: string[] = [];
    const receipts: Array<{
      operation: "finish" | "fail";
      body: unknown;
      status: number;
      accepted: boolean;
    }> = [];
    let committed: ReturnType<typeof fixture.snapshot> | undefined;
    const periodicHeartbeat = holdPeriodicHeartbeat();
    const postcommitHeartbeatStarted = barrier();
    let postcommitHeartbeat: ReturnType<ChapterTurnClient["heartbeat"]> | undefined;
    let heartbeatArmedBeforeSettlement = false;
    const queue = createChapterTurnClient(queueOrigin, serviceKey, async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const match = http.lookup(url.pathname, "POST");
      if (url.origin !== queueOrigin || !url.pathname.startsWith(routePrefix) || !match) {
        throw new Error("Unexpected synthetic Convex route");
      }
      const operation = url.pathname.slice(routePrefix.length);
      routes.push(operation);
      const settles = operation === "finish" || operation === "fail";
      if (settles && !committed) heartbeatArmedBeforeSettlement = periodicHeartbeat.armed;
      const body: unknown = settles ? await request.clone().json() : null;
      const handler = match[0] as unknown as HttpAction;
      const response = await handler._handler({ runQuery: invoke, runMutation: invoke }, request);
      if (settles) {
        const { accepted } = chapterTurnProcessingResponses[operation].parse(
          await response.clone().json(),
        );
        receipts.push({ operation, body, status: response.status, accepted });
        if (response.ok && accepted && !committed) {
          // Lose the reply after the registered Convex handler has committed.
          committed = fixture.snapshot();
          if (periodicHeartbeat.release()) {
            // If the worker left the tick armed, let its registered heartbeat observe
            // the terminal job before the settlement client receives the lost reply.
            await postcommitHeartbeatStarted.reached;
            await postcommitHeartbeat;
          }
          return new Response(null, { status: 503 });
        }
      }
      return response;
    });
    const heartbeat = queue.heartbeat;
    vi.spyOn(queue, "heartbeat").mockImplementation((...args) => {
      const reply = heartbeat(...args);
      if (committed) {
        postcommitHeartbeat = reply;
        postcommitHeartbeatStarted.release();
      }
      return reply;
    });

    const reviewStarted = barrier();
    const reviewReply = barrier();
    const dispatches: ChapterTurnUsage["stage"][] = [];
    const storyModel = "gpt-5-mini";
    const moderationModel = "omni-moderation-latest";
    const directorTransport = vi.fn<typeof fetch>(async (_input, _init) => {
      dispatches.push("story");
      return Response.json({
        status: "completed",
        output: [
          { type: "reasoning", summary: [] },
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  ...candidateStory,
                  safetyDisposition: scenario === "disposition replaced" ? "replaced" : "allowed",
                }),
              },
            ],
          },
        ],
      });
    });
    const moderationTransport = vi.fn<typeof fetch>(async (_input, init) => {
      const input: unknown = JSON.parse(String(init?.body)).input;
      const isTranscript = input === transcript;
      dispatches.push(isTranscript ? "transcript_safety" : "story_safety");
      if (!isTranscript) {
        reviewStarted.release();
        await reviewReply.reached;
      }
      // Only the summary can trigger this category. If the worker drops it, the reply is clean.
      const flagged =
        scenario === "summary blocked" &&
        typeof input === "string" &&
        input.split("\n").includes(candidateStory.continuitySummary);
      return Response.json({
        model: moderationModel,
        results: [{ flagged, categories: { violence: false, [summaryCategory]: flagged } }],
      });
    });
    const director = new OpenAiStructuredStoryProvider(serviceKey, storyModel, directorTransport);
    const safety = new OpenAiSafetyProvider(serviceKey, moderationModel, moderationTransport);
    const providers = {
      async transcribe({ durationMs }) {
        dispatches.push("stt");
        return {
          text: transcript,
          durationMs,
          language: "english",
          provider: "fixture",
          model: models.stt,
        };
      },
      moderate: safety.moderate.bind(safety),
      generateCandidate: director.generateCandidate.bind(director),
      generateStory: vi.fn(async () => {
        throw new Error("Legacy story adapter must not be used");
      }),
      generateImage: vi.fn(async (_prompt: string, _signal: AbortSignal) => {
        dispatches.push("image");
        return candidateImage;
      }),
      reviewImage: vi.fn(async (_image: typeof candidateImage, _signal: AbortSignal) => {
        dispatches.push("image_safety");
        return { flagged: false, categories: [] };
      }),
    } satisfies ChapterTurnProcessingDependencies["providers"];

    const scratchRoot = await mkdtemp(join(tmpdir(), "storytime-canonical-story-"));
    const lifetime = new AbortController();
    const getSource = vi.fn<ChapterTurnProcessingDependencies["getSource"]>(
      async (_seal, signal) => {
        const source = createSyntheticSubmittedTurnSource({
          track,
          clock: { firstSampleAtMs: 1000, sampleRate: 8000 },
          scratchRoot,
          signal,
        });
        if (!source.append({ startSample: 0, sampleCount: 4000 })) {
          throw new Error("Synthetic frame capture failed");
        }
        return source;
      },
    );
    const run = () =>
      runChapterTurnBatch(
        { queue, workerId, environment: "test", getSource, providers },
        lifetime.signal,
      );
    const batch = run();
    const reviewsStory = blockedStage !== "story";
    try {
      if (reviewsStory) {
        const waiting = await Promise.race([
          reviewStarted.reached.then(() => true),
          batch.then(() => false),
        ]);
        expect(waiting).toBe(true);
        expect(periodicHeartbeat.armed).toBe(true);
        expect(dispatches).toEqual(["stt", "transcript_safety", "story", "story_safety"]);
        expect(providers.generateImage).not.toHaveBeenCalled();
        expect(fixture.tables.chapterTurnScenes).toBeUndefined();
        if (scenario === "consent withdrawn") {
          await fixture.runMutation(() => fixture.db.patch(GRANT_ID, { status: "withdrawn" }));
        }
        reviewReply.release();
      }
      await batch;

      expect(periodicDelay).toHaveBeenCalledTimes(1);
      expect(providers.generateStory).not.toHaveBeenCalled();
      expect(getSource).toHaveBeenCalledTimes(1);
      expect(directorTransport).toHaveBeenCalledTimes(1);
      const [[directorUrl, directorRequest]] = directorTransport.mock.calls;
      expect(directorUrl).toBe("https://api.openai.com/v1/responses");
      expect(JSON.parse(String(directorRequest?.body))).toMatchObject({
        model: storyModel,
        store: false,
        input: `STORY CONTEXT:\n${JSON.stringify({ ageBand: "6-8", seed })}\n\nNEW TURN:\n${transcript}`,
      });
      expect(
        moderationTransport.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))]),
      ).toEqual(
        (reviewsStory ? [transcript, reviewedText] : [transcript]).map((input) => [
          "https://api.openai.com/v1/moderations",
          { model: moderationModel, input },
        ]),
      );

      if (settlement === "finish") {
        expect(providers.generateImage.mock.calls).toEqual([
          [candidateStory.imagePrompt, expect.any(AbortSignal)],
        ]);
        expect(providers.reviewImage.mock.calls).toEqual([
          [candidateImage, expect.any(AbortSignal)],
        ]);
      } else {
        expect(providers.generateImage).not.toHaveBeenCalled();
        expect(providers.reviewImage).not.toHaveBeenCalled();
      }

      const {
        chapterTurnJobs,
        chapterTurnScenes,
        chapterTurns,
        chapterBatons,
        chapterSetupEvents,
      } = fixture.tables;
      const privateValues = [
        transcript,
        candidateStory.storyBeat,
        candidateStory.nextTurnPrompt,
        candidateStory.imagePrompt,
        candidateStory.continuitySummary,
        summaryCategory,
        '"safetyDisposition"',
      ];
      if (settlement !== "finish") privateValues.push(candidateStory.childSafeCaption);
      for (const value of privateValues) expect(fixture.storedJson()).not.toContain(value);
      if (!settlement) {
        expect(receipts).toEqual([]);
        expect(chapterTurnJobs).toEqual([
          expect.objectContaining({ _id: pendingJob._id, status: "cancelled", attempt: 1 }),
        ]);
        expect(chapterTurnJobs[0].settlements).toBeUndefined();
        expect(chapterTurnScenes).toBeUndefined();
        expect(chapterSetupEvents.slice(existingEvents).map(({ kind }) => kind)).not.toContain(
          "baton_passed",
        );
        return;
      }

      const stages: ChapterTurnUsage["stage"][] = ["stt", "transcript_safety", "story"];
      if (reviewsStory) stages.push("story_safety");
      if (settlement === "finish") stages.push("image", "image_safety");
      expect(dispatches).toEqual(stages);
      const usage: ChapterTurnUsage[] = stages.map((stage) => ({
        stage,
        status: stage === blockedStage ? "blocked" : "succeeded",
        provider: "fixture",
        model: models[stage],
        unit: stage === "stt" ? "audio_ms" : "request",
        units: stage === "stt" ? durationMs : 1,
        costMicros: 0,
      }));
      expect(heartbeatArmedBeforeSettlement).toBe(true);
      expect(receipts).toHaveLength(2);
      expect(postcommitHeartbeat).toBeUndefined();
      const [first, retry] = receipts;
      expect(first).toMatchObject({ operation: settlement, status: 200, accepted: true });
      expect(retry).toEqual(first);
      const fence =
        settlement === "finish"
          ? chapterTurnProcessingRequests.finish.parse(first.body)
          : chapterTurnProcessingRequests.fail.parse(first.body);
      expect(fence).toMatchObject({ jobId: pendingJob._id, workerId });
      if ("output" in fence) {
        expect(fence.output).toEqual({
          kind: "approved",
          storyBeat: candidateStory.storyBeat,
          caption: candidateStory.childSafeCaption,
          nextTurnPrompt: candidateStory.nextTurnPrompt,
          image: candidateImage,
          usage,
        });
      } else {
        expect(fence).toMatchObject({ code: "blocked", usage });
      }
      expect(fixture.storedJson()).not.toContain(fence.leaseToken);
      expect(committed).toBeDefined();
      expect(fixture.snapshot()).toEqual(committed);

      const scene =
        settlement === "finish"
          ? { ...candidateImage, caption: candidateStory.childSafeCaption, fallback: false }
          : reviewedFallback;
      const receipt = {
        attempt: 1,
        workerId,
        leaseDigest: createHash("sha256").update(fence.leaseToken).digest("hex"),
        outcome: settlement === "finish" ? "finished" : "blocked",
        usage,
        ...(settlement === "finish" && {
          sceneDigest: createHash("sha256")
            .update(JSON.stringify([scene.art, scene.caption, scene.fallback]))
            .digest("hex"),
        }),
      };
      expect(chapterTurnJobs).toEqual([
        expect.objectContaining({
          _id: pendingJob._id,
          status: "published",
          attempt: 1,
          terminalAt: submittedAt,
          settlements: [receipt],
        }),
      ]);
      expect(chapterTurnJobs[0].leaseUntil).toBeUndefined();
      expect(chapterTurnJobs[0].leaseToken).toBeUndefined();
      expect(chapterTurnScenes).toEqual([
        expect.objectContaining({
          ...scene,
          chapterId: pendingJob.chapterId,
          turnId: submittedTurn._id,
          source: "reviewed_sample",
          sampleVersion: 1,
          publishedAt: submittedAt,
          version: 1,
        }),
      ]);
      const [{ _id: sceneId }] = chapterTurnScenes;
      expect(chapterTurns).toEqual([
        expect.objectContaining({
          _id: submittedTurn._id,
          sequence: 1,
          state: expect.objectContaining({
            kind: "published",
            sceneId,
            interval: expect.objectContaining({ startOffsetMs: 1000, endOffsetMs: 1500 }),
          }),
        }),
        expect.objectContaining({ role: "child", sequence: 2, state: { kind: "open" } }),
      ]);
      expect(chapterBatons).toEqual([
        expect.objectContaining({
          status: "OPEN",
          holderRole: "child",
          holderParticipantId: "confirmed-child",
          currentTurnId: chapterTurns[1]._id,
          sceneId,
          version: 4,
        }),
      ]);
      expect(chapterSetupEvents.slice(existingEvents)).toEqual([
        expect.objectContaining({
          kind: scene.fallback ? "scene_fallback" : "scene_published",
          turnId: submittedTurn._id,
          sceneVersion: 1,
          batonVersion: 4,
        }),
        expect.objectContaining({
          kind: "baton_passed",
          turnId: submittedTurn._id,
          batonVersion: 4,
        }),
        expect.objectContaining({
          kind: "baton_open",
          turnId: chapterTurns[1]._id,
          role: "child",
          batonVersion: 4,
        }),
      ]);

      const routeCount = routes.length;
      vi.setSystemTime(Number(chapterTurnJobs[0].fallbackAt) + 1);
      await run();
      expect(routes.slice(routeCount)).toEqual(["list-ready"]);
      expect(dispatches).toEqual(stages);
      expect(fixture.snapshot()).toEqual(committed);
    } finally {
      reviewReply.release();
      lifetime.abort();
      await batch.catch(() => undefined);
      await rmdir(scratchRoot);
    }
  },
);
