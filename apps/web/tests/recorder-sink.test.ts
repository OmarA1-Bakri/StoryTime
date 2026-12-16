import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureEnvelope,
  captureEnvelopeHeader,
  captureResultHeader,
  captureSignatureHeader,
  decodeCaptureEnvelope,
  encodeCaptureEnvelope,
  signCaptureResponse,
} from "../../../infra/capture-gateway/protocol";
import { evidenceDomain } from "../../../infra/recorder-sink/evidence";
import { openRecorderSink } from "../../../infra/recorder-sink/sink";

const control = generateKeyPairSync("ed25519");
const source = generateKeyPairSync("ed25519");
const recorder = generateKeyPairSync("ed25519");
const tools = { ffmpeg: "ffmpeg", ffprobe: "ffprobe" };
const attemptId = "305e3be8-85be-430d-9e55-d9321b28461c";
const chapterStart = Date.UTC(2026, 11, 14);
const chapterNs = BigInt(chapterStart) * 1_000_000n;
const recorderStart = 5_000_000_000n;
const secret = "e".repeat(64);
let root: string;

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function evidence(data: unknown, key = control.privateKey) {
  const payload = Buffer.from(JSON.stringify(data));
  return {
    payload,
    signature: sign(null, Buffer.concat([Buffer.from(evidenceDomain), payload]), key),
  };
}

function fixture(kind: "audio" | "video" = "audio") {
  const audio = kind === "audio";
  const trackSource = audio ? "microphone" : "camera";
  const extension = audio ? "wav" : "mp4";
  const prefix = `chapter-egress/v1/test/remote-${trackSource}/${"d".repeat(64)}`;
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
    trackSid: "TR_track",
    egressId: "EG_track",
    role: "remote",
    source: trackSource,
    generation: 3,
    transportAttempt: 1,
    authorityVersion: 2,
    outputPath: `${prefix}-{time}.${extension}`,
    objectKey: `${prefix}-exact.${extension}`,
    recordingStartedAt: chapterStart,
  };
  const rate = audio ? 48_000 : 25;
  const count = audio ? 4800 : 5;
  const trim = audio ? 961 : 2;
  const unitBytes = audio ? 2 : 384;
  const timestamp = (index: number) =>
    recorderStart + (BigInt(index) * 1_000_000_000n) / BigInt(rate);
  // A cutoff between native units exercises upward rounding for the actual retained start.
  const cutoff = timestamp(trim - 1) + 1n;
  const permit = evidence({
    kind: "track-admission",
    identity,
    attemptId,
    clockId: "test-clock",
    retainFromRecorderNs: cutoff.toString(),
    format: audio ? { kind } : { kind, width: 16, height: 16 },
  });
  const binding = { admissionDigest: digest(permit.payload), clockId: "test-clock" };
  const stopData = {
    ...binding,
    kind: "calibrated-track-stop",
    unitCount: count,
    recordingStoppedAt: chapterStart + 3000,
    before: { recorderNs: "4000000000", chapterEpochNs: chapterNs.toString() },
    after: { recorderNs: "6000000000", chapterEpochNs: (chapterNs + 2_000_000_000n).toString() },
    maxClockErrorNs: 200_000,
  };
  const bytes = Buffer.from(
    Array.from({ length: count * unitBytes }, (_, i) => (i * 23 + (i >> 7)) % 256),
  );
  const packet = (index: number, stop: number, patch = {}) => {
    const data = bytes.subarray(index * unitBytes, stop * unitBytes);
    const stamp = evidence(
      {
        ...binding,
        kind: "source-clock-block",
        roomSid: identity.roomSid,
        participantSid: identity.participantSid,
        trackSid: identity.trackSid,
        firstUnit: index,
        recorderNs: timestamp(index).toString(),
        sha256: digest(data),
        ...patch,
      },
      source.privateKey,
    );
    return [stamp, data] as const;
  };
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const headers = new Headers(init?.headers);
    const authorization = headers.get(captureSignatureHeader)!;
    const request = captureEnvelope.parse(
      decodeCaptureEnvelope(headers.get(captureEnvelopeHeader)!),
    );
    expect(request.operation.kind).toBe("put");
    const result = encodeCaptureEnvelope({ status: "stored", version: "fixture-version" });
    return new Response(null, {
      status: 204,
      headers: {
        [captureResultHeader]: result,
        [captureSignatureHeader]: signCaptureResponse(secret, authorization, 204, result),
      },
    });
  });
  const cancellation = new AbortController();
  const options = {
    root,
    permit,
    controlKey: control.publicKey,
    sourceKey: source.publicKey,
    signingKey: recorder.privateKey,
    tools,
    signal: cancellation.signal,
    publisher: { origin: "https://synthetic.invalid", secret, send, now: () => chapterStart },
  };
  return { options, count, trim, unitBytes, rate, bytes, packet, stopData, send, cancellation };
}

const sinks: ReturnType<typeof openRecorderSink>[] = [];

function open(options: Parameters<typeof openRecorderSink>[0]) {
  const sink = openRecorderSink(options);
  sinks.push(sink);
  return sink;
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  root = mkdtempSync(join(tmpdir(), "storytime-recorder-test-"));
});

afterEach(async () => {
  try {
    for (const sink of sinks.splice(0)) expect(await sink.dispose()).toEqual({ absent: true });
    expect(readdirSync(root)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

describe("isolated retained-sample recorder", () => {
  it.each(["audio", "video"] as const)(
    "publishes true first-retained %s units through the measured producer",
    async (kind) => {
      const { options, count, trim, unitBytes, bytes, packet, stopData, send, rate } =
        fixture(kind);
      const sink = open(options);
      const offset = trim + 1;
      sink.append(...packet(0, offset));
      sink.append(...packet(offset, count));
      const processing = sink.finish(evidence(stopData));
      expect(sink.finish(evidence(stopData))).toBe(processing);
      expect(() => sink.append(...packet(0, 1))).toThrow("recorder_fenced");
      expect(await processing).toEqual({ status: "stored", version: "fixture-version" });
      expect(readdirSync(root)).toEqual([]);
      expect(send).toHaveBeenCalledTimes(1);
      const init = send.mock.calls[0]?.[1];
      const headers = new Headers(init?.headers);
      const request = captureEnvelope.parse(
        decodeCaptureEnvelope(headers.get(captureEnvelopeHeader)!),
      );
      expect(request.operation).toMatchObject({
        kind: "put",
        attemptId,
        manifest: {
          trackSid: "TR_track",
          firstSampleAt: chapterStart + 1000 + Math.floor((trim * 1000) / rate),
          expectation: {
            kind,
            codec: kind === "audio" ? "pcm_s16le" : "h264",
            durationMs: Math.ceil(((count - trim) * 1000) / rate),
          },
        },
      });
      const mux = Buffer.from(init?.body as Uint8Array);
      if (request.operation.kind !== "put") throw new Error("unexpected gateway operation");
      expect(digest(mux)).toBe(request.operation.manifest.expectation.sha256);
      if (kind === "audio") {
        expect(digest(mux.subarray(-((count - trim) * unitBytes)))).toBe(
          digest(bytes.subarray(trim * unitBytes)),
        );
      } else {
        const fixturePath = join(root, "published.mp4");
        try {
          writeFileSync(fixturePath, mux, { flag: "wx", mode: 0o600 });
          const decoded = spawnSync(
            tools.ffmpeg,
            [
              "-nostdin",
              "-v",
              "error",
              "-i",
              fixturePath,
              "-pix_fmt",
              "yuv420p",
              "-f",
              "rawvideo",
              "pipe:1",
            ],
            { timeout: 15_000, maxBuffer: 64 * 1024 },
          );
          expect(decoded.status).toBe(0);
          expect(digest(decoded.stdout)).toBe(digest(bytes.subarray(trim * unitBytes)));
        } finally {
          rmSync(fixturePath, { force: true });
        }
      }
    },
    60_000,
  );

  it.each([
    ["changed SID", { trackSid: "TR_republished" }],
    ["changed participant", { participantSid: "PA_other" }],
    ["changed room", { roomSid: "RM_other" }],
    ["different permit", { admissionDigest: "0".repeat(64) }],
    ["different clock", { clockId: "arrival-clock" }],
    ["arrival timestamp", { kind: "packet-arrival" }],
    ["sequence gap", { firstUnit: 2 }],
    ["clock gap", { recorderNs: "5001000000" }],
    ["substituted source bytes", { sha256: "0".repeat(64) }],
  ])("fences and disposes on %s", (_name, patch) => {
    const { options, packet, send } = fixture();
    const sink = open(options);
    sink.append(...packet(0, 1100));
    expect(() => sink.append(...packet(1100, 1200, patch))).toThrow("invalid_source_block");
    expect(() => sink.append(...packet(1100, 1200))).toThrow("recorder_fenced");
    expect(readdirSync(root)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["lifecycle timestamp", { kind: "provider-lifecycle" }],
    ["missing calibration", { after: undefined }],
    [
      "unbracketed sample",
      {
        after: {
          recorderNs: "5000000000",
          chapterEpochNs: (chapterNs + 1_000_000_000n).toString(),
        },
      },
    ],
    [
      "excessive drift",
      {
        after: {
          recorderNs: "6000000000",
          chapterEpochNs: (chapterNs + 2_001_000_000n).toString(),
        },
      },
    ],
    ["capture extends past stop", { recordingStoppedAt: chapterStart + 1040 }],
    ["missing source units", { unitCount: 1 }],
  ])("rejects %s without submitting a receipt", async (_name, patch) => {
    const { options, packet, stopData, send, count } = fixture();
    const sink = open(options);
    sink.append(...packet(0, count));
    expect(await sink.finish(evidence({ ...stopData, ...patch }))).toEqual({
      status: "invalid_evidence",
    });
    expect(readdirSync(root)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects an admission signed with the source key and keeps an exclusive writer", async () => {
    const { options, packet } = fixture();
    expect(() =>
      open({
        ...options,
        permit: evidence(JSON.parse(options.permit.payload.toString()), source.privateKey),
      }),
    ).toThrow("invalid_recorder_evidence");
    expect(readdirSync(root)).toEqual([]);
    const sink = open(options);
    sink.append(...packet(0, 1100));
    expect(() => open(options)).toThrow();
    expect(readdirSync(root)).toHaveLength(1);
    expect(await sink.dispose()).toEqual({ absent: true });
    expect(readdirSync(root)).toEqual([]);
  });

  it("rejects source evidence signed with the control key", () => {
    const { options, packet } = fixture();
    const sink = open(options);
    const [stamp, bytes] = packet(0, 1100);
    expect(() => sink.append(evidence(JSON.parse(stamp.payload.toString())), bytes)).toThrow(
      "invalid_source_block",
    );
    expect(readdirSync(root)).toEqual([]);
  });

  it("disposes on idle authority revocation", async () => {
    const { options, packet, stopData, cancellation, send } = fixture();
    const sink = open(options);
    sink.append(...packet(0, 1100));
    cancellation.abort();
    expect(readdirSync(root)).toEqual([]);
    expect(await sink.finish(evidence(stopData))).toEqual({ status: "unavailable" });
    expect(send).not.toHaveBeenCalled();
  });

  it("fences and removes the spool on cancellation while running a media tool", async () => {
    const { options, packet, stopData, count, cancellation, send } = fixture();
    const sink = open(options);
    sink.append(...packet(0, count));
    const pending = sink.finish(evidence(stopData));
    cancellation.abort();
    expect(await pending).toEqual({ status: "unavailable" });
    expect(await sink.dispose()).toEqual({ absent: true });
    expect(readdirSync(root)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("disposes on failure to execute pinned media tools", async () => {
    const { options, packet, stopData, count, send } = fixture();
    const sink = open({ ...options, tools: { ...tools, ffmpeg: join(root, "missing") } });
    sink.append(...packet(0, count));
    expect(await sink.finish(evidence(stopData))).toEqual({ status: "invalid_evidence" });
    expect(readdirSync(root)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("removes media before sending, fences while sending, and settles revocation", async () => {
    const { options, packet, stopData, count, send, cancellation } = fixture();
    const entered = new Promise<void>((resolve) => {
      send.mockImplementation(
        (_url, init) =>
          new Promise((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("revoked")), {
              once: true,
            });
            resolve();
          }),
      );
    });
    const sink = open(options);
    sink.append(...packet(0, count));
    const pending = sink.finish(evidence(stopData));
    // Race with terminal failure so a failed mux cannot leave the test waiting for an upload.
    expect(await Promise.race([entered.then(() => "entered"), pending])).toBe("entered");
    const [claim] = readdirSync(root);
    if (!claim) throw new Error("missing exclusive spool claim");
    expect(readdirSync(join(root, claim))).toEqual([]);
    expect(() => open(options)).toThrow();
    cancellation.abort();
    expect(await pending).toEqual({ status: "unavailable" });
    expect(readdirSync(root)).toEqual([]);
  }, 60_000);

  it("rejects a stop when every source unit was trimmed", async () => {
    const { options, packet, stopData, send } = fixture();
    const sink = open(options);
    sink.append(...packet(0, 1));
    expect(await sink.finish(evidence({ ...stopData, unitCount: 1 }))).toEqual({
      status: "invalid_evidence",
    });
    expect(readdirSync(root)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("requires test environment before opening a spool", () => {
    vi.stubEnv("APP_ENV", "production");
    expect(() => open(fixture().options)).toThrow("recorder_unavailable");
    expect(readdirSync(root)).toEqual([]);
  });
});
