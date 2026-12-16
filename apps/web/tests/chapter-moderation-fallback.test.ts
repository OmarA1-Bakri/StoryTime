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
  type ChapterTurnSeal,
} from "../../worker/src/providers/chapterTurnClient";
import { createSyntheticSubmittedTurnSource } from "../../worker/src/providers/storage/SubmittedTurnSource";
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
const serviceKey = "chapter-moderation-fallback-fixture-key";
const workerId = "chapter-moderation-fallback-worker";
const durationMs = 500;
const submittedAt = ISSUED_AT + durationMs;
const transcript = "A paper crane circles the clock tower.";
const candidateStory = {
  storyBeat: "The crane finds a striped envelope.",
  caption: "The stars are gone, but one little sparkle is waiting by the path.",
  nextTurnPrompt: "Where should the crane take the envelope?",
  imagePrompt: "Illustrate a paper crane holding a striped envelope.",
};
const candidateImage = { art: "ocean" };
const contradiction = { flagged: false, categories: ["fixture-hit"] };
const clean = { flagged: false, categories: [] };
const reviewedFallback = {
  art: "stars",
  caption: "A soft light glows while the story takes a breath.",
  fallback: true,
};
const network = vi.fn(() => {
  throw new Error("Unexpected network request in chapter moderation fallback test");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(ISSUED_AT);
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

it.each([
  { rejected: "transcript_safety", stages: ["stt", "transcript_safety"] },
  { rejected: "story_safety", stages: ["stt", "transcript_safety", "story", "story_safety"] },
  {
    rejected: "image_safety",
    stages: ["stt", "transcript_safety", "story", "story_safety", "image", "image_safety"],
  },
] as const)(
  "saves exactly one reviewed fallback after inconsistent $rejected and a lost fail reply",
  async ({ rejected, stages }) => {
    const { fixture, track, invoke } = await submitTurn();
    const [pendingJob] = fixture.tables.chapterTurnJobs;
    const [submittedTurn] = fixture.tables.chapterTurns;
    expect(pendingJob).toMatchObject({ status: "pending", attempt: 0, turnId: submittedTurn._id });
    expect(submittedTurn.state).toMatchObject({ kind: "submitted" });
    expect(fixture.tables.chapterBatons).toEqual([
      expect.objectContaining({
        status: "PROCESSING",
        holderRole: "remote",
        currentTurnId: submittedTurn._id,
        version: 3,
      }),
    ]);
    expect(fixture.tables.chapterTurnScenes).toBeUndefined();
    const existingEvents = fixture.tables.chapterSetupEvents.length;

    const routes: string[] = [];
    const failures: Array<{ body: unknown; status: number; accepted: boolean }> = [];
    let committed: ReturnType<typeof fixture.snapshot> | undefined;
    const queue = createChapterTurnClient(queueOrigin, serviceKey, async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const match = http.lookup(url.pathname, "POST");
      if (url.origin !== queueOrigin || !url.pathname.startsWith(routePrefix) || !match) {
        throw new Error("Unexpected synthetic Convex route");
      }
      const operation = url.pathname.slice(routePrefix.length);
      routes.push(operation);
      const body: unknown = operation === "fail" ? await request.clone().json() : null;
      const handler = match[0] as unknown as HttpAction;
      const response = await handler._handler({ runQuery: invoke, runMutation: invoke }, request);
      if (operation === "fail") {
        const { accepted } = chapterTurnProcessingResponses.fail.parse(
          await response.clone().json(),
        );
        failures.push({ body, status: response.status, accepted });
        if (response.ok && accepted && !committed) {
          // Lose the response only after the registered mutation has committed.
          committed = fixture.snapshot();
          return new Response(null, { status: 503 });
        }
      }
      return response;
    });

    const dispatched: ChapterTurnUsage["stage"][] = [];
    const providers = {
      async transcribe({ durationMs }) {
        dispatched.push("stt");
        return {
          text: transcript,
          durationMs,
          language: "english",
          provider: "fixture",
          model: models.stt,
        };
      },
      async moderate(text) {
        const stage = text === transcript ? "transcript_safety" : "story_safety";
        if (stage === "story_safety") {
          expect(text).toBe(Object.values(candidateStory).join("\n"));
        }
        dispatched.push(stage);
        return stage === rejected ? contradiction : clean;
      },
      async generateStory({ transcript: input }) {
        expect(input).toBe(transcript);
        dispatched.push("story");
        return candidateStory;
      },
      async generateImage(prompt) {
        expect(prompt).toBe(candidateStory.imagePrompt);
        dispatched.push("image");
        return candidateImage;
      },
      async reviewImage(image) {
        expect(image).toEqual(candidateImage);
        dispatched.push("image_safety");
        return rejected === "image_safety" ? contradiction : clean;
      },
    } satisfies ChapterTurnProcessingDependencies["providers"];

    const scratchRoot = await mkdtemp(join(tmpdir(), "storytime-moderation-fallback-"));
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
    try {
      await run();
      expect(routes).not.toContain("finish");
      expect(dispatched).toEqual(stages);
      expect(getSource).toHaveBeenCalledTimes(1);

      const usage: ChapterTurnUsage[] = stages.map((stage) => ({
        stage,
        status: stage === rejected ? "failed" : "succeeded",
        provider: "fixture",
        model: models[stage],
        unit: stage === "stt" ? "audio_ms" : "request",
        units: stage === "stt" ? durationMs : 1,
        costMicros: 0,
      }));
      expect(failures).toHaveLength(2);
      const [first, retry] = failures;
      expect(first).toMatchObject({ status: 200, accepted: true });
      expect(retry).toEqual(first);
      const receipt = chapterTurnProcessingRequests.fail.parse(first.body);
      expect(receipt).toMatchObject({
        jobId: pendingJob._id,
        workerId,
        code: "invalid_output",
        usage,
      });
      expect(committed).toBeDefined();
      expect(fixture.snapshot()).toEqual(committed);

      const {
        chapterTurnJobs,
        chapterTurnScenes,
        chapterTurns,
        chapterBatons,
        chapterSetupEvents,
      } = fixture.tables;
      expect(chapterTurnJobs).toEqual([
        expect.objectContaining({
          _id: pendingJob._id,
          status: "published",
          attempt: 1,
          terminalAt: submittedAt,
          settlements: [
            {
              attempt: 1,
              workerId,
              leaseDigest: createHash("sha256").update(receipt.leaseToken).digest("hex"),
              outcome: "invalid_output",
              usage,
            },
          ],
        }),
      ]);
      const [job] = chapterTurnJobs;
      expect(job.dueAt).toBeUndefined();
      expect(job.leaseUntil).toBeUndefined();
      expect(job.leaseToken).toBeUndefined();

      expect(chapterTurnScenes).toEqual([
        expect.objectContaining({
          ...reviewedFallback,
          chapterId: job.chapterId,
          turnId: job.turnId,
          source: "reviewed_sample",
          sampleVersion: 1,
          publishedAt: submittedAt,
          version: 1,
        }),
      ]);
      const [{ _id: sceneId }] = chapterTurnScenes;
      expect(chapterTurns).toEqual([
        expect.objectContaining({
          _id: job.turnId,
          sequence: 1,
          state: expect.objectContaining({
            kind: "published",
            sceneId,
            publishedAt: submittedAt,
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
          kind: "scene_fallback",
          turnId: job.turnId,
          sceneVersion: 1,
          batonVersion: 4,
        }),
        expect.objectContaining({
          kind: "baton_passed",
          turnId: job.turnId,
          batonVersion: 4,
        }),
        expect.objectContaining({
          kind: "baton_open",
          turnId: chapterTurns[1]._id,
          role: "child",
          batonVersion: 4,
        }),
      ]);
      const saved = fixture.storedJson();
      for (const rejectedValue of [
        transcript,
        ...Object.values(candidateStory),
        `"art":"${candidateImage.art}"`,
        ...contradiction.categories,
        receipt.leaseToken,
      ]) {
        expect(saved).not.toContain(rejectedValue);
      }

      const routeCount = routes.length;
      vi.setSystemTime(Number(job.fallbackAt) + 1);
      await run();
      expect(routes.slice(routeCount)).toEqual(["list-ready"]);
      expect(dispatched).toEqual(stages);
      expect(getSource).toHaveBeenCalledTimes(1);
      expect(fixture.snapshot()).toEqual(committed);
    } finally {
      lifetime.abort();
      await rmdir(scratchRoot);
    }
  },
);
