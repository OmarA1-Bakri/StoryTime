import { createHash, sign, timingSafeEqual, type KeyObject } from "node:crypto";
import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  chapterTurnProcessingResponses,
  type ChapterTurnSeal,
} from "../../packages/validators/src/chapterTurnProcessing";

const seal = chapterTurnProcessingResponses.claim.shape.job.unwrap().innerType().shape.seal;
const requestSchema = z
  .object({ version: z.literal(1), requestId: z.string().uuid(), seal })
  .strict();
const index = z.number().int().safe().nonnegative();
const grantSchema = z
  .object({
    kind: z.literal("chapter-microphone"),
    observationId: z.string().uuid(),
    track: seal.innerType().shape.track,
    firstSampleAtNs: index,
    sampleRate: z.number().int().min(8_000).max(48_000),
    expiresAt: index.positive(),
  })
  .strict();

const path = "/v1/submitted-turn";
const requestLimit = 4_096;
const requestTimeoutMs = 2_000;
const maxGrantMs = 90_000;
const retainedSeconds = 60;
const maxObservations = 8;
const maxPendingRequests = 8;
const maxResponsesPerObservation = 1_024;
const wavHeaderBytes = 44;
const signatureContext = "storytime:submitted-turn-source:v1\n";

type Options = {
  environment: ChapterTurnSeal["track"]["environment"];
  workerToken: string;
  signingKey: KeyObject;
  // Verify trusted observer evidence against current chapter authority and claim its grant once.
  claimObservation: (evidence: unknown, signal: AbortSignal) => Promise<unknown>;
  // Read current authority independently of the caller's seal.
  readCurrentSeal: (turnId: string, observationId: string, signal: AbortSignal) => Promise<unknown>;
  now?: () => number;
};

type Observation = {
  grant: z.infer<typeof grantSchema>;
  pcm: Buffer;
  sampleCount: number;
  responses: Set<string>;
  signal: AbortSignal;
  retire: () => void;
};

function slot(track: ChapterTurnSeal["track"]) {
  return JSON.stringify([track.callId, track.chapterId, track.speaker]);
}

function response(status: number) {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

async function readRequest(request: Request, signal: AbortSignal): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const listener = addAbortListener(signal, () => void reader.cancel().catch(() => undefined));
  const bytes = new Uint8Array(requestLimit);
  let length = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done)
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
        );
      if (length + value.length > requestLimit) return null;
      bytes.set(value, length);
      length += value.length;
    }
  } finally {
    listener[Symbol.dispose]();
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function sampleAt(offsetMs: number, grant: Observation["grant"]) {
  const numerator =
    (BigInt(offsetMs) * 1_000_000n - BigInt(grant.firstSampleAtNs)) * BigInt(grant.sampleRate);
  if (numerator < 0n || numerator % 1_000_000_000n !== 0n) return null;
  const sample = Number(numerator / 1_000_000_000n);
  return Number.isSafeInteger(sample) ? sample : null;
}

function signedClip(
  request: z.infer<typeof requestSchema>,
  observation: Observation,
  signingKey: KeyObject,
) {
  const { grant, pcm, sampleCount } = observation;
  const { sampleRate, firstSampleAtNs } = grant;
  const startSample = sampleAt(request.seal.startMs, grant);
  const endSample = sampleAt(request.seal.endMs, grant);
  if (
    startSample === null ||
    endSample === null ||
    startSample < sampleCount - pcm.length / 2 ||
    endSample > sampleCount ||
    endSample <= startSample
  ) {
    return response(404);
  }
  const dataBytes = (endSample - startSample) * 2;
  const wav = Buffer.alloc(wavHeaderBytes + dataBytes);
  try {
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
    wav.writeUInt32LE(dataBytes, 40);
    const startByte = (startSample * 2) % pcm.length;
    const beforeWrap = Math.min(dataBytes, pcm.length - startByte);
    pcm.copy(wav, wavHeaderBytes, startByte, startByte + beforeWrap);
    pcm.copy(wav, wavHeaderBytes + beforeWrap, 0, dataBytes - beforeWrap);

    const proof = Buffer.from(
      JSON.stringify({
        ...request,
        source: "microphone",
        clock: {
          timeline: "recording-relative",
          continuity: "exact_contiguous",
          firstSampleAtNs,
          sourceSampleCount: sampleCount,
          sampleRate,
        },
        startSample,
        endSample,
        sha256: createHash("sha256").update(wav).digest("hex"),
      }),
    ).toString("base64url");
    if (proof.length > 4096) return response(404);
    const signature = sign(null, Buffer.from(signatureContext + proof, "ascii"), signingKey);
    observation.responses.add(request.requestId);
    return new Response(wav, {
      headers: {
        "cache-control": "no-store",
        "content-type": "audio/wav",
        "x-storytime-turn-proof": proof,
        "x-storytime-turn-signature": signature.toString("base64url"),
      },
    });
  } finally {
    // The Response constructor copies the exact clip. This buffer is no longer needed.
    wav.fill(0);
  }
}

export function createTurnProducer({
  environment,
  workerToken,
  signingKey,
  claimObservation,
  readCurrentSeal,
  now = Date.now,
}: Options) {
  let closed = false;
  const enabled = () =>
    !closed &&
    (environment === "development" || environment === "test") &&
    process.env.NODE_ENV === environment &&
    process.env.APP_ENV === environment;
  if (
    !enabled() ||
    !/^[A-Za-z0-9._~+/-]{32,512}={0,2}$/.test(workerToken) ||
    signingKey.type !== "private" ||
    signingKey.asymmetricKeyType !== "ed25519"
  ) {
    throw new Error("turn_producer_unavailable");
  }

  const auth = Buffer.from(`Bearer ${workerToken}`);
  const active = new Map<string, Observation>();
  const shutdown = new AbortController();
  let opening = false;
  let pending = 0;

  function current(key: string, observation: Observation) {
    if (!enabled() || now() >= observation.grant.expiresAt) observation.retire();
    return active.get(key) === observation;
  }

  async function openObservation(evidence: unknown, lifetime: AbortSignal) {
    if (!enabled() || lifetime.aborted || opening) return null;
    opening = true;
    try {
      const signal = AbortSignal.any([
        lifetime,
        shutdown.signal,
        AbortSignal.timeout(requestTimeoutMs),
      ]);
      const parsed = grantSchema.safeParse(await claimObservation(evidence, signal));
      if (signal.aborted || !enabled() || !parsed.success) return null;
      const grant = parsed.data;
      const ttl = grant.expiresAt - now();
      if (grant.track.environment !== environment || ttl <= 0 || ttl > maxGrantMs) return null;
      const key = slot(grant.track);
      const previous = active.get(key);
      if (previous?.grant.observationId === grant.observationId) return null;
      if (!previous && active.size >= maxObservations) return null;
      previous?.retire();

      const revoked = new AbortController();
      const observation: Observation = {
        grant,
        pcm: Buffer.alloc(grant.sampleRate * retainedSeconds * 2),
        sampleCount: 0,
        responses: new Set(),
        signal: revoked.signal,
        retire() {
          if (active.get(key) !== observation) return;
          active.delete(key);
          clearTimeout(timer);
          listener[Symbol.dispose]();
          observation.pcm.fill(0);
          observation.responses.clear();
          revoked.abort();
        },
      };
      const timer = setTimeout(observation.retire, ttl);
      timer.unref();
      const listener = addAbortListener(lifetime, observation.retire);
      active.set(key, observation);

      return {
        close: observation.retire,
        append(firstSample: number, pcm16le: Uint8Array) {
          if (!current(key, observation)) return false;
          const byteCount = pcm16le.byteLength;
          const nextSample = firstSample + byteCount / 2;
          if (
            firstSample !== observation.sampleCount ||
            byteCount === 0 ||
            byteCount % 2 !== 0 ||
            byteCount > grant.sampleRate * 2 ||
            !Number.isSafeInteger(nextSample * 2)
          ) {
            observation.retire();
            return false;
          }
          const startByte = (firstSample * 2) % observation.pcm.length;
          const beforeWrap = Math.min(byteCount, observation.pcm.length - startByte);
          observation.pcm.set(pcm16le.subarray(0, beforeWrap), startByte);
          observation.pcm.set(pcm16le.subarray(beforeWrap), 0);
          observation.sampleCount = nextSample;
          return true;
        },
      };
    } catch {
      return null;
    } finally {
      opening = false;
    }
  }

  return {
    openObservation,
    close() {
      closed = true;
      shutdown.abort();
      for (const observation of active.values()) observation.retire();
      auth.fill(0);
    },
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (!enabled() || url.protocol !== "https:" || url.pathname !== path || url.search) {
        return response(404);
      }
      if (request.method !== "POST") return response(405);
      const credential = Buffer.from(request.headers.get("authorization") ?? "");
      const authenticated = credential.length === auth.length && timingSafeEqual(credential, auth);
      credential.fill(0);
      if (!authenticated) return response(401);
      if (
        request.headers.get("content-type") !== "application/json" ||
        request.headers.has("content-encoding")
      ) {
        return response(415);
      }
      if (pending >= maxPendingRequests) return response(503);
      pending += 1;
      const signal = AbortSignal.any([
        request.signal,
        shutdown.signal,
        AbortSignal.timeout(requestTimeoutMs),
      ]);
      try {
        const parsed = requestSchema.safeParse(await readRequest(request, signal));
        if (!parsed.success) return response(400);
        const input = parsed.data;
        const key = slot(input.seal.track);
        const observation = active.get(key);
        if (
          !observation ||
          !current(key, observation) ||
          !isDeepStrictEqual(observation.grant.track, input.seal.track)
        ) {
          return response(404);
        }
        const authoritySignal = AbortSignal.any([signal, observation.signal]);
        const authorized = seal.safeParse(
          await readCurrentSeal(
            input.seal.turnId,
            observation.grant.observationId,
            authoritySignal,
          ),
        );
        if (
          authoritySignal.aborted ||
          !current(key, observation) ||
          !authorized.success ||
          !isDeepStrictEqual(authorized.data, input.seal) ||
          observation.responses.has(input.requestId) ||
          observation.responses.size >= maxResponsesPerObservation
        ) {
          return response(404);
        }
        return signedClip(input, observation, signingKey);
      } catch {
        return response(400);
      } finally {
        pending -= 1;
      }
    },
  };
}
