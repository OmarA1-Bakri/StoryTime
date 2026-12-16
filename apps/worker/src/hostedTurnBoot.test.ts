import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  chapterTurnProcessingRequests,
  chapterTurnStages,
  type ChapterTurnLease,
  type ChapterTurnSeal,
} from "../../../packages/validators/src/chapterTurnProcessing";
import { bootWorker } from "./index";
import { SqliteReplayMutationStore } from "./providers/storage/SqliteReplayMutationStore";

const queueOrigin = "https://isolated-turns.convex.site";
const sourceEndpoint = "https://turn-source.invalid/v1/submitted-turn";
const queueKey = "q".repeat(64);
const sourceKey = "s".repeat(64);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const seal: ChapterTurnSeal = {
  status: "submitted",
  turnId: "turn",
  sealedBatonVersion: 8,
  authorityRevision: 4,
  track: {
    environment: "test",
    callId: "call",
    chapterId: "chapter",
    recordingId: "recording",
    segmentId: "segment_reconnected",
    speaker: "remote",
    participantSid: "PA_reconnected",
    trackSid: "TR_reconnected",
  },
  startMs: 130,
  endMs: 155,
};
const staleSeal: ChapterTurnSeal = {
  ...seal,
  authorityRevision: seal.authorityRevision - 1,
  track: {
    ...seal.track,
    segmentId: "segment_prior",
    participantSid: "PA_prior",
    trackSid: "TR_prior",
  },
};

const sampleRate = 16_000;
const startSample = 480;
const endSample = 880;
const wav = Buffer.alloc(44 + (endSample - startSample) * 2);
wav.write("RIFF", 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(sampleRate, 24);
wav.writeUInt32LE(sampleRate * 2, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(wav.length - 44, 40);
wav.writeInt16LE(77, 44);

function signedResponse(requestId: string, signedSeal: ChapterTurnSeal, body: BodyInit) {
  const proof = Buffer.from(
    JSON.stringify({
      version: 1,
      requestId,
      seal: signedSeal,
      source: "microphone",
      clock: {
        timeline: "recording-relative",
        continuity: "exact_contiguous",
        firstSampleAtNs: 100_000_000,
        sourceSampleCount: 1_600,
        sampleRate,
      },
      startSample,
      endSample,
      sha256: createHash("sha256").update(wav).digest("hex"),
    }),
  ).toString("base64url");
  const signature = sign(
    null,
    Buffer.from(`storytime:submitted-turn-source:v1\n${proof}`),
    privateKey,
  );
  return new Response(body, {
    headers: {
      "content-type": "audio/wav",
      "x-storytime-turn-proof": proof,
      "x-storytime-turn-signature": signature.toString("base64url"),
    },
  });
}

beforeEach(() => {
  const settings = {
    APP_ENV: "test",
    NODE_ENV: "test",
    AI_MODE: "mock",
    CHAPTER_TURN_PROCESSING: "synthetic",
    CONVEX_SITE_URL: queueOrigin,
    CHAPTER_TURN_WORKER_SECRET: queueKey,
    STORYTIME_HOSTED_TURN_SOURCE: "isolated-preview",
    STORYTIME_TURN_SOURCE_URL: sourceEndpoint,
    STORYTIME_TURN_SOURCE_WORKER_KEY: sourceKey,
    STORYTIME_TURN_SOURCE_PUBLIC_KEY_PEM: publicKeyPem,
  };
  for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  "approved",
  "stale signed proof",
  "stale authority",
  "revoked after fetch",
  "source denied",
  "shutdown during body read",
] as const)(
  "boots the real turn loop through the configured transport for %s",
  async (scenario) => {
    const stop = new AbortController();
    const events: string[] = [];
    const issues: unknown[] = [];
    const cancelBody = vi.fn();
    const sentReceipts: unknown[] = [];
    let sourceSignal: AbortSignal | undefined;
    let job: ChapterTurnLease | undefined;
    let heartbeats = 0;
    const signalsBefore = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];

    const fetchRequest: typeof fetch = async (input, init) => {
      try {
        const request = new Request(input, init);
        expect(request.method).toBe("POST");
        expect(request.redirect).toBe("error");
        expect(request.cache).toBe("no-store");
        const payload: unknown = await request.json();
        if (request.url === sourceEndpoint) {
          events.push("source");
          sourceSignal = request.signal;
          expect(heartbeats).toBe(2);
          expect(request.headers.get("authorization")).toBe(`Bearer ${sourceKey}`);
          expect(payload).toEqual({ version: 1, requestId: expect.any(String), seal });
          const { requestId } = payload as { requestId: string };
          if (scenario === "source denied") return new Response(null, { status: 403 });
          const body =
            scenario === "shutdown during body read"
              ? new ReadableStream<Uint8Array>(
                  {
                    pull() {
                      stop.abort();
                      return new Promise<void>(() => {});
                    },
                    cancel: cancelBody,
                  },
                  { highWaterMark: 0 },
                )
              : new Uint8Array(wav);
          return signedResponse(
            requestId,
            scenario === "stale signed proof" ? staleSeal : seal,
            body,
          );
        }

        const url = new URL(request.url);
        expect(url.origin).toBe(queueOrigin);
        expect(request.headers.get("authorization")).toBe(`Bearer ${queueKey}`);
        expect(url.pathname).toMatch(/^\/internal\/chapter-turn\//);
        const operation = url.pathname.split("/").at(-1);
        events.push(operation!);
        switch (operation) {
          case "list-ready":
            expect(payload).toEqual({ limit: 4 });
            return Response.json({ jobIds: ["job", "job", "end-batch"] });
          case "claim": {
            const { jobId, workerId } = chapterTurnProcessingRequests.claim.parse(payload);
            if (jobId === "end-batch") {
              stop.abort();
              return Response.json({ job: null });
            }
            expect(job).toBeUndefined();
            const now = Date.now();
            job = {
              jobId,
              workerId,
              leaseToken: "00000000-0000-4444-8444-000000000000",
              leaseUntil: now + 10_000,
              fallbackAt: now + 12_000,
              attempt: 1,
              seal,
              ageBand: "6-8",
              seed: {
                character: "owl",
                setting: "woods",
                problem: "lost",
                tone: "calm",
                visualFormat: "art",
              },
            };
            return Response.json({ job });
          }
          case "heartbeat":
            heartbeats += 1;
            expect(payload).toEqual({
              jobId: job?.jobId,
              workerId: job?.workerId,
              leaseToken: job?.leaseToken,
            });
            if (scenario === "stale authority" && heartbeats === 2) {
              return Response.json({ job: { ...job, seal: staleSeal } });
            }
            if (scenario === "revoked after fetch" && heartbeats === 3)
              return Response.json({ job: null });
            return Response.json({ job });
          case "finish": {
            const receipt = chapterTurnProcessingRequests.finish.parse(payload);
            expect(scenario).toBe("approved");
            expect(receipt.output.image).toEqual({ art: "stars" });
            expect(receipt.output.usage).toEqual(
              chapterTurnStages.map((stage) =>
                expect.objectContaining({
                  stage,
                  provider: "fixture",
                  status: "succeeded",
                  costMicros: 0,
                  units: stage === "stt" ? 25 : 1,
                }),
              ),
            );
            sentReceipts.push(receipt);
            if (sentReceipts.length === 1) return new Response(null, { status: 503 });
            return Response.json({ accepted: true });
          }
          case "fail": {
            const receipt = chapterTurnProcessingRequests.fail.parse(payload);
            expect(["stale signed proof", "source denied"]).toContain(scenario);
            expect(receipt.usage).toEqual([]);
            expect(receipt.code).toBe(
              scenario === "source denied" ? "source_unavailable" : "invalid_output",
            );
            return Response.json({ accepted: true });
          }
          default:
            throw new Error("unexpected turn operation");
        }
      } catch (error) {
        issues.push(error);
        stop.abort();
        throw error;
      }
    };

    try {
      const running = bootWorker({ fetchRequest, signal: stop.signal });
      expect(running).toBeInstanceOf(Promise);
      await running;
      if (issues.length) throw issues[0];
      expect(events.filter((event) => event === "list-ready")).toHaveLength(1);
      expect(events.filter((event) => event === "claim")).toHaveLength(
        scenario === "shutdown during body read" ? 1 : 2,
      );
      expect(events.filter((event) => event === "source")).toHaveLength(
        scenario === "stale authority" ? 0 : 1,
      );
      expect(events.filter((event) => event === "fail")).toHaveLength(
        scenario === "source denied" || scenario === "stale signed proof" ? 1 : 0,
      );
      expect(sentReceipts).toHaveLength(scenario === "approved" ? 2 : 0);
      if (scenario === "approved") expect(sentReceipts[1]).toEqual(sentReceipts[0]);
      if (scenario === "shutdown during body read") {
        expect(sourceSignal?.aborted).toBe(true);
        expect(cancelBody).toHaveBeenCalledOnce();
      }
      expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(
        signalsBefore,
      );
    } finally {
      stop.abort();
    }
  },
);

it.each([
  ["STORYTIME_HOSTED_TURN_SOURCE", undefined],
  ["STORYTIME_HOSTED_TURN_SOURCE", "1"],
  ["STORYTIME_TURN_SOURCE_URL", undefined],
  ["STORYTIME_TURN_SOURCE_URL", "http://source.invalid/turn"],
  ["STORYTIME_TURN_SOURCE_URL", "https://127.0.0.1/turn"],
  ["STORYTIME_TURN_SOURCE_URL", "https://source.local/turn"],
  ["STORYTIME_TURN_SOURCE_URL", "https://source.invalid:8443/turn"],
  ["STORYTIME_TURN_SOURCE_URL", "https://user:password@source.invalid/turn"],
  ["STORYTIME_TURN_SOURCE_URL", "https://source.invalid/turn?token=fixture"],
  ["STORYTIME_TURN_SOURCE_URL", "https://source.invalid/turn#fixture"],
  ["STORYTIME_TURN_SOURCE_URL", `${queueOrigin}/turn`],
  ["STORYTIME_TURN_SOURCE_WORKER_KEY", undefined],
  ["STORYTIME_TURN_SOURCE_WORKER_KEY", "short"],
  ["STORYTIME_TURN_SOURCE_WORKER_KEY", queueKey],
  ["STORYTIME_TURN_SOURCE_PUBLIC_KEY_PEM", undefined],
  ["STORYTIME_TURN_SOURCE_PUBLIC_KEY_PEM", "malformed"],
  ["CONVEX_SITE_URL", undefined],
  ["CONVEX_SITE_URL", "http://localhost:3211"],
  ["CONVEX_SITE_URL", "https://other.invalid"],
  ["CHAPTER_TURN_WORKER_SECRET", undefined],
  ["CHAPTER_TURN_WORKER_SECRET", "short"],
  ["CHAPTER_TURN_PROCESSING", undefined],
  ["CHAPTER_TURN_PROCESSING", "live"],
  ["AI_MODE", undefined],
  ["AI_MODE", "live"],
  ["APP_ENV", "development"],
  ["APP_ENV", "production"],
  ["NODE_ENV", "production"],
  ["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
  ["STORYTIME_HOSTED_REPLAY", "isolated-preview"],
  ["STORYTIME_HOSTED_CAPTURE", "isolated-preview"],
  ["STORYTIME_CHAPTER_CAPTURE_IMPORT", "1"],
  ["STORYTIME_CHAPTER_PURGE", "1"],
  ["STORYTIME_CALL_NOTIFICATIONS", "1"],
  ["STORYTIME_PROCESSOR_DELETION", "1"],
  ["STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", "local-turn"],
  ["STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", "local-art"],
  ["STORYTIME_CAPTURE_GATEWAY_EVIDENCE_KEY", sourceKey],
  ["CHAPTER_PURGE_WORKER_SECRET", queueKey],
  ["R2_BUCKET_PRIVATE", "separate-storage"],
] as const)("rejects unsafe or partial %s before side effects (case %#)", (name, value) => {
  vi.stubEnv(name, value);
  const fetchRequest = vi.fn<typeof fetch>();
  const open = vi.spyOn(SqliteReplayMutationStore, "open");
  expect(() => bootWorker({ fetchRequest })).toThrow(
    /(?:hosted_turn_source_configuration_invalid|chapter_turn_service_configuration_invalid|chapter_worker_sandbox_configuration_invalid|Production cannot use mock AI mode)/,
  );
  expect(open).not.toHaveBeenCalled();
  expect(fetchRequest).not.toHaveBeenCalled();
});

it("rejects an injected source rather than falling back to it", () => {
  const submittedTurnSource = vi.fn(async () => null);
  const fetchRequest = vi.fn<typeof fetch>();
  expect(() => bootWorker({ submittedTurnSource, fetchRequest })).toThrow(
    "hosted_turn_source_configuration_invalid",
  );
  expect(submittedTurnSource).not.toHaveBeenCalled();
  expect(fetchRequest).not.toHaveBeenCalled();
});
