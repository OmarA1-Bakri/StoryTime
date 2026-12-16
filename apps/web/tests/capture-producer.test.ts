import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { capturePhysicalKey, createCaptureGateway } from "../../../infra/capture-gateway/gateway";
import { captureGatewayNamespace } from "../../../infra/capture-gateway/protocol";
import { CaptureGatewayStore } from "../../../infra/capture-gateway/store";
import {
  bindMeasuredCapture,
  publishMeasuredCapture,
  type MuxerMeasurement,
  type StoppedCaptureOutput,
} from "../../../infra/capture-producer/producer";

const recorder = generateKeyPairSync("ed25519");
const unrelated = generateKeyPairSync("ed25519");
const startedAt = Date.UTC(2026, 11, 14, 12);
const chapterNs = BigInt(startedAt) * 1_000_000n;
const sizeBytes = 4096;
const durationMs = 2500;
const bytes = new Uint8Array(sizeBytes).fill(23);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const keyPrefix = `chapter-egress/v1/test/remote-microphone/${"f".repeat(64)}-exact`;

const identity = {
  schemaVersion: 1,
  environment: "test",
  familyId: "family-test",
  callId: "call-test",
  chapterId: "chapter-test",
  recordingId: "recording-test",
  segmentId: "segment-test",
  roomSid: "RM_chapter",
  participantSid: "PA_publisher",
  trackSid: "TR_microphone",
  egressId: "EG_track",
  role: "remote",
  source: "microphone",
  generation: 2,
  transportAttempt: 1,
  authorityVersion: 3,
  outputPath: `${keyPrefix}-{time}`,
  objectKey: `${keyPrefix}-2026-12-14T120000.ogg`,
  sourceVersion: "immutable-source-version-v2",
  recordingStartedAt: startedAt,
  recordingStoppedAt: startedAt + 8000,
} as const;
const output = { ...identity, sizeBytes, durationMs, sha256 } satisfies StoppedCaptureOutput;
const evidence = {
  ...identity,
  measurement: "first-retained-mux-sample",
  sourceFinality: "sealed-local-spool",
  firstSampleRecorderNs: "6000000000",
  before: { recorderNs: "4000000000", chapterEpochNs: chapterNs.toString() },
  after: {
    recorderNs: "8000000000",
    chapterEpochNs: (chapterNs + 4_000_000_000n).toString(),
  },
  maxClockErrorNs: 250_000,
  expectation: {
    kind: "audio",
    codec: "opus",
    container: "ogg",
    timebase: "1/48000",
    durationMs,
    durationToleranceMs: 3,
    sizeBytes,
    sha256,
  },
} satisfies MuxerMeasurement;

function signedReceipt(data: unknown, privateKey = recorder.privateKey) {
  const payload = Buffer.from(JSON.stringify(data));
  return {
    payload,
    signature: sign(
      null,
      Buffer.concat([Buffer.from("storytime:retained-mux-sample:v1\n"), payload]),
      privateKey,
    ),
  };
}

describe("measured capture producer", () => {
  it("derives first sample time in the chapter clock for the exact stopped object", () => {
    const result = bindMeasuredCapture(output, signedReceipt(evidence), recorder.publicKey);
    expect(result).toEqual({
      sourceVersion: identity.sourceVersion,
      manifest: {
        schemaVersion: 1,
        environment: "test",
        familyId: identity.familyId,
        callId: identity.callId,
        chapterId: identity.chapterId,
        recordingId: identity.recordingId,
        segmentId: identity.segmentId,
        participantSid: identity.participantSid,
        trackSid: identity.trackSid,
        egressId: identity.egressId,
        role: identity.role,
        source: identity.source,
        generation: identity.generation,
        transportAttempt: identity.transportAttempt,
        authorityVersion: identity.authorityVersion,
        objectKey: identity.objectKey,
        firstSampleAt: startedAt + 2000,
        expectation: evidence.expectation,
      },
    });
  });

  it("interpolates bounded drift with integer nanoseconds", () => {
    const drifted = {
      ...evidence,
      firstSampleRecorderNs: "6000995000",
      after: { ...evidence.after, chapterEpochNs: (chapterNs + 4_000_300_000n).toString() },
    };
    expect(
      bindMeasuredCapture(output, signedReceipt(drifted), recorder.publicKey)?.manifest
        .firstSampleAt,
    ).toBe(startedAt + 2001);
  });

  it.each([
    ["wrong track", { trackSid: "TR_other" }],
    ["same-prefix different output", { objectKey: output.objectKey.replace("exact", "different") }],
    ["wrong requested output", { outputPath: output.outputPath.replace("exact", "other") }],
    ["replacement version", { sourceVersion: "replacement" }],
    ["replacement with same key and size", { sha256: "b".repeat(64) }],
    ["different room", { roomSid: "RM_other" }],
    ["different egress", { egressId: "EG_other" }],
    ["different generation", { generation: 3 }],
    ["new authority", { authorityVersion: 4 }],
    ["new attempt", { transportAttempt: 2 }],
    ["different clock", { recordingStartedAt: startedAt - 1 }],
    ["different publisher", { participantSid: "PA_other" }],
    ["unsupported track source", { source: "screenShare" }],
    ["unversioned output", { sourceVersion: "null" }],
  ])("rejects %s", (_label, patch) => {
    expect(
      bindMeasuredCapture({ ...output, ...patch }, signedReceipt(evidence), recorder.publicKey),
    ).toBeNull();
  });

  it.each([
    ["malformed clock integer", { firstSampleRecorderNs: "invalid" }],
    ["sample beyond calibration", { firstSampleRecorderNs: "9000000000" }],
    ["sample with uncertainty before recording", { firstSampleRecorderNs: "4000000000" }],
    [
      "clock drift beyond bound",
      { after: { ...evidence.after, chapterEpochNs: (chapterNs + 4_000_500_000n).toString() } },
    ],
    ["excessive clock uncertainty", { maxClockErrorNs: 5_000_001 }],
    ["sidecar start", { measurement: "sidecar" }],
    ["egress start", { measurement: "egress-start" }],
    ["file start", { measurement: "file-start" }],
    ["packet arrival", { measurement: "arrival" }],
    ["direct upload", { sourceFinality: "direct-s3" }],
    ["runtime without media time", { firstSampleRecorderNs: undefined }],
  ])("rejects %s as timing evidence", (_label, patch) => {
    expect(
      bindMeasuredCapture(output, signedReceipt({ ...evidence, ...patch }), recorder.publicKey),
    ).toBeNull();
  });

  it("rejects tampering and a receipt signed by a different recorder", () => {
    const receipt = signedReceipt(evidence);
    receipt.payload[20] = (receipt.payload[20] ?? 0) ^ 1;
    expect(bindMeasuredCapture(output, receipt, recorder.publicKey)).toBeNull();
    expect(
      bindMeasuredCapture(
        output,
        signedReceipt(evidence, unrelated.privateKey),
        recorder.publicKey,
      ),
    ).toBeNull();
  });
});

describe("authenticated measured capture handoff", () => {
  const attemptId = "7fd87c66-72f3-4b6c-9db3-e190e9dfddd7";
  const secrets = { producer: "4a".repeat(32), evidence: "5b".repeat(32), worker: "6c".repeat(32) };
  const destinationVersion = "immutable-gateway-version-v1";

  afterEach(() => vi.unstubAllEnvs());

  async function withGateway(run: (fixture: ReturnType<typeof createFixture>) => Promise<void>) {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("NODE_ENV", "test");
    const directory = mkdtempSync(join(tmpdir(), "storytime-capture-producer-"));
    try {
      const fixture = createFixture(join(directory, "capture.sqlite"));
      try {
        await run(fixture);
      } finally {
        fixture.store.close();
      }
    } finally {
      rmSync(directory, { recursive: true });
    }
  }

  function createFixture(path: string) {
    const bucketId = "synthetic-producer-bucket";
    CaptureGatewayStore.provision(path, bucketId);
    const store = CaptureGatewayStore.open(path, bucketId);
    const putIfAbsent = vi.fn(async (write: { key: string }, body: Uint8Array) => {
      expect(write.key).toBe(capturePhysicalKey(output.objectKey));
      expect(store.byKey(output.objectKey)).toMatchObject({ state: "pending", attemptId });
      expect(body).toEqual(bytes);
      return {
        outcome: "committed" as const,
        object: {
          key: write.key,
          version: destinationVersion,
          etag: "synthetic-etag",
          sha256,
          byteLength: sizeBytes,
        },
      };
    });
    const never = vi.fn(async () => {
      throw new Error("unexpected_bucket_operation");
    });
    const authorize = vi.fn(async () => true);
    // Dispatch can be days after measurement. Authorization decides whether it is still valid.
    const lateDelivery = startedAt + 3 * 86_400_000;
    const gateway = createCaptureGateway({
      store,
      bucket: {
        namespace: captureGatewayNamespace,
        bucketId,
        head: never,
        putIfAbsent,
        openVersion: never,
        deleteVersion: never,
        verifyTerminalWrite: never,
      },
      secrets,
      authorize,
      now: () => lateDelivery,
    });
    const send = vi.fn<typeof fetch>((target, init) => gateway(new Request(target, init)));
    const options = {
      origin: "https://capture.example.invalid",
      secret: secrets.producer,
      recorderPublicKey: recorder.publicKey,
      send,
      now: () => lateDelivery,
    };
    const input = {
      attemptId,
      output,
      receipt: signedReceipt(evidence),
      bytes,
      signal: new AbortController().signal,
    };
    return { authorize, input, options, putIfAbsent, send, store };
  }

  it("delivers a late still-authorized certificate and dispatches immutable storage once", async () => {
    await withGateway(async ({ input, options, putIfAbsent, store }) => {
      await expect(publishMeasuredCapture(input, options)).resolves.toEqual({
        status: "stored",
        version: destinationVersion,
      });
      await expect(publishMeasuredCapture(input, options)).resolves.toEqual({
        status: "duplicate",
      });
      expect(putIfAbsent).toHaveBeenCalledTimes(1);
      expect(store.byKey(output.objectKey)).toMatchObject({
        state: "stored",
        attemptId,
        version: destinationVersion,
        manifest: { firstSampleAt: startedAt + 2000, generation: identity.generation },
      });
    });
  });

  it("refuses late delivery after authority is lost", async () => {
    await withGateway(async ({ authorize, input, options, putIfAbsent, store }) => {
      authorize.mockResolvedValue(false);
      await expect(publishMeasuredCapture(input, options)).resolves.toEqual({
        status: "lease_lost",
      });
      expect(putIfAbsent).not.toHaveBeenCalled();
      expect(store.byKey(output.objectKey)).toBeNull();
    });
  });

  it("checks bytes before dispatch and rejects the worker credential for producer writes", async () => {
    await withGateway(async ({ input, options, send, putIfAbsent }) => {
      await expect(
        publishMeasuredCapture({ ...input, bytes: new Uint8Array(sizeBytes) }, options),
      ).resolves.toEqual({ status: "invalid_evidence" });
      expect(send).not.toHaveBeenCalled();
      await expect(
        publishMeasuredCapture(input, { ...options, secret: secrets.worker }),
      ).resolves.toEqual({ status: "unavailable" });
      expect(send).toHaveBeenCalledTimes(1);
      expect(putIfAbsent).not.toHaveBeenCalled();
    });
  });

  it("never accepts an unsigned success and leaves production closed", async () => {
    await withGateway(async ({ input, options, send, putIfAbsent }) => {
      send.mockResolvedValue(
        new Response(null, { status: 204, headers: { "x-capture-result": "e30" } }),
      );
      await expect(publishMeasuredCapture(input, options)).resolves.toEqual({
        status: "unavailable",
      });
      vi.stubEnv("NODE_ENV", "production");
      await expect(publishMeasuredCapture(input, options)).resolves.toEqual({
        status: "unavailable",
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(putIfAbsent).not.toHaveBeenCalled();
    });
  });

  it("rejects a previous signed response replayed for a new request", async () => {
    await withGateway(async ({ input, options, putIfAbsent, send }) => {
      const originalSend = send.getMockImplementation();
      let savedResponse: Response | undefined;
      send.mockImplementationOnce(async (target, init) => {
        if (!originalSend) throw new Error("missing_gateway_handler");
        savedResponse = await originalSend(target, init);
        return savedResponse.clone();
      });
      await expect(publishMeasuredCapture(input, options)).resolves.toEqual({
        status: "stored",
        version: destinationVersion,
      });
      if (!savedResponse) throw new Error("missing_gateway_response");
      send.mockResolvedValueOnce(savedResponse);
      await expect(publishMeasuredCapture(input, options)).resolves.toEqual({
        status: "unavailable",
      });
      expect(putIfAbsent).toHaveBeenCalledTimes(1);
    });
  });
});
