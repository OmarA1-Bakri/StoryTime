import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  chapterTurnProcessingRequests,
  chapterTurnProcessingResponses,
  chapterTurnStages,
} from "../../../packages/validators/src/chapterTurnProcessing";
import {
  runChapterTurnBatch,
  type ChapterTurnProcessingDependencies,
} from "../../worker/src/jobs/chapterTurnProcessing";
import {
  createChapterTurnClient,
  type ChapterTurnSeal,
} from "../../worker/src/providers/chapterTurnClient";
import {
  chapterIllustrationKey,
  chapterIllustrationRequests,
} from "../../../packages/validators/src/chapterIllustration";
import { FalImageProvider } from "../../worker/src/providers/image/ImageProvider";
import { PrivateIllustrationStore } from "../../worker/src/providers/storage/PrivateIllustrationStore";
import { LocalPrivateReplayStorage } from "../../worker/src/providers/storage/PrivateReplayStorage";
import { OpenAiSafetyProvider } from "../../worker/src/providers/safety/SafetyProvider";
import { OpenAiStructuredStoryProvider } from "../../worker/src/providers/story/StructuredStoryProvider";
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
const serviceKey = "chapter-illustration-worker-fixture-key";
const workerId = "chapter-illustration-worker";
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
const network = vi.fn(() => {
  throw new Error("Unexpected network request in chapter illustration worker test");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("CHAPTER_TURN_WORKER_SECRET", serviceKey);
  vi.stubEnv("STORYTIME_SYNTHETIC_PROCESSOR_RETENTION", undefined);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("FAL_PRIVATE_OUTPUT_VERIFIED", "true");
  vi.stubEnv("FAL_MEDIA_RETENTION_VERIFIED", "true");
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
  // The in-memory query fixture treats indexed fields as flat property names.
  const [job] = fixture.tables.chapterTurnJobs;
  Object.defineProperty(job, "illustration.key", {
    get: () => (job.illustration as { key?: string } | undefined)?.key,
  });
  return { fixture, track, invoke };
}

const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA", "base64");
const imageUrl = `data:image/webp;base64,${webp.toString("base64")}`;
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const reviewedText = [
  candidateStory.storyBeat,
  candidateStory.childSafeCaption,
  candidateStory.nextTurnPrompt,
  candidateStory.imagePrompt,
  candidateStory.continuitySummary,
].join("\n");
const workspacePrefix = "storytime-illustration-worker-";

it.each([
  { scenario: "approved with a lost finish reply", withdraw: false },
  { scenario: "consent withdrawn before finish", withdraw: true },
])(
  "runs the submitted worker through private illustration when $scenario",
  async ({ withdraw }) => {
    const { fixture, track, invoke } = await submitTurn();
    const { tables } = fixture;
    const [job] = tables.chapterTurnJobs;
    const [turn] = tables.chapterTurns;
    const processingBaton = fixture.snapshot().chapterBatons;
    const initialEventCount = tables.chapterSetupEvents.length;
    const root = await mkdtemp(join(tmpdir(), workspacePrefix));
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith(workspacePrefix)
    ) {
      throw new Error("Unexpected synthetic storage directory");
    }
    const lifetime = new AbortController();

    try {
      const storage = new LocalPrivateReplayStorage({ rootDirectory: root });
      const write = vi.spyOn(storage, "createImmutable");
      const storyTransport = vi.fn<typeof fetch>(async () =>
        Response.json({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: JSON.stringify(candidateStory) }],
            },
          ],
        }),
      );
      const allow = () =>
        Response.json({ results: [{ flagged: false, categories: { violence: false } }] });
      const textReview = vi.fn<typeof fetch>(async () => allow());
      const imageReview = vi.fn<typeof fetch>(async () => allow());
      const imageGeneration = vi.fn<typeof fetch>(async () =>
        Response.json({
          images: [{ url: imageUrl, content_type: "image/webp" }],
          has_nsfw_concepts: [false],
        }),
      );
      const unexpectedCatalogue = vi.fn(async () => {
        throw new Error("Unexpected catalogue or legacy provider call");
      });
      const director = new OpenAiStructuredStoryProvider(serviceKey, "gpt-5-mini", storyTransport);
      const safety = new OpenAiSafetyProvider(serviceKey, undefined, textReview, {
        zdrApproved: true,
        imageReviewApproved: true,
        transport: imageReview,
      });
      const getSource = vi.fn<ChapterTurnProcessingDependencies["getSource"]>(
        async (_seal, signal) => {
          const source = createSyntheticSubmittedTurnSource({
            track,
            clock: { firstSampleAtMs: 1000, sampleRate: 8000 },
            scratchRoot: root,
            signal,
          });
          if (!source.append({ startSample: 0, sampleCount: 4000 })) {
            throw new Error("Synthetic frame capture failed");
          }
          return source;
        },
      );

      const operations: string[] = [];
      const finishes: Array<{ request: string; status: number; result: unknown }> = [];
      const storageReplies: Array<{ operation: string; status: number; result: unknown }> = [];
      let beforeFinish: ReturnType<typeof fixture.snapshot> | undefined;
      let committed: ReturnType<typeof fixture.snapshot> | undefined;
      let reservationAtConfirm: unknown;
      const queueTransport: typeof fetch = async (input, init): Promise<Response> => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const match = http.lookup(url.pathname, "POST");
        if (url.origin !== queueOrigin || !url.pathname.startsWith(routePrefix) || !match) {
          throw new Error("Unexpected synthetic Convex route");
        }
        const operation = url.pathname.slice(routePrefix.length);
        operations.push(operation);
        if (operation === "confirm-illustration") {
          reservationAtConfirm = job.illustration;
        }
        if (operation === "finish" && !beforeFinish) {
          if (withdraw) {
            await fixture.runMutation(() =>
              fixture.db.patch(GRANT_ID, { status: "REVOKED", withdrawnAt: Date.now() }),
            );
          }
          beforeFinish = fixture.snapshot();
        }

        const handler = match[0] as unknown as HttpAction;
        const finishRequest = operation === "finish" ? await request.clone().text() : undefined;
        const response = await handler._handler({ runQuery: invoke, runMutation: invoke }, request);
        if (operation === "reserve-illustration" || operation === "confirm-illustration") {
          storageReplies.push({
            operation,
            status: response.status,
            result: await response.clone().json(),
          });
        }
        if (finishRequest !== undefined) {
          const result: unknown = await response.clone().json();
          finishes.push({ request: finishRequest, status: response.status, result });
          if (
            !withdraw &&
            !committed &&
            response.ok &&
            chapterTurnProcessingResponses.finish.parse(result).accepted
          ) {
            // Capture what was committed before the worker observes the failed delivery.
            committed = fixture.snapshot();
            await response.body?.cancel();
            return new Response(null, { status: 503 });
          }
        }
        return response;
      };

      const queue = createChapterTurnClient(queueOrigin, serviceKey, queueTransport);
      const run = () =>
        runChapterTurnBatch(
          {
            queue,
            workerId,
            environment: "test",
            getSource,
            providers: {
              async transcribe({ durationMs }) {
                return {
                  text: transcript,
                  durationMs,
                  language: "english",
                  provider: "fixture",
                  model: "submitted-wav-v1",
                };
              },
              moderate: safety.moderate.bind(safety),
              generateCandidate: director.generateCandidate.bind(director),
              generateStory: unexpectedCatalogue,
              generateImage: unexpectedCatalogue,
              reviewImage: unexpectedCatalogue,
            },
            privateIllustration: {
              siteUrl: queueOrigin,
              secret: serviceKey,
              fetchRequest: queueTransport,
              image: new FalImageProvider(
                serviceKey,
                "https://fal.run/synthetic/image",
                imageGeneration,
              ),
              safety,
              storage: new PrivateIllustrationStore(storage, storage),
            },
          },
          lifetime.signal,
        );
      await run();

      expect(getSource).toHaveBeenCalledTimes(1);
      expect(storyTransport).toHaveBeenCalledTimes(1);
      expect(textReview.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input)).toEqual(
        [transcript, reviewedText],
      );
      expect(imageGeneration).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(imageGeneration.mock.calls[0][1]?.body)).prompt).toContain(
        candidateStory.imagePrompt,
      );
      expect(imageReview).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(imageReview.mock.calls[0][1]?.body)).input).toEqual([
        { type: "image_url", image_url: { url: imageUrl } },
      ]);
      expect(unexpectedCatalogue).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledTimes(1);
      expect(operations.filter((operation) => operation !== "heartbeat")).toEqual([
        "list-ready",
        "claim",
        "reserve-illustration",
        "confirm-illustration",
        "finish",
        ...(!withdraw ? ["finish"] : []),
      ]);
      expect(storageReplies).toEqual([
        { operation: "reserve-illustration", status: 200, result: { accepted: true } },
        { operation: "confirm-illustration", status: 200, result: { accepted: true } },
      ]);

      expect(beforeFinish?.chapterTurnScenes).toBeUndefined();
      expect(beforeFinish?.chapterBatons).toEqual(processingBaton);
      expect(beforeFinish?.chapterTurnJobs[0].settlements).toBeUndefined();
      const image = chapterIllustrationRequests.confirm.shape.image.parse(
        beforeFinish?.chapterTurnJobs[0].illustration,
      );
      const scopeHash = sha256(JSON.stringify(["test", job.chapterId, turn._id]));
      expect(image).toEqual({
        key: chapterIllustrationKey(scopeHash),
        version: expect.any(String),
        sha256: sha256(webp),
        byteLength: webp.length,
        width: 16,
        height: 12,
        contentType: "image/webp",
      });
      expect(reservationAtConfirm).toEqual({ ...image, version: null });
      expect(job.illustration).toEqual(image);
      expect(await buffer(await storage.readPinned(image))).toEqual(webp);
      const [first] = finishes;
      const { output, leaseToken } = chapterTurnProcessingRequests.finish.parse(
        JSON.parse(first.request),
      );
      expect(output).toMatchObject({
        kind: "approved",
        storyBeat: candidateStory.storyBeat,
        caption: candidateStory.childSafeCaption,
        nextTurnPrompt: candidateStory.nextTurnPrompt,
        image: { art: "stars", illustration: { sha256: image.sha256, version: image.version } },
        usage: chapterTurnStages.map((stage, index) => ({
          stage,
          status: "succeeded",
          provider: "fixture",
          unit: index === 0 ? "audio_ms" : "request",
          units: index === 0 ? durationMs : 1,
          costMicros: 0,
        })),
      });

      if (withdraw) {
        expect(finishes).toEqual([
          { request: first.request, status: 200, result: { accepted: false } },
        ]);
        expect(committed).toBeUndefined();
        expect(tables.chapterTurnScenes).toBeUndefined();
        expect(tables.chapterTurnJobs).toEqual([
          expect.objectContaining({ _id: job._id, status: "cancelled", terminalAt: submittedAt }),
        ]);
        expect(job.settlements).toBeUndefined();
        expect(job.leaseToken).toBeUndefined();
        expect(tables.chapterTurns).toEqual([
          expect.objectContaining({
            _id: turn._id,
            state: { kind: "cancelled", cancelledAt: submittedAt },
          }),
        ]);
        expect(tables.chapterBatons).toEqual([
          expect.objectContaining({
            status: "LOCKED",
            holderRole: "remote",
            currentTurnId: turn._id,
            version: 4,
          }),
        ]);
        expect(tables.chapterSetupEvents.slice(initialEventCount)).toEqual([
          expect.objectContaining({ kind: "baton_locked", turnId: turn._id }),
        ]);
        return;
      }

      expect(finishes).toEqual([
        { request: first.request, status: 200, result: { accepted: true } },
        { request: first.request, status: 200, result: { accepted: true } },
      ]);
      expect(fixture.snapshot()).toEqual(committed);
      expect(tables.chapterTurnJobs).toEqual([
        expect.objectContaining({
          _id: job._id,
          status: "published",
          attempt: 1,
          settlements: [
            {
              attempt: 1,
              workerId,
              leaseDigest: sha256(leaseToken),
              outcome: "finished",
              usage: output.usage,
              sceneDigest: sha256(
                JSON.stringify([
                  "stars",
                  candidateStory.childSafeCaption,
                  false,
                  [image.sha256, image.version],
                ]),
              ),
            },
          ],
        }),
      ]);
      expect(tables.chapterTurnScenes).toEqual([
        expect.objectContaining({
          chapterId: job.chapterId,
          turnId: turn._id,
          art: "stars",
          caption: candidateStory.childSafeCaption,
          fallback: false,
          illustrationJobId: job._id,
          version: 1,
        }),
      ]);
      const [{ _id: sceneId }] = tables.chapterTurnScenes;
      expect(tables.chapterTurns).toEqual([
        expect.objectContaining({
          _id: turn._id,
          state: expect.objectContaining({
            kind: "published",
            sceneId,
            interval: expect.objectContaining({ startOffsetMs: 1000, endOffsetMs: 1500 }),
          }),
        }),
        expect.objectContaining({ role: "child", sequence: 2, state: { kind: "open" } }),
      ]);
      expect(tables.chapterBatons).toEqual([
        expect.objectContaining({
          status: "OPEN",
          holderRole: "child",
          currentTurnId: tables.chapterTurns[1]._id,
          sceneId,
          version: 4,
        }),
      ]);
      expect(tables.chapterSetupEvents.slice(initialEventCount).map(({ kind }) => kind)).toEqual([
        "scene_published",
        "baton_passed",
        "baton_open",
      ]);
      const operationCount = operations.length;
      vi.setSystemTime(Number(job.fallbackAt) + 1);
      await run();
      expect(operations.slice(operationCount)).toEqual(["list-ready"]);
      expect(fixture.snapshot()).toEqual(committed);
    } finally {
      lifetime.abort();
      await rm(root, { recursive: true, force: true });
    }
  },
);
