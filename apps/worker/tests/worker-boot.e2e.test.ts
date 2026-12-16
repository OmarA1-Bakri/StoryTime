import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it, vi } from "vitest";
import { chapterRetentionRequests } from "../../../packages/validators/src/chapterCapture";
import type {
  ChapterCaptureCandidate,
  ChapterCaptureManifest,
} from "../src/jobs/chapterCaptureImport";
import { chapterCaptureBasename } from "../src/providers/storage/ChapterCaptureSource";
import { LocalPrivateReplayStorage } from "../src/providers/storage/PrivateReplayStorage";

const credential = "synthetic-capture-worker-fixture-only";
const intentId = "synthetic-intent";
const identity = {
  environment: "test",
  familyId: "family-fixture",
  chapterId: "chapter-fixture",
  callId: "call-fixture",
  recordingId: "recording-fixture",
  segmentId: "segment-fixture",
  participantSid: "PA_fixture",
  trackSid: "TR_fixture",
  egressId: "EG_fixture",
  role: "remote",
  source: "microphone",
  generation: 2,
  transportAttempt: 3,
  authorityVersion: 4,
} as const;

// 20 ms of silent 8 kHz mono PCM with a WAV header.
const bytes = Buffer.concat([
  Buffer.from(
    "524946466401000057415645666d74201000000001000100401f0000803e0000020010006461746140010000",
    "hex",
  ),
  Buffer.alloc(320),
]);
const objectKeyPrefix = "raw/test/segment-fixture";
const objectKey = objectKeyPrefix + "-EG_fixture.wav";
const candidate: ChapterCaptureCandidate = {
  ...identity,
  objectKey,
  objectKeyPrefix,
  recordingStartedAt: 4_500,
  recordingStoppedAt: 7_000,
  file: { sizeBytes: bytes.length, durationMs: 20 },
};
const manifest: ChapterCaptureManifest = {
  ...identity,
  schemaVersion: 1,
  objectKey,
  firstSampleAt: 5_000,
  expectation: {
    kind: "audio",
    codec: "pcm_s16le",
    container: "wav",
    timebase: "1/8000",
    durationMs: 20,
    durationToleranceMs: 0,
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  },
};

function reply(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify(body));
}

it("boots capture import, recovers a lost admission across restart, and shuts down in flight", async () => {
  const root = await mkdtemp(join(tmpdir(), "storytime-worker-boot-"));
  const spool = join(root, "spool");
  const privateRoot = join(root, "private");
  const receipt = join(root, "admission.json");
  const storage = new LocalPrivateReplayStorage({ rootDirectory: privateRoot });
  const events = new EventEmitter();
  const requests: Array<string | undefined> = [];
  const admissions: string[] = [];
  let restarted = false;
  let heldResponseClosed: Promise<unknown> | undefined;

  async function handle(request: IncomingMessage, response: ServerResponse) {
    expect(request.method).toBe("POST");
    expect(request.headers.authorization).toBe(`Bearer ${credential}`);
    expect(request.headers["content-type"]).toBe("application/json");
    requests.push(request.url);
    const body: unknown = JSON.parse((await buffer(request)).toString("utf8"));
    switch (request.url) {
      case "/internal/chapter-retention/capture-list":
        expect(chapterRetentionRequests["capture-list"].parse(body)).toEqual({});
        reply(response, {
          candidates: restarted ? [candidate, candidate] : [candidate],
          cursor: null,
        });
        break;
      case "/internal/chapter-retention/capture-reserve":
        expect(chapterRetentionRequests["capture-reserve"].parse(body)).toEqual({ manifest });
        if (admissions.includes("duplicate")) {
          // The next delivery is waiting for authority when shutdown arrives.
          heldResponseClosed = once(response, "close");
          events.emit("progress", "reserve-pending");
        } else {
          reply(response, intentId);
        }
        break;
      case "/internal/chapter-retention/capture-admit": {
        const data = chapterRetentionRequests["capture-admit"].parse(body);
        const installed = await storage.head(objectKey);
        expect(installed).toMatchObject({
          key: objectKey,
          byteLength: bytes.length,
          sha256: manifest.expectation.sha256,
        });
        expect(data).toEqual({
          intentId,
          metadata: {
            schemaVersion: 1,
            environment: identity.environment,
            recordingId: identity.recordingId,
            segmentId: identity.segmentId,
            participantSid: identity.participantSid,
            trackSid: identity.trackSid,
            egressId: identity.egressId,
            generation: identity.generation,
            transportAttempt: identity.transportAttempt,
            authorityVersion: identity.authorityVersion,
            objectKey,
            objectVersion: installed?.version,
            firstSampleAt: manifest.firstSampleAt,
            expectation: manifest.expectation,
          },
        });
        const serialized = JSON.stringify(data);
        if (!restarted) {
          await writeFile(receipt, serialized, { flag: "wx", flush: true });
          admissions.push("committed");
          response.once("close", () => events.emit("progress", "acknowledgement-lost"));
          response.destroy();
        } else {
          expect(await readFile(receipt, "utf8")).toBe(serialized);
          admissions.push("duplicate");
          reply(response, "duplicate");
        }
        break;
      }
      default:
        throw new Error("Unexpected capture fixture route");
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      events.emit("progress", error);
      response.destroy();
    });
  });

  try {
    vi.stubEnv("STORYTIME_WORKER_AUTOSTART", undefined);
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("AI_MODE", "mock");
    vi.stubEnv("R2_BUCKET_PRIVATE", undefined);
    vi.stubEnv("CHAPTER_TURN_PROCESSING", undefined);
    vi.stubEnv("STORYTIME_CHAPTER_COMPOSITION", undefined);
    vi.stubEnv("STORYTIME_CHAPTER_RETENTION", undefined);
    vi.stubEnv("STORYTIME_CHAPTER_PURGE", undefined);
    vi.stubEnv("STORYTIME_CHAPTER_CAPTURE_IMPORT", "1");
    vi.stubEnv("STORYTIME_REPLAY_ROOT", privateRoot);
    vi.stubEnv("CHAPTER_CAPTURE_SOURCE_ROOT", spool);
    vi.stubEnv("CHAPTER_RETENTION_WORKER_SECRET", credential);

    // Install loopback stubs before loading the entry point, which supports autostart.
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback address");
    vi.stubEnv("CONVEX_SITE_URL", `http://127.0.0.1:${address.port}`);
    const { bootWorker } = await import("../src/index");
    const listeners = () => [process.listeners("SIGINT"), process.listeners("SIGTERM")];
    const baseline = listeners();

    async function bootUntil(expected: string) {
      const stop = new AbortController();
      const observed = once(events, "progress", { signal: AbortSignal.timeout(2_000) });
      const worker = Promise.resolve().then(() => bootWorker({ signal: stop.signal }));
      try {
        const exit = worker.then(() => {
          throw new Error("Worker exited before the fixture checkpoint");
        });
        const [checkpoint] = await Promise.race([observed, exit]);
        if (checkpoint instanceof Error) throw checkpoint;
        expect(checkpoint).toBe(expected);
      } finally {
        stop.abort();
        await worker;
      }
      expect(listeners()).toEqual(baseline);
    }

    await mkdir(spool);
    const staging = join(spool, chapterCaptureBasename(identity));
    await writeFile(staging + ".json", JSON.stringify(manifest));
    await writeFile(staging + ".body", bytes);
    await bootUntil("acknowledgement-lost");

    const installed = await storage.head(objectKey);
    if (!installed) throw new Error("Capture was not installed");
    expect(await buffer(await storage.readPinned(installed))).toEqual(bytes);
    const committed = await readFile(receipt, "utf8");
    expect(admissions).toEqual(["committed"]);

    // A restart has to recover from private storage because the spool body is gone.
    await rm(staging + ".body");
    restarted = true;
    await bootUntil("reserve-pending");
    expect(heldResponseClosed).toBeDefined();
    await heldResponseClosed;
    expect(admissions).toEqual(["committed", "duplicate"]);
    expect(await readFile(receipt, "utf8")).toBe(committed);
    expect(await storage.head(objectKey)).toEqual(installed);
    expect(requests).toEqual(
      ["list", "reserve", "reserve", "admit", "list", "reserve", "reserve", "admit", "reserve"].map(
        (operation) => `/internal/chapter-retention/capture-${operation}`,
      ),
    );
  } finally {
    try {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }
});
