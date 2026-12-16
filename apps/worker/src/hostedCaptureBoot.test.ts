import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  captureEnvelope,
  captureEnvelopeHeader,
  captureGatewayPath,
  capturePurgeResult,
  captureResultHeader,
  captureSignatureHeader,
  decodeCaptureEnvelope,
  encodeCaptureEnvelope,
  signCaptureRequest,
  signCaptureResponse,
} from "../../../infra/capture-gateway/protocol";
import {
  namespace as mutationNamespace,
  path as mutationPath,
  sign as signMutation,
} from "../../../infra/replay-mutations/protocol";
import { bootWorker } from "./index";
import type { ChapterCaptureCandidate, ChapterCaptureManifest } from "./jobs/chapterCaptureImport";
import type { ChapterPurgeClaim } from "./providers/chapterPurgeClient";
import { SqliteReplayMutationStore } from "./providers/storage/SqliteReplayMutationStore";

const convexOrigin = "https://synthetic.convex.site";
const captureOrigin = "https://capture.invalid";
const mutationOrigin = "https://mutation.invalid";
const captureKey = "a".repeat(64);
const mutationKey = "b".repeat(64);
const retentionSecret = "c".repeat(64);
const purgeSecret = "d".repeat(64);
const bytes = new TextEncoder().encode("synthetic stopped audio segment");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const prefix = "chapter-egress/v1/test/remote-microphone/" + "0".repeat(64);
const objectKey = prefix + "-output.ogg";
const rawVersion = "raw-generation";
const installedVersion = "installed-generation";
const identity = {
  environment: "test",
  egressId: "EG_synthetic",
  familyId: "family",
  chapterId: "chapter",
  recordingId: "recording",
  segmentId: "segment",
} as const;
const binding = {
  ...identity,
  objectKey,
  callId: "call",
  role: "remote",
  source: "microphone",
  participantSid: "PA_synthetic",
  trackSid: "TR_synthetic",
  generation: 2,
  transportAttempt: 3,
  authorityVersion: 4,
} as const;
const candidate: ChapterCaptureCandidate = {
  ...binding,
  objectKeyPrefix: prefix,
  recordingStartedAt: 5000,
  recordingStoppedAt: 6500,
  file: { sizeBytes: bytes.length, durationMs: 1000 },
};
const manifest: ChapterCaptureManifest = {
  ...binding,
  schemaVersion: 1,
  firstSampleAt: 5107,
  expectation: {
    kind: "audio",
    codec: "opus",
    container: "ogg",
    timebase: "1/48000",
    durationMs: 1000,
    durationToleranceMs: 0,
    sizeBytes: bytes.length,
    sha256,
  },
};
const claim = {
  fence: { deletionId: "deletion", targetId: "target", attempt: 2 },
  target: { ...identity, kind: "capture", key: objectKey, byteLength: bytes.length, sha256 },
} satisfies ChapterPurgeClaim;

let root: string;
let ledger: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hosted-capture-boot-"));
  ledger = join(root, "ledger.db");
  const env = {
    APP_ENV: "test",
    NODE_ENV: "test",
    CONVEX_SITE_URL: convexOrigin,
    STORYTIME_HOSTED_REPLAY: "isolated-preview",
    STORYTIME_HOSTED_CAPTURE: "isolated-preview",
    STORYTIME_CHAPTER_CAPTURE_IMPORT: "1",
    STORYTIME_CHAPTER_PURGE: "1",
    STORYTIME_CAPTURE_GATEWAY_URL: captureOrigin,
    STORYTIME_CAPTURE_GATEWAY_WORKER_KEY: captureKey,
    STORYTIME_REPLAY_MUTATION_URL: mutationOrigin,
    STORYTIME_REPLAY_MUTATION_KEY: mutationKey,
    STORYTIME_REPLAY_LEDGER_PATH: ledger,
    CHAPTER_RETENTION_WORKER_SECRET: retentionSecret,
    CHAPTER_PURGE_WORKER_SECRET: purgeSecret,
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("boots authenticated import and raw capture purge with a coordinated installed write", async () => {
  SqliteReplayMutationStore.provision(ledger);
  const close = vi.spyOn(SqliteReplayMutationStore.prototype, "close");
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]);
  let releaseAdmission!: () => void;
  const admitted = new Promise<void>((resolve) => {
    releaseAdmission = resolve;
  });
  signal.addEventListener("abort", releaseAdmission, { once: true });
  const events: string[] = [];
  const issues: unknown[] = [];
  let stored = false;
  let rawAvailable = true;

  function captureReply(request: Request) {
    expect(new URL(request.url).pathname).toBe(captureGatewayPath);
    const encoded = request.headers.get(captureEnvelopeHeader) ?? "";
    const signature = signCaptureRequest(captureKey, encoded);
    expect(request.headers.get(captureSignatureHeader)).toBe(signature);
    const { operation } = captureEnvelope.parse(decodeCaptureEnvelope(encoded));
    events.push(operation.kind);
    let result: unknown;
    let body: Uint8Array<ArrayBuffer> | null = null;
    expect(rawAvailable).toBe(true);
    switch (operation.kind) {
      case "manifest":
        expect(operation.locator).toEqual({ environment: "test", egressId: identity.egressId });
        result = { status: "stored", version: rawVersion, manifest };
        break;
      case "body":
        expect(operation).toMatchObject({ version: rawVersion, byteLength: bytes.length });
        result = { status: "stored", version: rawVersion, sha256, byteLength: bytes.length };
        body = bytes;
        break;
      case "purge":
        expect(operation).toEqual({ kind: "purge", ...claim });
        rawAvailable = false;
        result = capturePurgeResult.parse({
          status: "deleted",
          version: rawVersion,
          fenced: true,
          settled: true,
          absent: true,
        });
        break;
      default:
        throw new Error("unexpected capture gateway operation");
    }
    const status = body ? 200 : 204;
    const reply = encodeCaptureEnvelope(result);
    return new Response(body, {
      status,
      headers: {
        [captureResultHeader]: reply,
        [captureSignatureHeader]: signCaptureResponse(captureKey, signature, status, reply),
        ...(body && { "content-type": "application/octet-stream" }),
      },
    });
  }

  async function mutationReply(request: Request) {
    expect(new URL(request.url).pathname).toBe(mutationPath);
    const fields = ["operation", "key", "id", "time", "args"].map(
      (name) => request.headers.get(`x-${name}`) ?? "",
    );
    const [operation, key] = fields;
    const signature = signMutation(mutationKey, [mutationNamespace, ...fields]);
    expect(request.headers.get("x-signature")).toBe(signature);
    expect(key).toBe(objectKey);
    events.push(`storage:${operation}`);
    if (operation === "put") {
      expect(stored).toBe(false);
      expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
      stored = true;
    } else {
      expect(operation).toBe("head");
    }
    const result = stored ? "object" : "missing";
    const meta = stored ? JSON.stringify([installedVersion, '"etag"', bytes.length, sha256]) : "";
    return new Response(null, {
      status: 204,
      headers: {
        "x-result": result,
        "x-meta": meta,
        "x-signature": signMutation(mutationKey, ["reply", signature, result, meta]),
      },
    });
  }

  async function queueReply(request: Request, pathname: string) {
    const [queue, operation] = pathname.split("/").slice(2);
    const isCapture = queue === "chapter-retention";
    expect(queue).toBe(isCapture ? "chapter-retention" : "chapter-purge");
    expect(request.headers.get("authorization")).toBe(
      `Bearer ${isCapture ? retentionSecret : purgeSecret}`,
    );
    const payload: unknown = await request.json();
    if (operation === "capture-list" && stored) {
      return Response.json({ candidates: [], cursor: null });
    }
    if (operation === "list-ready") await admitted;
    events.push(operation!);
    switch (operation) {
      case "capture-list":
        return Response.json({ candidates: [candidate], cursor: null });
      case "capture-reserve":
        expect(payload).toEqual({ manifest });
        return Response.json("intent");
      case "capture-admit":
        expect(stored).toBe(true);
        expect(payload).toMatchObject({
          intentId: "intent",
          metadata: {
            objectKey,
            objectVersion: installedVersion,
            expectation: manifest.expectation,
          },
        });
        releaseAdmission();
        return Response.json("admitted");
      case "list-ready":
        return Response.json([claim.fence.deletionId]);
      case "claim":
        expect(payload).toEqual({ deletionId: claim.fence.deletionId, captureEnabled: true });
        return Response.json(claim);
      case "heartbeat":
        expect(payload).toEqual({ fence: claim.fence });
        return Response.json(true);
      case "authorize":
        expect(payload).toEqual({ fence: claim.fence, versionId: null });
        return Response.json(true);
      case "commit":
        expect(rawAvailable).toBe(false);
        expect(payload).toEqual({ fence: claim.fence, outcome: "deleted" });
        return Response.json("committed");
      case "reconcile":
        expect(payload).toEqual({ deletionId: claim.fence.deletionId });
        stop.abort();
        return Response.json("completed");
      default:
        throw new Error("unexpected queue operation");
    }
  }

  const fetchRequest: typeof fetch = async (input, init) => {
    try {
      const request = new Request(input, init);
      const { origin, pathname } = new URL(request.url);
      if (origin === captureOrigin) return captureReply(request);
      if (origin === mutationOrigin) return await mutationReply(request);
      expect(origin).toBe(convexOrigin);
      return await queueReply(request, pathname);
    } catch (error) {
      issues.push(error);
      stop.abort();
      throw error;
    }
  };

  try {
    await bootWorker({ fetchRequest, signal });
    if (issues.length) throw issues[0];
    expect(events).toEqual([
      "capture-list",
      "manifest",
      "capture-reserve",
      "storage:head",
      "capture-reserve",
      "body",
      "storage:put",
      "storage:head",
      "capture-admit",
      "list-ready",
      "claim",
      "heartbeat",
      "authorize",
      "purge",
      "authorize",
      "commit",
      "reconcile",
    ]);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    stop.abort();
    close.mockRestore();
  }
}, 15_000);

it.each([
  ["STORYTIME_HOSTED_CAPTURE", undefined],
  ["STORYTIME_CAPTURE_GATEWAY_URL", undefined],
  ["STORYTIME_CAPTURE_GATEWAY_URL", "http://capture.invalid"],
  ["STORYTIME_CAPTURE_GATEWAY_URL", "https://capture.invalid/unexpected"],
  ["STORYTIME_CAPTURE_GATEWAY_WORKER_KEY", undefined],
  ["STORYTIME_CAPTURE_GATEWAY_WORKER_KEY", "invalid"],
  ["STORYTIME_CAPTURE_GATEWAY_WORKER_KEY", mutationKey],
  ["STORYTIME_CAPTURE_GATEWAY_WORKER_KEY", retentionSecret],
  ["STORYTIME_CAPTURE_GATEWAY_WORKER_KEY", purgeSecret],
  ["STORYTIME_CAPTURE_GATEWAY_PRODUCER_KEY", captureKey],
  ["STORYTIME_CAPTURE_GATEWAY_EVIDENCE_KEY", captureKey],
  ["STORYTIME_REPLAY_MUTATION_KEY", retentionSecret],
  ["STORYTIME_REPLAY_LEDGER_PATH", undefined],
  ["STORYTIME_HOSTED_REPLAY", undefined],
  ["STORYTIME_CHAPTER_PURGE", "0"],
  ["CHAPTER_CAPTURE_SOURCE_ROOT", "local"],
  ["CHAPTER_CAPTURE_PRODUCER_STATE_ROOT", "local"],
  ["STORYTIME_REPLAY_ROOT", "local"],
  ["STORYTIME_SYNTHETIC_CAPTURE_PRODUCER", "1"],
  ["STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", "local"],
  ["CHAPTER_TURN_PROCESSING", "synthetic"],
  ["STORYTIME_CHAPTER_RETENTION", "1"],
  ["APP_ENV", "development"],
  ["NODE_ENV", "production"],
])(
  "rejects unsafe or incomplete %s before opening the store or contacting services",
  (name, value) => {
    vi.stubEnv(name!, value);
    const fetchRequest = vi.fn<typeof fetch>();
    const open = vi.spyOn(SqliteReplayMutationStore, "open");
    try {
      expect(() => bootWorker({ fetchRequest })).toThrow(
        /(?:hosted_(?:replay|capture)_configuration_invalid|chapter_capture_gateway_disabled)/,
      );
      expect(open).not.toHaveBeenCalled();
      expect(fetchRequest).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  },
);
