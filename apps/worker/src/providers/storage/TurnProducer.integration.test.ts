import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTurnProducer } from "../../../../../infra/turn-producer/producer";
import type { ChapterTurnSeal } from "../../../../../packages/validators/src/chapterTurnProcessing";
import { createHostedSubmittedTurnSource } from "./HostedSubmittedTurnSource";

const endpoint = "https://isolated.invalid/v1/submitted-turn";
const sampleRate = 16_000;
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
    participantSid: "PA_first",
    trackSid: "TR_first",
  },
  startMs: 130,
  endMs: 155,
};

function samples(count: number, seed: number) {
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i += 1) pcm.writeInt16LE(seed + i, i * 2);
  return pcm;
}

const cleanup: Array<() => void> = [];

function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const workerToken = randomBytes(32).toString("base64url");
  const lifetime = new AbortController();
  const authority = new Map<string, ChapterTurnSeal>();
  const grants = new Map<unknown, unknown>();
  let now = 1_000;
  const claimObservation = vi.fn(async (evidence: unknown) => {
    const grant = grants.get(evidence);
    grants.delete(evidence);
    return grant;
  });
  const readCurrentSeal = vi.fn(async (turnId: string, observationId: string) => {
    const current = authority.get(observationId);
    return current?.turnId === turnId ? current : undefined;
  });
  const options = {
    environment: "test" as const,
    workerToken,
    signingKey: privateKey,
    claimObservation,
    readCurrentSeal,
    now: () => now,
  };
  const producer = createTurnProducer(options);
  cleanup.push(producer.close);
  const fetchRequest: typeof fetch = (url, init) => producer.fetch(new Request(url, init));
  const fetchSpy = vi.fn(fetchRequest);
  const resolve = createHostedSubmittedTurnSource({
    environment: "test",
    endpoint,
    token: workerToken,
    producerPublicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    fetchRequest: fetchSpy,
  });

  return {
    options,
    producer,
    authority,
    fetchSpy,
    lifetime,
    advance(ms: number) {
      now += ms;
    },
    async open(
      current: ChapterTurnSeal = seal,
      overrides: Record<string, unknown> = {},
      signal: AbortSignal = lifetime.signal,
    ) {
      const observationId = randomUUID();
      const evidence = Symbol("trusted test observation");
      grants.set(evidence, {
        kind: "chapter-microphone",
        observationId,
        track: current.track,
        sampleRate,
        firstSampleAtNs: 100_062_500,
        expiresAt: now + 10_000,
        ...overrides,
      });
      authority.set(observationId, current);
      const observer = await producer.openObservation(evidence, signal);
      return { observer, observationId, evidence };
    },
    async read(requested: ChapterTurnSeal = seal) {
      const signal = new AbortController().signal;
      const source = await resolve(requested, signal);
      if (!source) throw new Error("resolver rejected test seal");
      cleanup.push(source.dispose);
      return source.read({ seal: requested, authorize: async () => requested, signal });
    },
    post(body: unknown, token = workerToken) {
      return fetchRequest(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    },
  };
}

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("APP_ENV", "test");
});

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("isolated submitted-turn producer", () => {
  it("signs exactly the sealed PCM across consecutive observations without boundary leakage", async () => {
    const f = fixture();
    const { observer } = await f.open();
    const pcm = samples(1_200, -1_000);
    expect(observer?.append(0, pcm.subarray(0, 1_200))).toBe(true);
    expect(observer?.append(600, pcm.subarray(1_200))).toBe(true);
    const expected = Buffer.from(pcm.subarray(479 * 2, 879 * 2));
    pcm.fill(0);
    const result = await f.read();
    expect(result).toMatchObject({ status: "ready", sampleCount: 400, sampleRate, durationMs: 25 });
    if (result.status !== "ready") throw new Error("missing clip");
    expect(result.wav.subarray(44)).toEqual(expected);
    expect(result.wav.length).toBe(44 + expected.length);
    expect(f.fetchSpy).toHaveBeenCalledOnce();
  });

  it("denies the old SID after reconnect and clips the new microphone at its own sample zero", async () => {
    const f = fixture();
    const old = await f.open();
    expect(old.observer?.append(0, samples(1_000, 5_000))).toBe(true);
    const next = {
      ...seal,
      authorityRevision: 5,
      track: { ...seal.track, participantSid: "PA_next", trackSid: "TR_next", segmentId: "next" },
    };
    const active = await f.open(next, { firstSampleAtNs: 120_000_000 });
    expect(old.observer?.append(1_000, samples(20, 0))).toBe(false);
    const pcm = samples(700, -3_000);
    expect(active.observer?.append(0, pcm)).toBe(true);
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
    const result = await f.read(next);
    if (result.status !== "ready") throw new Error("missing reconnected clip");
    expect(result.wav.subarray(44)).toEqual(pcm.subarray(160 * 2, 560 * 2));
  });

  it.each([
    ["gap", 501],
    ["duplicate", 0],
  ])("retires the observation on a %s and denies previous coverage", async (_case, offset) => {
    const f = fixture();
    const { observer, evidence } = await f.open();
    expect(observer?.append(0, samples(500, -1_000))).toBe(true);
    expect(observer?.append(offset, samples(500, 0))).toBe(false);
    expect(observer?.append(500, samples(500, 0))).toBe(false);
    expect(await f.producer.openObservation(evidence, f.lifetime.signal)).toBeNull();
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
  });

  it("denies incomplete coverage and refuses a fractional sample boundary", async () => {
    const f = fixture();
    const first = await f.open();
    expect(first.observer?.append(0, samples(878, 0))).toBe(true);
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
    const fractional = await f.open(seal, { firstSampleAtNs: 100_062_501 });
    expect(fractional.observer?.append(0, samples(1_000, 0))).toBe(true);
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
  });

  it("expires idle grants and refuses already expired grants", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fixture();
    const expired = await f.open(seal, { expiresAt: 1_000 });
    expect(expired.observer).toBeNull();
    const live = await f.open(seal, { expiresAt: 1_100 });
    expect(live.observer?.append(0, samples(1_000, 0))).toBe(true);
    // Keep the injected clock fixed so only the idle expiry timer can retire the source.
    await vi.advanceTimersByTimeAsync(100);
    expect(live.observer?.append(1_000, samples(8, 0))).toBe(false);
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
  });

  it("rejects a grant that expires while producer authority is pending", async () => {
    const f = fixture();
    const { observer } = await f.open();
    expect(observer?.append(0, samples(1_000, 0))).toBe(true);
    f.options.readCurrentSeal.mockImplementationOnce(async () => {
      f.advance(10_000);
      return seal;
    });
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
    expect(observer?.append(1_000, samples(8, 0))).toBe(false);
  });

  it("requires current server authority and denies a different track or stale seal", async () => {
    const f = fixture();
    const { observer, observationId } = await f.open();
    expect(observer?.append(0, samples(1_000, 0))).toBe(true);
    const wrongTrack = { ...seal, track: { ...seal.track, trackSid: "TR_other" } };
    expect(await f.read(wrongTrack)).toEqual({ status: "failed", code: "source_unavailable" });
    expect(f.options.readCurrentSeal).not.toHaveBeenCalled();
    f.authority.set(observationId, { ...seal, authorityRevision: seal.authorityRevision + 1 });
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
    f.authority.delete(observationId);
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
  });

  it("rejects lobby sources and independently unverifiable observers", async () => {
    const f = fixture();
    expect(await f.producer.openObservation({}, f.lifetime.signal)).toBeNull();
    expect((await f.open(seal, { kind: "lobby-microphone" })).observer).toBeNull();
    expect((await f.open(seal, { firstSampleAtNs: undefined })).observer).toBeNull();
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
  });

  it("drops an in-flight request when observation authority is revoked", async () => {
    const f = fixture();
    const { observer } = await f.open();
    expect(observer?.append(0, samples(1_000, 0))).toBe(true);
    f.options.readCurrentSeal.mockImplementationOnce(async () => {
      f.lifetime.abort();
      return seal;
    });
    expect(await f.read()).toEqual({ status: "failed", code: "source_unavailable" });
    expect(observer?.append(1_000, samples(8, 0))).toBe(false);
  });

  it("bounds retained PCM, denies overwritten samples and returns an exact clip across wrap", async () => {
    const f = fixture();
    const atWrap = { ...seal, startMs: 60_099, endMs: 60_102 };
    const { observer, observationId } = await f.open(atWrap, { firstSampleAtNs: 100_000_000 });
    const expiredPcm = samples(sampleRate, 1_000);
    const tail = samples(sampleRate, -7_000);
    const head = samples(100, 25_000);
    for (let second = 0; second < 59; second += 1) {
      expect(observer?.append(second * sampleRate, expiredPcm)).toBe(true);
    }
    expect(observer?.append(59 * sampleRate, tail)).toBe(true);
    expect(observer?.append(60 * sampleRate, head)).toBe(true);
    const result = await f.read(atWrap);
    if (result.status !== "ready") throw new Error("missing clip across buffer wrap");
    expect(result.wav.subarray(44)).toEqual(
      Buffer.concat([tail.subarray(tail.length - 32), head.subarray(0, 64)]),
    );
    const overwritten = { ...seal, startMs: 100, endMs: 105 };
    f.authority.set(observationId, overwritten);
    expect(await f.read(overwritten)).toEqual({ status: "failed", code: "source_unavailable" });
  });

  it("authenticates before consulting authority and denies concurrent duplicate request IDs", async () => {
    const f = fixture();
    const { observer } = await f.open();
    expect(observer?.append(0, samples(1_000, 0))).toBe(true);
    const input = { version: 1, requestId: randomUUID(), seal };
    expect((await f.post(input, "wrong-worker")).status).toBe(401);
    expect((await f.post({ ...input, extra: "x".repeat(4_096) })).status).toBe(400);
    expect(f.options.readCurrentSeal).not.toHaveBeenCalled();
    const replies = await Promise.all([f.post(input), f.post(input)]);
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 404]);
    for (const reply of replies) {
      expect(reply.headers.get("cache-control")).toBe("no-store");
      expect(reply.headers.get("content-type")).toBe(reply.ok ? "audio/wav" : null);
      expect(reply.headers.has("x-storytime-turn-signature")).toBe(reply.ok);
      await reply.body?.cancel();
    }
    expect((await f.post(input)).body).toBeNull();
  });

  it("cannot boot or serve with production environment settings", async () => {
    const f = fixture();
    const { observer } = await f.open();
    expect(observer?.append(0, samples(1_000, 0))).toBe(true);
    vi.stubEnv("APP_ENV", "production");
    expect(() => createTurnProducer(f.options)).toThrow("turn_producer_unavailable");
    expect((await f.post({ version: 1, requestId: randomUUID(), seal })).status).toBe(404);
    expect(observer?.append(1_000, samples(8, 0))).toBe(false);
  });
});
