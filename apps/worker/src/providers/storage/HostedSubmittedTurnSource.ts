import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { z } from "zod";
import {
  chapterTurnProcessingResponses,
  type ChapterTurnSeal,
} from "../../../../../packages/validators/src/chapterTurnProcessing";
import type { ChapterTurnSourceResolver } from "../../jobs/chapterTurnProcessing";

const sealSchema = chapterTurnProcessingResponses.claim.shape.job.unwrap().innerType().shape.seal;
const index = z.number().int().safe().nonnegative();
const proofSchema = z
  .object({
    version: z.literal(1),
    requestId: z.string().uuid(),
    seal: sealSchema,
    source: z.literal("microphone"),
    clock: z
      .object({
        timeline: z.literal("recording-relative"),
        continuity: z.literal("exact_contiguous"),
        firstSampleAtNs: index,
        sourceSampleCount: index.positive(),
        sampleRate: z.number().int().min(8_000).max(48_000),
      })
      .strict(),
    startSample: index,
    endSample: index.positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

const WAV_HEADER_BYTES = 44;
const NS_PER_MS = 1_000_000n;
const NS_PER_SECOND = 1_000_000_000n;
const SIGNATURE_CONTEXT = "storytime:submitted-turn-source:v1\n";
const PROOF_HEADER = "x-storytime-turn-proof";
const SIGNATURE_HEADER = "x-storytime-turn-signature";

type Options = {
  environment: ChapterTurnSeal["track"]["environment"];
  endpoint: string;
  token: string;
  producerPublicKeyPem: string;
  fetchRequest?: typeof fetch;
};

function sealBinding(seal: unknown) {
  const parsed = sealSchema.safeParse(seal);
  return parsed.success ? JSON.stringify(parsed.data) : null;
}

function abortable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function discard(body: ReadableStream<Uint8Array> | null) {
  void body?.cancel().catch(() => undefined);
}

function verifyProof(response: Response, publicKey: ReturnType<typeof createPublicKey>) {
  const encodedProof = response.headers.get(PROOF_HEADER);
  const encodedSignature = response.headers.get(SIGNATURE_HEADER);
  if (
    !encodedProof ||
    !/^[A-Za-z0-9_-]{1,4096}$/.test(encodedProof) ||
    !encodedSignature ||
    !/^[A-Za-z0-9_-]{86}$/.test(encodedSignature)
  ) {
    return null;
  }
  const signature = Buffer.from(encodedSignature, "base64url");
  if (
    signature.toString("base64url") !== encodedSignature ||
    !verify(null, Buffer.from(SIGNATURE_CONTEXT + encodedProof, "ascii"), publicKey, signature)
  ) {
    return null;
  }
  const proof = Buffer.from(encodedProof, "base64url");
  if (proof.toString("base64url") !== encodedProof) return null;
  try {
    const parsed = proofSchema.safeParse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(proof)),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function matchesClock(proof: z.infer<typeof proofSchema>) {
  const { clock, seal, startSample, endSample } = proof;
  const origin = BigInt(clock.firstSampleAtNs);
  const sampleRate = BigInt(clock.sampleRate);
  // Both seal boundaries must be exactly representable on the independently observed clock.
  return (
    endSample > startSample &&
    endSample <= clock.sourceSampleCount &&
    (BigInt(seal.startMs) * NS_PER_MS - origin) * sampleRate ===
      BigInt(startSample) * NS_PER_SECOND &&
    (BigInt(seal.endMs) * NS_PER_MS - origin) * sampleRate === BigInt(endSample) * NS_PER_SECOND
  );
}

async function readWav(body: ReadableStream<Uint8Array>, wav: Buffer, signal: AbortSignal) {
  const reader = body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const next = await abortable(signal, () => reader.read());
      if (next.done) return offset === wav.length;
      if (next.value.length === 0 || next.value.length > wav.length - offset) return false;
      wav.set(next.value, offset);
      offset += next.value.length;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

// Restrict the response to one canonical PCM16 mono data chunk with no trailing material.
function validWav(wav: Buffer, rate: number, sampleCount: number) {
  return (
    wav.toString("latin1", 0, 4) === "RIFF" &&
    wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString("latin1", 8, 16) === "WAVEfmt " &&
    wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 &&
    wav.readUInt16LE(22) === 1 &&
    wav.readUInt32LE(24) === rate &&
    wav.readUInt32LE(28) === rate * 2 &&
    wav.readUInt16LE(32) === 2 &&
    wav.readUInt16LE(34) === 16 &&
    wav.toString("latin1", 36, 40) === "data" &&
    wav.readUInt32LE(40) === sampleCount * 2
  );
}

/** Resolves bounded audio from an explicitly configured sandbox microphone producer. */
export function createHostedSubmittedTurnSource({
  environment,
  endpoint,
  token,
  producerPublicKeyPem,
  fetchRequest = fetch,
}: Options): ChapterTurnSourceResolver {
  const enabled = () =>
    (environment === "development" || environment === "test") &&
    process.env.NODE_ENV === environment &&
    process.env.APP_ENV === environment;

  let url: string;
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    const parsed = new URL(endpoint);
    if (
      !enabled() ||
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !/^[A-Za-z0-9._~+/-]{32,512}={0,2}$/.test(token) ||
      !producerPublicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----")
    ) {
      throw new Error();
    }
    url = parsed.href;
    publicKey = createPublicKey(producerPublicKeyPem);
    if (publicKey.asymmetricKeyType !== "ed25519") throw new Error();
  } catch {
    throw new Error("hosted_turn_source_unavailable");
  }

  return async (requested, lifetime) => {
    const parsed = sealSchema.safeParse(requested);
    if (!parsed.success || parsed.data.track.environment !== environment || !enabled()) return null;
    if (lifetime.aborted) return null;
    const seal = parsed.data;
    const binding = JSON.stringify(seal);
    const disposal = new AbortController();
    let used = false;
    let delivered: Buffer | undefined;
    let reader: AbortSignal | undefined;

    function dispose() {
      disposal.abort();
      delivered?.fill(0);
      delivered = undefined;
      lifetime.removeEventListener("abort", dispose);
      reader?.removeEventListener("abort", dispose);
    }

    lifetime.addEventListener("abort", dispose, { once: true });
    return {
      dispose,
      async read(input) {
        if (disposal.signal.aborted) return { status: "failed", code: "cancelled" };
        if (used) return { status: "failed", code: "source_unavailable" };
        used = true;
        reader = input.signal;
        reader.addEventListener("abort", dispose, { once: true });
        if (reader.aborted) dispose();
        const { signal } = disposal;
        let response: Response | undefined;
        let wav: Buffer | undefined;

        async function authorized() {
          try {
            const current = await abortable(signal, () => input.authorize(signal));
            return enabled() && !signal.aborted && sealBinding(current) === binding;
          } catch {
            return false;
          }
        }

        try {
          if (sealBinding(input.seal) !== binding || !(await authorized())) {
            return { status: "failed", code: signal.aborted ? "cancelled" : "authority_denied" };
          }
          const requestId = randomUUID();
          response = await abortable(signal, async () => {
            const result = await fetchRequest(url, {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                accept: "audio/wav",
                "accept-encoding": "identity",
              },
              body: JSON.stringify({ version: 1, requestId, seal }),
              cache: "no-store",
              redirect: "error",
              signal,
            });
            if (signal.aborted) discard(result.body);
            return result;
          });
          if (response.status !== 200 || response.redirected || !response.body) {
            return { status: "failed", code: "source_unavailable" };
          }
          const proof = verifyProof(response, publicKey);
          if (
            !proof ||
            proof.requestId !== requestId ||
            sealBinding(proof.seal) !== binding ||
            !matchesClock(proof) ||
            response.headers.get("content-type") !== "audio/wav" ||
            response.headers.has("content-encoding")
          ) {
            return { status: "failed", code: "source_verification_failed" };
          }

          // The signed interval and bounded seal cap this allocation at 60 seconds of mono PCM.
          const { sampleRate } = proof.clock;
          const sampleCount = proof.endSample - proof.startSample;
          const sizeBytes = WAV_HEADER_BYTES + sampleCount * 2;
          wav = Buffer.alloc(sizeBytes);
          if (
            !(await readWav(response.body, wav, signal)) ||
            !validWav(wav, sampleRate, sampleCount) ||
            createHash("sha256").update(wav).digest("hex") !== proof.sha256
          ) {
            return { status: "failed", code: "source_verification_failed" };
          }
          if (!(await authorized())) {
            return { status: "failed", code: signal.aborted ? "cancelled" : "authority_denied" };
          }
          signal.throwIfAborted();
          delivered = wav;
          return {
            status: "ready",
            wav,
            sha256: proof.sha256,
            sizeBytes,
            sampleRate,
            sampleCount,
            durationMs: seal.endMs - seal.startMs,
            dispose,
          };
        } catch {
          return { status: "failed", code: signal.aborted ? "cancelled" : "source_unavailable" };
        } finally {
          discard(response?.body ?? null);
          if (!delivered) {
            wav?.fill(0);
            dispose();
          }
        }
      },
    };
  };
}
