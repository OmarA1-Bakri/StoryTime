import { createHash } from "node:crypto";
import type { ChapterCaptureManifest } from "../../packages/validators/src/chapterCapture";
import {
  authenticCaptureSignature,
  captureEnvelope,
  captureEnvelopeHeader,
  captureGatewayNamespace,
  captureGatewayPath,
  captureResultHeader,
  captureRole,
  captureSecretPattern,
  captureSignatureHeader,
  captureVersion,
  decodeCaptureEnvelope,
  encodeCaptureEnvelope,
  signCaptureRequest,
  signCaptureResponse,
  type CaptureOperation,
  type CaptureRole,
  type CaptureWriteEvidence,
} from "./protocol";
import {
  captureDigest,
  captureTargetBinding,
  type CaptureGatewayStore,
  type CaptureRecord,
} from "./store";

export type CaptureObject = Readonly<{
  key: string;
  version: string;
  etag: string;
  sha256: string;
  byteLength: number;
}>;

export type CaptureWrite = Readonly<{
  attemptId: string;
  /** Physical storage address derived from the canonical capture key. */
  key: string;
  sha256: string;
  byteLength: number;
}>;

/** Implement only with exclusive access and generation-aware, strongly consistent storage. */
export interface CaptureGatewayBucket {
  readonly namespace: typeof captureGatewayNamespace;
  readonly bucketId: string;
  /** Null proves physical absence, including hidden historical versions or upload artifacts. */
  head(key: string): Promise<CaptureObject | null>;
  /** Fulfillment proves terminal settlement. A thrown/lost reply is ambiguous. */
  putIfAbsent(
    write: CaptureWrite,
    body: Uint8Array,
  ): Promise<{ outcome: "committed"; object: CaptureObject } | { outcome: "not_committed" }>;
  /** Return an immutable stream for exactly the pinned generation and its actual metadata. */
  openVersion(
    key: string,
    version: string,
  ): Promise<(CaptureObject & { body: ReadableStream<Uint8Array> }) | null>;
  /** Atomically compare the native generation and remove its physical bytes. */
  deleteVersion(key: string, version: string): Promise<"deleted" | "missing" | "conflict">;
  /** Independently verify the exact attempt's outcome and exclude all later dispatch/effects. */
  verifyTerminalWrite(write: CaptureWrite, evidence: CaptureWriteEvidence): Promise<boolean>;
}

type Options = Readonly<{
  store: CaptureGatewayStore;
  bucket: CaptureGatewayBucket;
  secrets: Readonly<Record<CaptureRole, string>>;
  authorize(input: {
    operation: CaptureOperation;
    manifest: ChapterCaptureManifest | null;
    version: string | null;
    signal: AbortSignal;
  }): Promise<boolean>;
  now?: () => number;
}>;

const pending = { status: "provider_pending" } as const;
const missing = { status: "missing" } as const;
const leaseLost = { status: "lease_lost" } as const;
const conflict = { status: "conflict" } as const;
const retryable = { status: "retryable" } as const;
const finalProof = { fenced: true, settled: true } as const;
const headers = {
  "cache-control": "private, no-store, no-transform",
  "x-content-type-options": "nosniff",
};

function sandboxAllowed() {
  return process.env.APP_ENV === "test" && process.env.NODE_ENV === "test";
}

export function capturePhysicalKey(canonicalKey: string): string {
  return "raw/test/" + captureDigest(JSON.stringify([captureGatewayNamespace, canonicalKey]));
}

function writeTarget(manifest: ChapterCaptureManifest, attemptId: string): CaptureWrite {
  return {
    key: capturePhysicalKey(manifest.objectKey),
    sha256: manifest.expectation.sha256,
    byteLength: manifest.expectation.sizeBytes,
    attemptId,
  };
}

function matchesObject(object: CaptureObject, write: CaptureWrite, version?: string): boolean {
  return (
    object.key === write.key &&
    object.sha256 === write.sha256 &&
    object.byteLength === write.byteLength &&
    captureVersion.safeParse(object.version).success &&
    typeof object.etag === "string" &&
    object.etag.length > 0 &&
    object.version !== object.etag &&
    object.version !== object.etag.replace(/^"|"$/g, "") &&
    (version === undefined || object.version === version)
  );
}

async function readUpload(request: Request, expected: CaptureWrite): Promise<Uint8Array | null> {
  if (
    request.headers.get("content-length") !== String(expected.byteLength) ||
    request.headers.get("content-type") !== "application/octet-stream" ||
    request.headers.has("content-encoding") ||
    !request.body
  )
    return null;

  const reader = request.body.getReader();
  const bytes = new Uint8Array(expected.byteLength);
  let offset = 0;
  try {
    while (true) {
      request.signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.byteLength > bytes.length - offset) return null;
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    request.signal.throwIfAborted();
    return offset === bytes.byteLength && captureDigest(bytes) === expected.sha256 ? bytes : null;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function guardedStream(
  body: ReadableStream<Uint8Array>,
  expected: CaptureWrite,
  authorized: () => Promise<boolean>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const source = body.getReader();
  const hash = createHash("sha256");
  let count = 0;
  let closed = false;
  function release() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", release);
    void source.cancel().catch(() => undefined);
    source.releaseLock();
  }
  signal.addEventListener("abort", release, { once: true });
  if (signal.aborted) release();

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (closed || !(await authorized())) throw new Error();
          const chunk = await source.read();
          if (!(await authorized())) throw new Error();
          if (chunk.done) {
            if (count !== expected.byteLength || hash.digest("hex") !== expected.sha256)
              throw new Error();
            release();
            controller.close();
            return;
          }
          count += chunk.value.byteLength;
          if (count > expected.byteLength) throw new Error();
          hash.update(chunk.value);
          controller.enqueue(chunk.value);
        } catch {
          release();
          controller.error(new Error("CAPTURE_BODY_UNAVAILABLE"));
        }
      },
      cancel: release,
    },
    { highWaterMark: 0 },
  );
}

export function createCaptureGateway({
  store,
  bucket,
  secrets,
  authorize,
  now = Date.now,
}: Options) {
  if (
    !sandboxAllowed() ||
    bucket.namespace !== captureGatewayNamespace ||
    bucket.bucketId !== store.bucketId ||
    [secrets.producer, secrets.evidence, secrets.worker].some(
      (key) => typeof key !== "string" || key.length !== 64 || !captureSecretPattern.test(key),
    ) ||
    new Set([secrets.producer, secrets.evidence, secrets.worker]).size !== 3
  ) {
    throw new Error("CAPTURE_GATEWAY_DISABLED");
  }

  return async (request: Request): Promise<Response> => {
    function unavailable(status: number) {
      return new Response(null, { status, headers });
    }

    try {
      const url = new URL(request.url);
      if (
        !sandboxAllowed() ||
        request.method !== "POST" ||
        url.protocol !== "https:" ||
        url.pathname !== captureGatewayPath ||
        url.search
      )
        return unavailable(404);

      const encoded = request.headers.get(captureEnvelopeHeader) ?? "";
      const input = captureEnvelope.safeParse(decodeCaptureEnvelope(encoded));
      if (!input.success || Math.abs(now() - input.data.timestamp) > 30_000)
        return unavailable(401);
      const { operation } = input.data;
      const secret = secrets[captureRole(operation.kind)];
      const signature = signCaptureRequest(secret, encoded);
      if (!authenticCaptureSignature(signature, request.headers.get(captureSignatureHeader))) {
        return unavailable(401);
      }
      const { signal } = request;
      if (operation.kind !== "put" && request.body !== null) return unavailable(400);

      function reply(result: object, body?: ReadableStream<Uint8Array>) {
        const encodedResult = encodeCaptureEnvelope(result);
        const status = body ? 200 : 204;
        return new Response(body ?? null, {
          status,
          headers: {
            ...headers,
            [captureResultHeader]: encodedResult,
            [captureSignatureHeader]: signCaptureResponse(secret, signature, status, encodedResult),
            ...(body ? { "content-type": "application/octet-stream" } : {}),
          },
        });
      }

      async function allowed(manifest: ChapterCaptureManifest | null, version: string | null) {
        signal.throwIfAborted();
        const result = await authorize({ operation, manifest, version, signal });
        signal.throwIfAborted();
        return result === true;
      }

      if (operation.kind === "put") {
        const { manifest, attemptId } = operation;
        if (!(await allowed(manifest, null))) return reply(leaseLost);
        const write = writeTarget(manifest, attemptId);
        const bytes = await readUpload(request, write);
        if (!bytes) return unavailable(400);
        if (!(await allowed(manifest, null))) return reply(leaseLost);

        const disposition = store.admit(manifest, attemptId);
        if (disposition !== "admitted") return reply({ status: disposition });
        // Admission is durable before dispatch. Crash, abort and exceptions cannot clear it.
        const result = await bucket.putIfAbsent(write, bytes);
        if (result.outcome === "committed" && matchesObject(result.object, write)) {
          if (!store.settle(manifest.objectKey, attemptId, result.object.version))
            return reply(retryable);
          return (await allowed(manifest, result.object.version))
            ? reply({ status: "stored", version: result.object.version })
            : reply(leaseLost);
        }
        if (result.outcome === "not_committed") {
          store.settle(manifest.objectKey, attemptId, null);
          return reply({ status: "rejected" });
        }
        return reply(retryable);
      }

      if (operation.kind === "settle") {
        const { key, attemptId, evidence } = operation;
        const record = store.byKey(key);
        if (record?.attemptId !== attemptId) return reply(conflict);
        if (!(await allowed(record.manifest, record.version))) return reply(leaseLost);
        if (record.state !== "pending") {
          return reply(
            (record.state === "rejected" && evidence.outcome === "not_committed") ||
              (record.state === "stored" &&
                evidence.outcome === "committed" &&
                record.version === evidence.version)
              ? { status: "duplicate" }
              : conflict,
          );
        }
        const write = writeTarget(record.manifest, attemptId);
        if (!(await bucket.verifyTerminalWrite(write, evidence))) return reply(retryable);
        const object = await bucket.head(write.key);
        const version = evidence.outcome === "committed" ? evidence.version : null;
        if (
          version === null ? object !== null : !object || !matchesObject(object, write, version)
        ) {
          return reply(conflict);
        }
        if (!(await allowed(record.manifest, version))) return reply(leaseLost);
        return reply({ status: store.settle(key, attemptId, version) ? "settled" : "retryable" });
      }

      if (operation.kind === "manifest" || operation.kind === "body") {
        const record = store.byEgress(operation.locator.egressId);
        if (record?.state !== "stored") return reply(missing);
        const { manifest, version } = record;
        const write = writeTarget(manifest, record.attemptId);
        if (
          operation.kind === "body" &&
          (operation.version !== version || operation.byteLength !== write.byteLength)
        ) {
          return reply(conflict);
        }
        async function readable() {
          return (
            (await allowed(manifest, version)) &&
            store.byKey(manifest.objectKey)?.state === "stored"
          );
        }
        if (!(await readable())) return reply(leaseLost);
        const object = await bucket.head(write.key);
        if (!object || !matchesObject(object, write, version)) return reply(conflict);
        if (!(await readable())) return reply(leaseLost);
        if (operation.kind === "manifest") return reply({ status: "stored", manifest, version });

        const pinned = await bucket.openVersion(write.key, version);
        if (!pinned) return reply(conflict);
        let streaming = false;
        try {
          if (!matchesObject(pinned, write, version)) return reply(conflict);
          if (!(await readable())) return reply(leaseLost);
          const response = reply(
            { status: "stored", version, sha256: write.sha256, byteLength: write.byteLength },
            guardedStream(pinned.body, write, readable, signal),
          );
          streaming = true;
          return response;
        } finally {
          if (!streaming) void pinned.body.cancel().catch(() => undefined);
        }
      }

      const { target } = operation;
      const record = store.byKey(target.key);
      if (operation.kind === "probe") {
        if (record?.state !== "stored" && record?.state !== "purging") return reply(pending);
        const write = writeTarget(record.manifest, record.attemptId);
        if (
          (target.sha256 !== null && target.sha256 !== write.sha256) ||
          record.binding !== captureTargetBinding(target, write.sha256) ||
          !(await allowed(record.manifest, record.version))
        )
          return reply(pending);
        const object = await bucket.head(write.key);
        if (object ? !matchesObject(object, write, record.version) : record.state !== "purging") {
          return reply(pending);
        }
        if (
          !(await allowed(record.manifest, record.version)) ||
          store.byKey(target.key)?.state !== record.state
        ) {
          return reply(pending);
        }
        return reply({
          status: "provider_final",
          sha256: write.sha256,
          version: record.version,
          ...finalProof,
        });
      }

      if (!record) return reply(retryable);
      if (record.binding !== captureTargetBinding(operation.target, operation.target.sha256)) {
        return reply(conflict);
      }
      if (record.state === "pending" || record.state === "rejected") return reply(retryable);

      const fresh = (state: CaptureRecord) => allowed(state.manifest, state.version);
      if (!(await fresh(record))) return reply(leaseLost);
      const physicalKey = capturePhysicalKey(target.key);
      const object = await bucket.head(physicalKey);
      if (record.state === "purged") {
        if (object) return reply(conflict);
        return (await fresh(record))
          ? reply({ status: "absent", version: record.version, ...finalProof, absent: true })
          : reply(leaseLost);
      }
      if (
        object &&
        !matchesObject(object, writeTarget(record.manifest, record.attemptId), record.version)
      ) {
        return reply(conflict);
      }
      if (record.state === "stored") {
        // Empty HEAD cannot create an authorized purge intent.
        if (!object) return reply(retryable);
        if (!(await fresh(record))) return reply(leaseLost);
        if (!store.beginPurge(target.key, record)) return reply(retryable);
      }

      let status: "deleted" | "absent" = "absent";
      if (object) {
        if (!(await fresh(record))) return reply(leaseLost);
        const removed = await bucket.deleteVersion(physicalKey, record.version);
        if (removed === "conflict") return reply(conflict);
        if (removed === "deleted") status = "deleted";
      }
      if (await bucket.head(physicalKey)) return reply(conflict);
      if (!(await fresh(record))) return reply(leaseLost);
      if (!store.finishPurge(target.key, record)) return reply(retryable);
      return reply({ status, version: record.version, ...finalProof, absent: true });
    } catch {
      return unavailable(503);
    }
  };
}
