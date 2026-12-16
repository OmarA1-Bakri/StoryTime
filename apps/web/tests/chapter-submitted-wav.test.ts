import { createHash } from "node:crypto";
import { mkdtemp, readdir, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  chapterTurnProcessingRequests,
  chapterTurnProcessingResponses,
  type ChapterTurnUsage,
} from "../../../packages/validators/src/chapterTurnProcessing";
import type { ChapterTurnClipResult } from "../../worker/src/jobs/chapterTurnClip";
import {
  createSyntheticChapterTurnProviders,
  runChapterTurnBatch,
} from "../../worker/src/jobs/chapterTurnProcessing";
import {
  createChapterTurnClient,
  type ChapterTurnSeal,
} from "../../worker/src/providers/chapterTurnClient";
import { createSyntheticSubmittedTurnSource } from "../../worker/src/providers/storage/SubmittedTurnSource";
import { SubmittedWavProvider } from "../../worker/src/providers/text/SubmittedWavProvider";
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
const serviceKey = "submitted-wav-synthetic-worker-fixture";
const providerKey = "submitted-wav-fixture-only";
const transcript = "A violet paper star spins above the tiny bridge.";
const approvedCaption = "The stars are gone, but one little sparkle is waiting by the path.";
const fallbackCaption = "A soft light glows while the story takes a breath.";
const submittedAt = ISSUED_AT + 500;
const sampleRate = 8_000;
const network = vi.fn(() => {
  throw new Error("Unexpected network request in submitted WAV test");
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
  const command = (kind: string, requestId: string) =>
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
  const withdraw = () =>
    fixture.runMutation(() => fixture.db.patch(GRANT_ID, { status: "withdrawn" }));
  return { fixture, track, invoke, withdraw };
}

type Settlement = { operation: string; body: unknown; accepted: boolean };
type Upload = {
  url: string;
  method: string;
  redirect: string;
  authorization: string | null;
  contentType: string | null;
  fields: string[];
  options: (FormDataEntryValue | null)[];
  file: { name: string; type: string; bytes: Buffer };
};

async function createHarness({
  respond = () => Response.json({ text: transcript, language: "english", duration: 0.5 }),
  afterClip,
  dropReply,
  timeoutMs,
  reuseVerifiedClip = false,
}: {
  respond?: (signal: AbortSignal) => Response | Promise<Response>;
  afterClip?: () => Promise<void>;
  dropReply?: "finish" | "fail";
  timeoutMs?: number;
  reuseVerifiedClip?: boolean;
} = {}) {
  const { fixture, track, invoke, withdraw } = await submitTurn();
  const settlements: Settlement[] = [];
  const uploads: Upload[] = [];
  const seals: ChapterTurnSeal[] = [];
  const queue = createChapterTurnClient(queueOrigin, serviceKey, async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const match = http.lookup(url.pathname, "POST");
    if (
      url.origin !== queueOrigin ||
      !url.pathname.startsWith("/internal/chapter-turn/") ||
      !match
    ) {
      throw new Error("Unexpected synthetic Convex route");
    }
    const operation = url.pathname.split("/").at(-1);
    const body: unknown =
      operation === "finish" || operation === "fail" ? await request.clone().json() : null;
    const handler = match[0] as unknown as HttpAction;
    const response = await handler._handler({ runQuery: invoke, runMutation: invoke }, request);
    if ((operation === "finish" || operation === "fail") && response.ok) {
      const { accepted } = chapterTurnProcessingResponses[operation].parse(
        await response.clone().json(),
      );
      settlements.push({ operation, body, accepted });
      if (operation === dropReply) {
        dropReply = undefined;
        return new Response(null, { status: 503 });
      }
    }
    return response;
  });
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    const form = await request.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") throw new Error("Missing submitted WAV file");
    uploads.push({
      url: request.url,
      method: request.method,
      redirect: request.redirect,
      authorization: request.headers.get("authorization"),
      contentType: request.headers.get("content-type"),
      fields: Array.from(form.keys()),
      options: ["model", "response_format", "temperature"].map((key) => form.get(key)),
      file: { name: file.name, type: file.type, bytes: Buffer.from(await file.arrayBuffer()) },
    });
    return respond(request.signal);
  });
  const provider = new SubmittedWavProvider({
    apiKey: providerKey,
    retentionApproved: true,
    transport,
    timeoutMs,
  });
  const synthetic = createSyntheticChapterTurnProviders();
  const generateStory = vi.fn(synthetic.generateStory);
  const moderate = vi.fn(synthetic.moderate);
  let verifiedClip:
    | { seal: ChapterTurnSeal; clip: Extract<ChapterTurnClipResult, { status: "ready" }> }
    | undefined;

  async function run() {
    const scratchRoot = await mkdtemp(join(tmpdir(), "storytime-submitted-wav-"));
    const lifetime = new AbortController();
    try {
      await runChapterTurnBatch(
        {
          queue,
          workerId: "submitted-wav-worker",
          environment: "test",
          async getSource(seal) {
            seals.push(seal);
            const cached = verifiedClip;
            if (cached && isDeepStrictEqual(seal, cached.seal)) {
              // The retry fixture uses the same sealed audio. Check fresh authority and
              // give each lease its own disposable copy of the verified bytes.
              const wav = Buffer.from(cached.clip.wav);
              const dispose = () => {
                wav.fill(0);
              };
              return {
                async read(input) {
                  const current = await input.authorize(input.signal);
                  if (input.signal.aborted || !isDeepStrictEqual(current, cached.seal)) {
                    return { status: "failed", code: "authority_denied" };
                  }
                  return { ...cached.clip, wav, dispose };
                },
                dispose,
              };
            }
            const source = createSyntheticSubmittedTurnSource({
              track,
              clock: { firstSampleAtMs: 900, sampleRate },
              scratchRoot,
              signal: lifetime.signal,
            });
            // The track contains 100 ms of PCM on both sides of the submitted 500 ms.
            if (!source.append({ startSample: 0, sampleCount: 5600 })) {
              throw new Error("Synthetic frame capture failed");
            }
            return {
              async read(input) {
                const result = await source.read(input);
                if (result.status !== "ready") return result;
                await afterClip?.();
                if (!reuseVerifiedClip) return result;
                const { dispose, ...clip } = result;
                verifiedClip = { seal, clip: { ...clip, wav: Buffer.from(clip.wav) } };
                return { ...clip, dispose };
              },
              dispose: source.dispose,
            };
          },
          providers: { ...synthetic, transcribe: provider.transcribe, moderate, generateStory },
        },
        lifetime.signal,
      );
    } finally {
      lifetime.abort();
      expect(await readdir(scratchRoot)).toEqual([]);
      await rmdir(scratchRoot);
    }
  }

  return {
    fixture,
    track,
    withdraw,
    queue,
    settlements,
    uploads,
    transport,
    seals,
    moderate,
    generateStory,
    run,
  };
}

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function barrier() {
  const entered = latch();
  const released = latch();
  return {
    async hold() {
      entered.resolve();
      await released.promise;
    },
    async waitUntilHeld(batch: Promise<void>) {
      await Promise.race([
        entered.promise,
        batch.then(() => {
          throw new Error("Batch completed before the barrier");
        }),
      ]);
    },
    release: released.resolve,
  };
}

function expectedWav() {
  // Independent RIFF header for mono PCM16 at 8 kHz with 4,000 samples. The seal is
  // [1000, 1500) relative to recording start, and the track begins at 900 ms.
  const header = Buffer.from(
    "52494646641f000057415645666d74201000000001000100401f0000803e00000200100064617461401f0000",
    "hex",
  );
  const samples = Buffer.alloc(8000);
  for (let sample = 800; sample < 4800; sample++) {
    samples.writeInt16LE((sample % 2048) - 1024, (sample - 800) * 2);
  }
  return Buffer.concat([header, samples]);
}

function expectExactUploads(uploads: Upload[], count: number) {
  expect(uploads).toHaveLength(count);
  const wav = expectedWav();
  for (const upload of uploads) {
    expect(upload).toEqual({
      url: "https://api.groq.com/openai/v1/audio/transcriptions",
      method: "POST",
      redirect: "error",
      authorization: `Bearer ${providerKey}`,
      contentType: expect.stringMatching(/^multipart\/form-data; boundary=/),
      fields: ["file", "model", "response_format", "temperature"],
      options: ["whisper-large-v3-turbo", "verbose_json", "0"],
      file: { name: "turn.wav", type: "audio/wav", bytes: wav },
    });
  }
}

const sttUsage = (status: ChapterTurnUsage["status"]): ChapterTurnUsage => ({
  stage: "stt",
  status,
  provider: "fixture",
  model: "submitted-wav-v1",
  unit: "audio_ms",
  units: 500,
  costMicros: 0,
});
const approvedUsage: ChapterTurnUsage[] = [
  sttUsage("succeeded"),
  ...(
    [
      ["transcript_safety", "synthetic-text-review-v1"],
      ["story", "synthetic-story-v1"],
      ["story_safety", "synthetic-text-review-v1"],
      ["image", "synthetic-art-v1"],
      ["image_safety", "reviewed-art-catalogue-v1"],
    ] as const
  ).map(([stage, model]): ChapterTurnUsage => ({
    stage,
    model,
    status: "succeeded",
    provider: "fixture",
    unit: "request",
    units: 1,
    costMicros: 0,
  })),
];

function expectScene(harness: Awaited<ReturnType<typeof createHarness>>, fallback: boolean) {
  const { fixture } = harness;
  const [job] = fixture.tables.chapterTurnJobs;
  expect(fixture.tables.chapterTurnScenes).toEqual([
    expect.objectContaining({
      turnId: job.turnId,
      chapterId: job.chapterId,
      caption: fallback ? fallbackCaption : approvedCaption,
      fallback,
      art: "stars",
      source: "reviewed_sample",
      version: 1,
    }),
  ]);
  expect(fixture.tables.chapterBatons).toEqual([
    expect.objectContaining({ status: "OPEN", holderRole: "child" }),
  ]);
  expect(fixture.tables.chapterTurns[0].state).toMatchObject({
    kind: "published",
    sceneId: fixture.tables.chapterTurnScenes[0]._id,
    interval: { startOffsetMs: 1000, endOffsetMs: 1500 },
  });
  expect(job).toMatchObject({ status: "published", terminalAt: Date.now() });
  const sceneEvents = fixture.tables.chapterSetupEvents.filter(
    ({ kind }) => kind === "scene_published" || kind === "scene_fallback",
  );
  expect(sceneEvents).toEqual([
    expect.objectContaining({
      kind: fallback ? "scene_fallback" : "scene_published",
      turnId: job.turnId,
      sceneVersion: 1,
    }),
  ]);
  expect(fixture.storedJson()).not.toContain(transcript);
}

function expectCancelled(harness: Awaited<ReturnType<typeof createHarness>>) {
  const { fixture } = harness;
  expect(harness.settlements).toEqual([]);
  expect(harness.moderate).not.toHaveBeenCalled();
  expect(harness.generateStory).not.toHaveBeenCalled();
  expect(fixture.tables.chapterTurnJobs[0]).toMatchObject({ status: "cancelled", attempt: 1 });
  expect(fixture.tables.chapterTurnJobs[0].settlements).toBeUndefined();
  expect(fixture.tables.chapterTurns[0].state).toMatchObject({ kind: "cancelled" });
  expect(fixture.tables.chapterTurnScenes).toBeUndefined();
  expect(fixture.tables.chapterBatons[0]).toMatchObject({ status: "LOCKED" });
  expect(fixture.storedJson()).not.toContain(transcript);
}

it("dispatches only the sealed PCM samples and deduplicates a committed finish with a lost reply", async () => {
  const harness = await createHarness({ dropReply: "finish" });
  await harness.run();
  expectExactUploads(harness.uploads, 1);
  const [job] = harness.fixture.tables.chapterTurnJobs;
  expect(harness.seals).toEqual([
    {
      status: "submitted",
      turnId: job.turnId,
      sealedBatonVersion: 3,
      authorityRevision: 4,
      track: harness.track,
      startMs: 1000,
      endMs: 1500,
    },
  ]);
  expect(harness.moderate.mock.calls[0]?.[0]).toBe(transcript);
  expect(harness.generateStory).toHaveBeenCalledTimes(1);
  expect(harness.generateStory).toHaveBeenCalledWith(
    expect.objectContaining({ transcript }),
    expect.any(AbortSignal),
  );
  const [first, duplicate] = harness.settlements;
  expect(harness.settlements).toHaveLength(2);
  expect(first).toMatchObject({ operation: "finish", accepted: true });
  expect(duplicate).toEqual(first);
  const receipt = chapterTurnProcessingRequests.finish.parse(first.body);
  expect(receipt.output.usage).toEqual(approvedUsage);
  expect(job.settlements).toEqual([
    {
      attempt: 1,
      workerId: receipt.workerId,
      leaseDigest: createHash("sha256").update(receipt.leaseToken).digest("hex"),
      outcome: "finished",
      usage: approvedUsage,
      sceneDigest: createHash("sha256")
        .update(JSON.stringify(["stars", approvedCaption, false]))
        .digest("hex"),
    },
  ]);
  expect(harness.fixture.storedJson()).not.toContain(receipt.leaseToken);
  expectScene(harness, false);
});

it("sends zero multipart requests if processing consent is withdrawn after clip extraction", async () => {
  const gate = barrier();
  const harness = await createHarness({ afterClip: gate.hold });
  const batch = harness.run();
  try {
    await gate.waitUntilHeld(batch);
    expect(harness.transport).not.toHaveBeenCalled();
    await harness.withdraw();
  } finally {
    gate.release();
    await batch;
  }
  expect(harness.transport).not.toHaveBeenCalled();
  expectCancelled(harness);
});

it("discards a response already in flight when processing consent is withdrawn", async () => {
  const gate = barrier();
  const harness = await createHarness({
    respond: async () => {
      await gate.hold();
      return Response.json({ text: transcript, language: "english", confidence: 0.97 });
    },
  });
  const batch = harness.run();
  try {
    await gate.waitUntilHeld(batch);
    expectExactUploads(harness.uploads, 1);
    await harness.withdraw();
  } finally {
    gate.release();
    await batch;
  }
  expectExactUploads(harness.uploads, 1);
  expect(harness.transport).toHaveBeenCalledTimes(1);
  expectCancelled(harness);
});

it("retries malformed supplied confidence and saves each failed STT attempt before publishing a reviewed fallback", async () => {
  const harness = await createHarness({
    respond: () => Response.json({ text: transcript, language: "english", confidence: 1.1 }),
    reuseVerifiedClip: true,
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await harness.run();
    const [job] = harness.fixture.tables.chapterTurnJobs;
    expect(job.attempt).toBe(attempt);
    if (attempt < 3) {
      expect(job).toMatchObject({ status: "pending", dueAt: Date.now() + 750 });
      expect(harness.fixture.tables.chapterTurnScenes).toBeUndefined();
      await harness.run();
      expect(harness.uploads).toHaveLength(attempt);
      vi.setSystemTime(Date.now() + 750);
    }
  }
  expectExactUploads(harness.uploads, 3);
  expect(harness.moderate).not.toHaveBeenCalled();
  expect(harness.generateStory).not.toHaveBeenCalled();
  const receipts = harness.settlements.map(({ operation, body, accepted }) => {
    expect({ operation, accepted }).toEqual({ operation: "fail", accepted: true });
    const failure = chapterTurnProcessingRequests.fail.parse(body);
    expect(failure).toMatchObject({ code: "provider_unavailable", usage: [sttUsage("failed")] });
    return failure;
  });
  expect(receipts).toHaveLength(3);
  expect(new Set(receipts.map(({ leaseToken }) => leaseToken)).size).toBe(3);
  expect(harness.fixture.tables.chapterTurnJobs[0].settlements).toEqual(
    receipts.map(({ workerId, leaseToken, code, usage }, index) => ({
      attempt: index + 1,
      workerId,
      leaseDigest: createHash("sha256").update(leaseToken).digest("hex"),
      outcome: code,
      usage,
    })),
  );
  expectScene(harness, true);
});

it.each([
  { deadline: "worker", timeoutMs: 10_000, advanceMs: 1500, code: "timeout" },
  { deadline: "adapter", timeoutMs: 100, advanceMs: 100, code: "provider_unavailable" },
])(
  "replays a lost $deadline timeout receipt and succeeds on a fresh lease",
  async ({ timeoutMs, advanceMs, code }) => {
    const gate = barrier();
    const lateResponse = latch();
    const staleTranscript = "A paper boat passes the old lantern.";
    const signals: AbortSignal[] = [];
    const harness = await createHarness({
      dropReply: "fail",
      timeoutMs,
      respond: async (signal) => {
        signals.push(signal);
        if (signals.length === 1) {
          await gate.hold();
          lateResponse.resolve();
          return Response.json({ text: staleTranscript, language: "english", confidence: 0.98 });
        }
        return Response.json({ text: transcript, language: "english", confidence: 0.97 });
      },
    });
    const batch = harness.run();
    try {
      await gate.waitUntilHeld(batch);
      await vi.advanceTimersByTimeAsync(advanceMs);
      await batch;
      expect(signals[0].aborted).toBe(true);
      const [first, duplicate] = harness.settlements;
      expect(duplicate).toEqual(first);
      expect(first).toMatchObject({ operation: "fail", accepted: true });
      const failure = chapterTurnProcessingRequests.fail.parse(first.body);
      expect(failure).toMatchObject({ code, usage: [sttUsage("failed")] });
      const [job] = harness.fixture.tables.chapterTurnJobs;
      expect(job).toMatchObject({ status: "pending", attempt: 1, dueAt: Date.now() + 750 });
      expect(job.settlements).toHaveLength(1);
      expect(harness.fixture.tables.chapterTurnScenes).toBeUndefined();

      vi.setSystemTime(Date.now() + 750);
      await harness.run();
      const finish = chapterTurnProcessingRequests.finish.parse(harness.settlements[2]?.body);
      expect(finish.leaseToken).not.toBe(failure.leaseToken);
      expect(harness.settlements[2]).toMatchObject({ operation: "finish", accepted: true });
      expect(
        await harness.queue.finish(
          { ...finish, leaseToken: failure.leaseToken },
          new AbortController().signal,
        ),
      ).toEqual({ accepted: false });
      gate.release();
      await lateResponse.promise;
      expectExactUploads(harness.uploads, 2);
      expect(harness.generateStory).toHaveBeenCalledTimes(1);
      expect(harness.moderate.mock.calls[0]?.[0]).toBe(transcript);
      expect(harness.fixture.storedJson()).not.toContain(staleTranscript);
      expect(job.settlements).toMatchObject([
        { attempt: 1, outcome: code, usage: [sttUsage("failed")] },
        { attempt: 2, outcome: "finished", usage: approvedUsage },
      ]);
      expectScene(harness, false);
    } finally {
      gate.release();
      await batch;
    }
  },
);
