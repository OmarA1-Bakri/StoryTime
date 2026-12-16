import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { z } from "zod";
import {
  authenticCaptureSignature,
  captureBodyResult,
  captureEnvelope,
  captureEnvelopeHeader,
  captureGatewayPath,
  captureManifestResult,
  captureMaxEnvelope,
  captureOperation,
  captureProbeResult,
  capturePurgeResult,
  captureResultHeader,
  captureRole,
  captureSecretPattern,
  captureSignatureHeader,
  decodeCaptureEnvelope,
  encodeCaptureEnvelope,
  signCaptureRequest,
  signCaptureResponse,
  type CaptureOperation,
} from "../../../../../infra/capture-gateway/protocol";
import type { ChapterPurgeClaim } from "../chapterPurgeClient";
import type {
  ChapterCaptureClosureOutcome,
  ChapterCaptureClosureTarget,
  ChapterCaptureProbeOutcome,
  ChapterCaptureProbeTarget,
} from "./ChapterCaptureClosure";
import type { ChapterCaptureLocator, ChapterCaptureSource } from "./ChapterCaptureSource";

type Options = {
  origin: string;
  secret: string;
  environment: "test";
  send?: typeof fetch;
};

type Pin = Extract<z.infer<typeof captureManifestResult>, { status: "stored" }>;

function unavailable(): never {
  throw new Error("chapter_capture_gateway_unavailable");
}

function enabled() {
  return process.env.APP_ENV === "test" && process.env.NODE_ENV === "test";
}

/** Synthetic-only worker role. No upload, settlement, public URL or direct bucket capability. */
export class HostedChapterCapture implements ChapterCaptureSource {
  readonly #origin: string;
  readonly #secret: string;
  readonly #send: typeof fetch;
  // The importer creates a fresh locator per attempt, including concurrent retries of one egress.
  readonly #pins = new WeakMap<ChapterCaptureLocator, Pin>();

  constructor({ origin, secret, environment, send = fetch }: Options) {
    if (
      !enabled() ||
      environment !== "test" ||
      typeof secret !== "string" ||
      secret.length !== 64 ||
      !captureSecretPattern.test(secret) ||
      typeof origin !== "string" ||
      !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin) ||
      !URL.canParse(origin) ||
      new URL(origin).origin !== origin
    ) {
      throw new Error("chapter_capture_gateway_disabled");
    }
    this.#origin = origin;
    this.#secret = secret;
    this.#send = send;
  }

  async loadManifest(locator: ChapterCaptureLocator, signal: AbortSignal) {
    this.#pins.delete(locator);
    const operation = captureOperation.safeParse({ kind: "manifest", locator });
    if (!operation.success || operation.data.kind !== "manifest") return unavailable();
    const { result } = await this.request(operation.data, signal);
    const parsed = captureManifestResult.safeParse(result);
    if (parsed.success && parsed.data.status === "missing") return null;
    if (
      !parsed.success ||
      parsed.data.status !== "stored" ||
      parsed.data.manifest.egressId !== operation.data.locator.egressId
    ) {
      throw new Error("chapter_capture_manifest_invalid");
    }
    const { manifest } = parsed.data;
    Object.freeze(manifest.expectation);
    Object.freeze(manifest);
    this.#pins.set(locator, parsed.data);
    return manifest;
  }

  async openBody(locator: ChapterCaptureLocator, byteLength: number, signal: AbortSignal) {
    const pin = this.#pins.get(locator);
    this.#pins.delete(locator);
    if (
      !pin ||
      pin.manifest.egressId !== locator.egressId ||
      pin.manifest.expectation.sizeBytes !== byteLength
    )
      return unavailable();
    const operation = captureOperation.safeParse({
      kind: "body",
      locator,
      byteLength,
      version: pin.version,
    });
    if (!operation.success || operation.data.kind !== "body") return unavailable();
    const { result, body, active } = await this.request(operation.data, signal);
    const proof = captureBodyResult.safeParse(result);
    if (!body && proof.success && proof.data.status === "missing") return null;
    let owned = false;
    try {
      if (
        !body ||
        !proof.success ||
        proof.data.status !== "stored" ||
        proof.data.version !== pin.version ||
        proof.data.sha256 !== pin.manifest.expectation.sha256 ||
        proof.data.byteLength !== byteLength
      ) {
        throw new Error("chapter_capture_size_mismatch");
      }
      active.throwIfAborted();
      // runChapterCaptureImport hashes and counts the entire stream before admitting the installation.
      const stream = Readable.fromWeb(body as NodeReadableStream<Uint8Array>, { signal: active });
      owned = true;
      return stream;
    } finally {
      if (!owned) await body?.cancel().catch(() => undefined);
    }
  }

  async inspectExact(
    target: ChapterCaptureProbeTarget,
    signal: AbortSignal,
  ): Promise<ChapterCaptureProbeOutcome> {
    const pending = { status: "provider_pending" } as const;
    try {
      const operation = captureOperation.safeParse({ kind: "probe", target });
      if (!operation.success || operation.data.kind !== "probe") return pending;
      const { result } = await this.request(operation.data, signal);
      const proof = captureProbeResult.safeParse(result);
      const expected = operation.data.target.sha256;
      if (
        !proof.success ||
        proof.data.status !== "provider_final" ||
        signal.aborted ||
        (expected !== null && expected !== proof.data.sha256)
      )
        return pending;
      return { status: "provider_final", sha256: proof.data.sha256 };
    } catch {
      return pending;
    }
  }

  async closeExact(
    target: ChapterCaptureClosureTarget,
    authorize: () => Promise<boolean>,
    signal: AbortSignal,
    fence?: ChapterPurgeClaim["fence"],
  ): Promise<ChapterCaptureClosureOutcome> {
    try {
      const operation = captureOperation.safeParse({ kind: "purge", target, fence });
      if (!operation.success || operation.data.kind !== "purge") return "lease_lost";
      signal.throwIfAborted();
      if (!enabled() || (await authorize()) !== true) return "lease_lost";
      // The gateway must independently authorize this lease immediately before generation deletion.
      const { result } = await this.request(operation.data, signal);
      const parsed = capturePurgeResult.safeParse(result);
      if (!parsed.success) return "retryable";
      if (parsed.data.status === "deleted" || parsed.data.status === "absent") {
        signal.throwIfAborted();
        if ((await authorize()) !== true || signal.aborted) return "lease_lost";
      }
      return parsed.data.status;
    } catch {
      return signal.aborted ? "lease_lost" : "retryable";
    }
  }

  private async request(operation: CaptureOperation, signal: AbortSignal) {
    let response: Response | undefined;
    let transferred = false;
    try {
      signal.throwIfAborted();
      if (!enabled() || captureRole(operation.kind) !== "worker") return unavailable();
      const active = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      const encoded = encodeCaptureEnvelope(
        captureEnvelope.parse({ requestId: randomUUID(), timestamp: Date.now(), operation }),
      );
      if (encoded.length > captureMaxEnvelope) return unavailable();
      const signature = signCaptureRequest(this.#secret, encoded);
      response = await this.#send(this.#origin + captureGatewayPath, {
        method: "POST",
        headers: { [captureEnvelopeHeader]: encoded, [captureSignatureHeader]: signature },
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: active,
      });
      active.throwIfAborted();
      const header = response.headers.get(captureResultHeader) ?? "";
      const { body, status } = response;
      if (
        !enabled() ||
        response.redirected ||
        header.length > captureMaxEnvelope ||
        (body
          ? operation.kind !== "body" ||
            status !== 200 ||
            response.headers.get("content-type") !== "application/octet-stream" ||
            response.headers.has("content-encoding")
          : status !== 204) ||
        !authenticCaptureSignature(
          signCaptureResponse(this.#secret, signature, status, header),
          response.headers.get(captureSignatureHeader),
        )
      )
        return unavailable();
      const result = decodeCaptureEnvelope(header);
      transferred = true;
      return { result, body, active };
    } catch {
      return unavailable();
    } finally {
      if (!transferred) await response?.body?.cancel().catch(() => undefined);
    }
  }
}
