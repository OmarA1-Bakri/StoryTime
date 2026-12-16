import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterTurnSeal } from "../../../../../packages/validators/src/chapterTurnProcessing";
import { createHostedSubmittedTurnSource } from "./HostedSubmittedTurnSource";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const producerPublicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const endpoint = "https://sandbox.invalid/v1/submitted-turn";
const token = "test-only-turn-resolver-credential";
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
    segmentId: "segment",
    speaker: "remote",
    participantSid: "PA_remote",
    trackSid: "TR_mic",
  },
  startMs: 130,
  endMs: 155,
};

const firstSampleAtNs = 100_062_500;
const sampleRate = 16_000;
const sourceSampleCount = 1_600;
// First sample is one sample period past 100 ms. The sealed interval starts at sample 479.
const startSample = 479;
const endSample = 879;
const source = Buffer.alloc(sourceSampleCount * 2);
for (let sample = 0; sample < sourceSampleCount; sample += 1) {
  source.writeInt16LE(sample - 800, sample * 2);
}

function makeWav(pcm: Buffer) {
  const wav = Buffer.alloc(44 + pcm.length);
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
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

const exactWav = makeWav(source.subarray(startSample * 2, endSample * 2));

function proofFor(requestId: string, wav: Buffer = exactWav) {
  return {
    version: 1,
    requestId,
    seal,
    source: "microphone",
    clock: {
      timeline: "recording-relative",
      continuity: "exact_contiguous",
      firstSampleAtNs,
      sourceSampleCount,
      sampleRate,
    },
    startSample,
    endSample,
    sha256: createHash("sha256").update(wav).digest("hex"),
  };
}

type Proof = ReturnType<typeof proofFor>;

function signedResponse(proof: unknown, body: BodyInit = new Uint8Array(exactWav)) {
  const encoded = Buffer.from(JSON.stringify(proof)).toString("base64url");
  const signature = sign(
    null,
    Buffer.from(`storytime:submitted-turn-source:v1\n${encoded}`, "ascii"),
    privateKey,
  );
  return new Response(body, {
    headers: {
      "content-type": "audio/wav",
      "x-storytime-turn-proof": encoded,
      "x-storytime-turn-signature": signature.toString("base64url"),
    },
  });
}

function fixture(respond = (proof: Proof) => signedResponse(proof)) {
  const fetchRequest = vi.fn<typeof fetch>(async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("missing request");
    const { requestId } = JSON.parse(init.body) as { requestId: string };
    return respond(proofFor(requestId));
  });
  const resolve = createHostedSubmittedTurnSource({
    environment: "test",
    endpoint,
    token,
    producerPublicKeyPem,
    fetchRequest,
  });
  return { resolve, fetchRequest };
}

const activeSignal = () => new AbortController().signal;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

describe("hosted submitted turn source", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("APP_ENV", "test");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("delivers exactly the signed source samples after checking current authority twice", async () => {
    const { resolve, fetchRequest } = fixture();
    const lifetime = new AbortController();
    const reader = await resolve(seal, lifetime.signal);
    const authorize = vi.fn(async () => seal);
    if (!reader) throw new Error("missing reader");
    const result = await reader.read({ seal, authorize, signal: activeSignal() });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error(result.code);
    expect(result).toMatchObject({ sampleRate, sampleCount: 400, durationMs: 25 });
    expect(result.wav).toEqual(exactWav);
    expect(result.wav.readInt16LE(44)).toBe(startSample - 800);
    expect(result.wav.readInt16LE(result.wav.length - 2)).toBe(endSample - 1 - 800);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(fetchRequest).toHaveBeenCalledTimes(1);
    expect(fetchRequest).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({
        redirect: "error",
        cache: "no-store",
        method: "POST",
        headers: expect.objectContaining({ authorization: `Bearer ${token}` }),
      }),
    );
    const body = fetchRequest.mock.calls[0]?.[1]?.body;
    expect(JSON.parse(String(body))).toEqual({ version: 1, requestId: expect.any(String), seal });
    await expect(reader.read({ seal, authorize, signal: activeSignal() })).resolves.toMatchObject({
      status: "failed",
      code: "source_unavailable",
    });
    lifetime.abort();
    expect(result.wav.every((byte) => byte === 0)).toBe(true);
  });

  it.each([
    [
      "wrong participant",
      (p: Proof) => ({
        ...p,
        seal: { ...seal, track: { ...seal.track, participantSid: "PA_other" } },
      }),
    ],
    [
      "wrong track",
      (p: Proof) => ({ ...p, seal: { ...seal, track: { ...seal.track, trackSid: "TR_other" } } }),
    ],
    [
      "wrong segment",
      (p: Proof) => ({ ...p, seal: { ...seal, track: { ...seal.track, segmentId: "other" } } }),
    ],
    [
      "wrong recording",
      (p: Proof) => ({ ...p, seal: { ...seal, track: { ...seal.track, recordingId: "other" } } }),
    ],
    ["other sealed interval", (p: Proof) => ({ ...p, seal: { ...seal, startMs: 131 } })],
    [
      "media received on an arrival clock",
      (p: Proof) => ({ ...p, clock: { ...p.clock, timeline: "arrival" } }),
    ],
    [
      "shifted sample-zero",
      (p: Proof) => ({ ...p, clock: { ...p.clock, firstSampleAtNs: firstSampleAtNs + 1 } }),
    ],
    ["discontinuous samples", (p: Proof) => ({ ...p, clock: { ...p.clock, continuity: "gap" } })],
    [
      "sample interval outside the source",
      (p: Proof) => ({ ...p, clock: { ...p.clock, sourceSampleCount: endSample - 1 } }),
    ],
    ["sample interval off by one", (p: Proof) => ({ ...p, startSample: startSample - 1 })],
    [
      "replayed signed request",
      (p: Proof) => ({ ...p, requestId: "00000000-0000-4444-8444-000000000000" }),
    ],
    ["lobby audio", (p: Proof) => ({ ...p, source: "lobby" })],
    ["extra fields", (p: Proof) => ({ ...p, originUrl: "https://unused.invalid" })],
    [
      "malformed sample count",
      (p: Proof) => ({ ...p, clock: { ...p.clock, sourceSampleCount: "1600" } }),
    ],
  ] as const)("rejects a signed proof with %s", async (_name, change) => {
    const { resolve } = fixture((proof) => signedResponse(change(proof)));
    const reader = await resolve(seal, activeSignal());
    const authorize = vi.fn(async () => seal);
    await expect(reader?.read({ seal, authorize, signal: activeSignal() })).resolves.toEqual({
      status: "failed",
      code: "source_verification_failed",
    });
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it.each([
    "unproved",
    "unauthentic",
    "outside interval",
    "bad WAV",
    "changed bytes",
    "short body",
  ])("rejects %s audio", async (reason) => {
    const { resolve } = fixture((proof) => {
      if (reason === "unproved") return new Response(new Uint8Array(exactWav));
      if (reason === "unauthentic") {
        const response = signedResponse(proof);
        response.headers.set("x-storytime-turn-signature", "A".repeat(86));
        return response;
      }
      if (reason === "outside interval") {
        const wav = makeWav(source);
        return signedResponse(proofFor(proof.requestId, wav), new Uint8Array(wav));
      }
      if (reason === "bad WAV") {
        const wav = Buffer.from(exactWav);
        wav.writeUInt16LE(2, 22);
        return signedResponse(proofFor(proof.requestId, wav), new Uint8Array(wav));
      }
      if (reason === "short body") {
        return signedResponse(proof, new Uint8Array(exactWav.subarray(0, -2)));
      }
      const wav = Buffer.from(exactWav);
      wav.writeInt16LE(40, 44);
      return signedResponse(proof, new Uint8Array(wav));
    });
    const reader = await resolve(seal, activeSignal());
    await expect(
      reader?.read({ seal, authorize: async () => seal, signal: activeSignal() }),
    ).resolves.toEqual({ status: "failed", code: "source_verification_failed" });
  });

  it.each(["baton version", "authority revision", "revoked", "unavailable"])(
    "fails before fetching for a stale or unavailable claim (%s)",
    async (reason) => {
      const { resolve, fetchRequest } = fixture();
      const reader = await resolve(seal, activeSignal());
      async function authorize() {
        if (reason === "baton version") return { ...seal, sealedBatonVersion: 7 };
        if (reason === "authority revision") return { ...seal, authorityRevision: 3 };
        if (reason === "revoked") return null;
        throw new Error("control plane unavailable");
      }
      await expect(reader?.read({ seal, authorize, signal: activeSignal() })).resolves.toEqual({
        status: "failed",
        code: "authority_denied",
      });
      expect(fetchRequest).not.toHaveBeenCalled();
    },
  );

  it("denies a fully verified clip when authority is revoked while it is fetched", async () => {
    const { resolve, fetchRequest } = fixture();
    const authorize = vi
      .fn(async () => seal as ChapterTurnSeal | null)
      .mockResolvedValueOnce(seal)
      .mockResolvedValueOnce(null);
    const reader = await resolve(seal, activeSignal());
    await expect(reader?.read({ seal, authorize, signal: activeSignal() })).resolves.toEqual({
      status: "failed",
      code: "authority_denied",
    });
    expect(fetchRequest).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it.each(["reader", "lease"])("cancels a stalled body when the %s aborts", async (owner) => {
    const started = deferred<void>();
    const cancel = vi.fn();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array(exactWav.subarray(0, 44)));
        } else {
          started.resolve();
          return new Promise<void>(() => {});
        }
      },
      cancel,
    });
    const { resolve } = fixture((proof) => signedResponse(proof, body));
    const lease = new AbortController();
    const read = new AbortController();
    const reader = await resolve(seal, lease.signal);
    const result = reader?.read({ seal, authorize: async () => seal, signal: read.signal });
    await started.promise;
    (owner === "reader" ? read : lease).abort();
    await expect(result).resolves.toEqual({ status: "failed", code: "cancelled" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects concurrent duplicate reads while the first authorization is pending", async () => {
    const { resolve, fetchRequest } = fixture();
    const reader = await resolve(seal, activeSignal());
    if (!reader) throw new Error("missing reader");
    const authorization = deferred<ChapterTurnSeal | null>();
    const input = { seal, authorize: () => authorization.promise, signal: activeSignal() };
    const first = reader.read(input);
    await expect(reader.read(input)).resolves.toEqual({
      status: "failed",
      code: "source_unavailable",
    });
    authorization.resolve(null);
    await expect(first).resolves.toEqual({ status: "failed", code: "authority_denied" });
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it("rejects malformed seals, cross-environment seals and production configuration before fetch", async () => {
    const { resolve, fetchRequest } = fixture();
    await expect(resolve({ ...seal, endMs: seal.startMs }, activeSignal())).resolves.toBeNull();
    await expect(
      resolve({ ...seal, track: { ...seal.track, environment: "development" } }, activeSignal()),
    ).resolves.toBeNull();
    vi.stubEnv("NODE_ENV", "production");
    await expect(resolve(seal, activeSignal())).resolves.toBeNull();
    expect(fixture).toThrow("hosted_turn_source_unavailable");
    expect(fetchRequest).not.toHaveBeenCalled();
  });
});
