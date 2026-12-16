import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  createCaptureGateway,
  capturePhysicalKey,
  type CaptureGatewayBucket,
  type CaptureObject,
  type CaptureWrite,
} from "../../../../../infra/capture-gateway/gateway";
import {
  captureGatewayNamespace,
  captureGatewayPath,
  captureRole,
  decodeCaptureEnvelope,
  encodeCaptureEnvelope,
  signCaptureRequest,
  signCaptureResponse,
  type CaptureOperation,
  type CaptureRole,
  type CaptureWriteEvidence,
} from "../../../../../infra/capture-gateway/protocol";
import { CaptureGatewayStore } from "../../../../../infra/capture-gateway/store";
import type { ChapterCaptureManifest } from "../../../../../packages/validators/src/chapterCapture";

const time = 1_800_000_000_000;
const secrets = { producer: "a".repeat(64), worker: "b".repeat(64), evidence: "c".repeat(64) };
const content = Buffer.from("synthetic-adult-only");
const digest = createHash("sha256").update(content).digest("hex");
const manifest = {
  schemaVersion: 1,
  environment: "test",
  familyId: "synthetic-family",
  chapterId: "synthetic-chapter",
  callId: "synthetic-call",
  recordingId: "synthetic-recording",
  segmentId: "synthetic-segment",
  participantSid: "PA_adult",
  trackSid: "TR_adult",
  egressId: "EG_adult",
  generation: 4,
  transportAttempt: 3,
  authorityVersion: 2,
  role: "remote",
  source: "microphone",
  firstSampleAt: time - 1000,
  objectKey: `chapter-egress/v1/test/remote-microphone/${"a".repeat(64)}-synthetic.ogg`,
  expectation: {
    kind: "audio",
    codec: "opus",
    container: "ogg",
    timebase: "1/48000",
    durationMs: 1000,
    durationToleranceMs: 0,
    sizeBytes: content.byteLength,
    sha256: digest,
  },
} satisfies ChapterCaptureManifest;
const attemptId = "ad31b06d-8754-4ad4-8680-c7e9af370a1a";
const otherAttempt = "306717d8-42a0-478f-a798-0f60088a2ac1";
const put = { kind: "put", attemptId, manifest } as const;
const target = {
  kind: "capture",
  environment: "test",
  key: manifest.objectKey,
  familyId: manifest.familyId,
  recordingId: manifest.recordingId,
  chapterId: manifest.chapterId,
  segmentId: manifest.segmentId,
  egressId: manifest.egressId,
  sha256: digest,
  byteLength: content.length,
} as const;
const physicalTarget = { ...target, key: capturePhysicalKey(target.key) };
const probe = {
  kind: "probe",
  target: { ...target, kind: "capture_probe", sha256: null },
} as const;
const purge = {
  kind: "purge",
  target,
  fence: { deletionId: "synthetic-deletion", targetId: "synthetic-target", attempt: 1 },
} as const;
const read = {
  kind: "manifest",
  locator: { environment: "test", egressId: manifest.egressId },
} as const;
const stream = (version: string) =>
  ({ kind: "body", locator: read.locator, version, byteLength: content.length }) as const;
const settle = (evidence: CaptureWriteEvidence, id = attemptId) =>
  ({ kind: "settle", key: target.key, attemptId: id, evidence }) as const;

function deferred() {
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { done, release };
}

type StoredObject = CaptureObject & { bytes: Uint8Array };

class SyntheticBucket implements CaptureGatewayBucket {
  readonly namespace = captureGatewayNamespace;
  readonly bucketId = "synthetic-bucket";
  readonly objects = new Map<string, StoredObject>();
  readonly receipts = new Map<string, CaptureWriteEvidence & { key: string }>();
  writes = 0;
  deletes = 0;
  generations = 0;
  cancelCount = 0;
  beforeWrite?: () => Promise<void>;
  beforeOpen?: () => Promise<void>;
  beforeDelete?: () => Promise<void>;
  afterDelete?: () => Promise<void>;
  loseWriteReply = false;
  rejectWrite = false;
  aliasVersion = false;

  install(write: Pick<CaptureWrite, "key" | "sha256" | "byteLength">, bytes: Uint8Array) {
    const object = {
      key: write.key,
      version: this.aliasVersion ? "same-content-etag" : `native-generation-${++this.generations}`,
      etag: '"same-content-etag"',
      sha256: write.sha256,
      byteLength: write.byteLength,
      bytes: Uint8Array.from(bytes),
    };
    this.objects.set(write.key, object);
    return object;
  }

  async head(key: string): Promise<CaptureObject | null> {
    return this.objects.get(key) ?? null;
  }

  async putIfAbsent(write: CaptureWrite, body: Uint8Array) {
    this.writes++;
    await this.beforeWrite?.();
    if (this.rejectWrite || this.objects.has(write.key)) {
      this.receipts.set(write.attemptId, { key: write.key, outcome: "not_committed" });
      if (this.loseWriteReply) throw new Error("synthetic-unknown");
      return { outcome: "not_committed" } as const;
    }
    const object = this.install(write, body);
    this.receipts.set(write.attemptId, {
      key: write.key,
      outcome: "committed",
      version: object.version,
    });
    if (this.loseWriteReply) throw new Error("synthetic-unknown");
    return { outcome: "committed", object } as const;
  }

  async openVersion(key: string, version: string) {
    await this.beforeOpen?.();
    const object = this.objects.get(key);
    if (object?.version !== version) return null;
    let offset = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (offset === object.bytes.length) controller.close();
          else {
            const nextOffset = Math.min(object.bytes.length, offset + 5);
            controller.enqueue(object.bytes.slice(offset, nextOffset));
            offset = nextOffset;
          }
        },
        cancel: () => {
          this.cancelCount++;
        },
      },
      { highWaterMark: 0 },
    );
    return { ...object, body };
  }

  async deleteVersion(key: string, version: string) {
    await this.beforeDelete?.();
    const current = this.objects.get(key);
    if (!current) return "missing";
    if (version !== current.version) return "conflict";
    this.deletes++;
    this.objects.delete(key);
    await this.afterDelete?.();
    return "deleted";
  }

  async verifyTerminalWrite(write: CaptureWrite, evidence: CaptureWriteEvidence) {
    const receipt = this.receipts.get(write.attemptId);
    return (
      receipt?.key === write.key &&
      receipt.outcome === evidence.outcome &&
      (evidence.outcome === "not_committed" ||
        (receipt.outcome === "committed" && receipt.version === evidence.version))
    );
  }
}

describe("authenticated private capture gateway", () => {
  type Authorize = Parameters<typeof createCaptureGateway>[0]["authorize"];
  let root: string;
  let file: string;
  let store: CaptureGatewayStore;
  let bucket: SyntheticBucket;
  let handler: ReturnType<typeof createCaptureGateway>;
  let authorize: Mock<Authorize>;

  function open() {
    store = CaptureGatewayStore.open(file, bucket.bucketId);
    handler = createCaptureGateway({ store, bucket, secrets, authorize, now: () => time });
  }

  function restart() {
    store.close();
    open();
  }

  beforeEach(async () => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("NODE_ENV", "test");
    root = await mkdtemp(join(tmpdir(), "storytime-capture-gateway-"));
    file = join(root, "state.sqlite");
    bucket = new SyntheticBucket();
    authorize = vi.fn<Authorize>(async () => true);
    CaptureGatewayStore.provision(file, bucket.bucketId);
    open();
  });

  afterEach(async () => {
    store?.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function send(
    operation: CaptureOperation,
    options: {
      credential?: CaptureRole | "wrong";
      timestamp?: number;
      signedOperation?: CaptureOperation;
      bytes?: Uint8Array;
      declaredSize?: number;
      url?: string;
      signal?: AbortSignal;
    } = {},
  ) {
    const role = options.credential ?? captureRole(operation.kind);
    const credential = role === "wrong" ? "d".repeat(64) : secrets[role];
    const timestamp = options.timestamp ?? time;
    const requestId = randomUUID();
    const envelope = encodeCaptureEnvelope({ requestId, timestamp, operation });
    const signature = signCaptureRequest(
      credential,
      options.signedOperation
        ? encodeCaptureEnvelope({ requestId, timestamp, operation: options.signedOperation })
        : envelope,
    );
    const bytes = options.bytes ?? (operation.kind === "put" ? content : undefined);
    const response = await handler(
      new Request(options.url ?? "https://capture.invalid" + captureGatewayPath, {
        method: "POST",
        signal: options.signal,
        headers: {
          "x-capture-request": envelope,
          "x-capture-signature": signature,
          ...(bytes && {
            "content-type": "application/octet-stream",
            "content-length": String(options.declaredSize ?? bytes.byteLength),
          }),
        },
        ...(bytes && { body: Uint8Array.from(bytes) }),
      }),
    );
    const result = response.headers.get("x-capture-result");
    expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    if (result) {
      expect(response.headers.get("x-capture-signature")).toBe(
        signCaptureResponse(credential, signature, response.status, result),
      );
    } else expect(response.headers.has("x-capture-signature")).toBe(false);
    return { response, result: result ? decodeCaptureEnvelope(result) : null };
  }

  const final = (version: string) => ({
    status: "provider_final",
    sha256: digest,
    version,
    fenced: true,
    settled: true,
  });
  const removed = (version: string, status = "deleted") => ({
    status,
    version,
    fenced: true,
    settled: true,
    absent: true,
  });
  const pending = { status: "provider_pending" };
  const retry = { status: "retryable" };
  const denied = { status: "lease_lost" };
  const conflict = { status: "conflict" };

  it("admits, serves a pinned private stream, proves finality, purges and keeps the fence on restart", async () => {
    expect((await send(put)).result).toEqual({ status: "stored", version: "native-generation-1" });
    restart();
    expect((await send(read)).result).toEqual({
      status: "stored",
      manifest,
      version: "native-generation-1",
    });
    const { response, result } = await send(stream("native-generation-1"));
    expect(response.status).toBe(200);
    expect(result).toEqual({
      status: "stored",
      sha256: digest,
      byteLength: content.length,
      version: "native-generation-1",
    });
    expect(Buffer.from(await response.arrayBuffer())).toEqual(content);
    expect((await send(probe)).result).toEqual(final("native-generation-1"));
    expect((await send(purge)).result).toEqual(removed("native-generation-1"));
    expect(bucket.objects.size).toBe(0);
    expect(store.byKey(target.key)?.manifest).toBeNull();
    restart();
    expect((await send(read)).result).toEqual({ status: "missing" });
    expect((await send(stream("native-generation-1"))).result).toEqual({ status: "missing" });
    expect((await send(purge)).result).toEqual(removed("native-generation-1", "absent"));
    expect((await send(put)).result).toEqual({ status: "duplicate" });
    expect((await send({ ...put, attemptId: otherAttempt })).result).toEqual(conflict);
    expect([bucket.writes, bucket.deletes]).toEqual([1, 1]);
  });

  it("keeps an admitted delayed PUT pending across empty HEAD, restart and duplicate delivery", async () => {
    const started = deferred();
    const release = deferred();
    bucket.beforeWrite = async () => {
      expect(store.byKey(target.key)?.state).toBe("pending");
      started.release();
      await release.done;
    };
    const inFlight = send(put);
    await started.done;
    try {
      expect(await bucket.head(physicalTarget.key)).toBeNull();
      restart();
      expect((await send(probe)).result).toEqual(pending);
      expect((await send(purge)).result).toEqual(retry);
      expect((await send(put)).result).toEqual({ status: "duplicate" });
      expect((await send(settle({ outcome: "not_committed" }))).result).toEqual(retry);
      expect(bucket.deletes).toBe(0);
    } finally {
      release.release();
      expect((await inFlight).response.status).toBe(503);
    }
    expect(bucket.objects.size).toBe(1);
    expect((await send(probe)).result).toEqual(pending);
    expect(
      (await send(settle({ outcome: "committed", version: "native-generation-1" }))).result,
    ).toEqual({ status: "settled" });
    expect((await send(purge)).result).toEqual(removed("native-generation-1"));
    expect(bucket.objects.size).toBe(0);
  });

  it("requires authentic terminal evidence for exactly the lost attempt and its native generation", async () => {
    bucket.loseWriteReply = true;
    expect((await send(put)).response.status).toBe(503);
    restart();
    const proof = { outcome: "committed", version: "native-generation-1" } as const;
    expect((await send(probe)).result).toEqual(pending);
    expect((await send(purge)).result).toEqual(retry);
    expect((await send(settle(proof), { credential: "producer" })).response.status).toBe(401);
    expect((await send(settle(proof, otherAttempt))).result).toEqual(conflict);
    expect((await send(settle({ ...proof, version: "native-generation-2" }))).result).toEqual(
      retry,
    );
    expect((await send(settle(proof))).result).toEqual({ status: "settled" });
    expect((await send(settle(proof))).result).toEqual({ status: "duplicate" });
    expect((await send(probe)).result).toEqual(final(proof.version));
  });

  it("keeps an empty unknown write pending, then durably rejects actual non-commit evidence", async () => {
    bucket.loseWriteReply = true;
    bucket.rejectWrite = true;
    expect((await send(put)).response.status).toBe(503);
    restart();
    expect(await bucket.head(physicalTarget.key)).toBeNull();
    expect((await send(purge)).result).toEqual(retry);
    expect((await send(settle({ outcome: "not_committed" }))).result).toEqual({
      status: "settled",
    });
    restart();
    expect((await send(settle({ outcome: "not_committed" }))).result).toEqual({
      status: "duplicate",
    });
    expect((await send(probe)).result).toEqual(pending);
    expect((await send(purge)).result).toEqual(retry);
    expect((await send({ ...put, attemptId: otherAttempt })).result).toEqual(conflict);
    expect([bucket.writes, bucket.deletes]).toEqual([1, 0]);
  });

  it("never labels an uncontrolled object final or deletes it", async () => {
    bucket.install(physicalTarget, content);
    expect((await send(probe)).result).toEqual(pending);
    expect((await send(purge)).result).toEqual(retry);
    expect((await send(read)).result).toEqual({ status: "missing" });
    expect((await send(put)).result).toEqual({ status: "rejected" });
    expect((await send(purge)).result).toEqual(retry);
    expect(bucket.objects.size).toBe(1);
    expect(bucket.deletes).toBe(0);
  });

  it("leaves an ETag masquerading as a generation pending", async () => {
    bucket.aliasVersion = true;
    expect((await send(put)).result).toEqual(retry);
    expect(
      (await send(settle({ outcome: "committed", version: "same-content-etag" }))).result,
    ).toEqual(conflict);
    expect((await send(probe)).result).toEqual(pending);
    expect((await send(purge)).result).toEqual(retry);
    expect(bucket.deletes).toBe(0);
  });

  it("refuses a same-content replacement between purge preflight and exact physical removal", async () => {
    await send(put);
    bucket.beforeDelete = async () => {
      bucket.install(physicalTarget, content);
    };
    expect((await send(purge)).result).toEqual(conflict);
    restart();
    expect((await send(probe)).result).toEqual(pending);
    expect((await send(purge)).result).toEqual(conflict);
    expect(await bucket.head(physicalTarget.key)).toMatchObject({
      version: "native-generation-2",
      etag: '"same-content-etag"',
    });
    expect(bucket.deletes).toBe(0);
  });

  it("rejects a same-content replacement during stream open", async () => {
    await send(put);
    bucket.beforeOpen = async () => {
      bucket.install(physicalTarget, content);
    };
    expect((await send(stream("native-generation-1"))).result).toEqual(conflict);
    expect((await send(read)).result).toEqual(conflict);
  });

  it("does not infer authorized purge from unexplained absence of a settled object", async () => {
    await send(put);
    bucket.objects.clear();
    expect((await send(probe)).result).toEqual(pending);
    expect((await send(purge)).result).toEqual(retry);
    expect(store.byKey(target.key)?.state).toBe("stored");
  });

  it("persists read quarantine before deletion and rechecks revoked purge authority", async () => {
    await send(put);
    authorize.mockImplementation(
      async ({ operation }) =>
        operation.kind !== "purge" || store.byKey(target.key)?.state !== "purging",
    );
    expect((await send(purge)).result).toEqual(denied);
    expect(bucket.deletes).toBe(0);
    restart();
    expect((await send(read)).result).toEqual({ status: "missing" });
    expect((await send(stream("native-generation-1"))).result).toEqual({ status: "missing" });
    expect((await send({ ...purge, fence: { ...purge.fence, attempt: 2 } })).result).toEqual(
      denied,
    );
    authorize.mockResolvedValue(true);
    expect((await send(purge)).result).toEqual(removed("native-generation-1"));
  });

  it("recovers physical removal after a lost reply and denies stale authority on the retry", async () => {
    await send(put);
    bucket.afterDelete = async () => {
      throw new Error("synthetic-unknown");
    };
    expect((await send(purge)).response.status).toBe(503);
    expect(bucket.objects.size).toBe(0);
    restart();
    authorize.mockResolvedValue(false);
    expect((await send(purge)).result).toEqual(denied);
    authorize.mockResolvedValue(true);
    expect((await send(purge)).result).toEqual(removed("native-generation-1", "absent"));
    expect(bucket.deletes).toBe(1);
  });

  it("stops its pinned stream when read authority is revoked and cancels the underlying body", async () => {
    await send(put);
    const { response } = await send(stream("native-generation-1"));
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.from(content.subarray(0, 5)));
    authorize.mockResolvedValue(false);
    await expect(reader.read()).rejects.toThrow("CAPTURE_BODY_UNAVAILABLE");
    expect(bucket.cancelCount).toBe(1);
    expect((await send(stream("native-generation-1"))).result).toEqual(denied);
    expect((await send(probe)).result).toEqual(pending);
  });

  it("rejects stale, modified, out-of-scope and replay-namespace requests before a write", async () => {
    expect((await send(put, { timestamp: time - 30_001 })).response.status).toBe(401);
    expect((await send(put, { credential: "wrong" })).response.status).toBe(401);
    expect(
      (await send(put, { signedOperation: { ...put, attemptId: otherAttempt } })).response.status,
    ).toBe(401);
    expect(
      (await send(put, { url: "http://capture.invalid" + captureGatewayPath })).response.status,
    ).toBe(404);
    expect(
      (await send({ ...put, manifest: { ...manifest, objectKey: "replays/test/fake/replay.mp4" } }))
        .response.status,
    ).toBe(401);
    expect(
      (await send({ ...put, manifest: { ...manifest, environment: "dev" } })).response.status,
    ).toBe(401);
    expect(authorize).not.toHaveBeenCalled();
    expect(store.byKey(target.key)).toBeNull();
    expect(bucket.writes).toBe(0);
  });

  it("validates exact bytes and rechecks authority before writing anything", async () => {
    expect(
      (await send(put, { bytes: Uint8Array.from(content, (value) => value ^ 1) })).response.status,
    ).toBe(400);
    expect(
      (await send(put, { bytes: content.subarray(0, 2), declaredSize: content.length })).response
        .status,
    ).toBe(400);
    expect(
      (await send(put, { bytes: Buffer.concat([content, content]), declaredSize: content.length }))
        .response.status,
    ).toBe(400);
    authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await send(put)).result).toEqual(denied);
    expect(store.byKey(target.key)).toBeNull();
    expect(bucket.writes).toBe(0);
  });

  it("refuses wrong binding, generation, or expected length on read and purge", async () => {
    await send(put);
    expect(
      (await send({ ...probe, target: { ...probe.target, familyId: "foreign-family" } })).result,
    ).toEqual(pending);
    expect(
      (await send({ ...purge, target: { ...target, segmentId: "other-segment" } })).result,
    ).toEqual(conflict);
    expect((await send(stream("native-generation-2"))).result).toEqual(conflict);
    expect(
      (await send({ ...stream("native-generation-1"), byteLength: content.length - 1 })).result,
    ).toEqual(conflict);
    expect(bucket.deletes).toBe(0);
  });

  it("fails closed in production, with shared secrets or with a mismatched or missing ledger", async () => {
    expect(() => CaptureGatewayStore.open(join(root, "missing.sqlite"), bucket.bucketId)).toThrow();
    expect(() => CaptureGatewayStore.open(file, "wrong-bucket")).toThrow(
      "CAPTURE_STORE_UNAVAILABLE",
    );
    expect(() =>
      createCaptureGateway({
        store,
        bucket,
        secrets: { ...secrets, producer: secrets.worker },
        authorize,
      }),
    ).toThrow("CAPTURE_GATEWAY_DISABLED");
    vi.stubEnv("NODE_ENV", "production");
    expect(() => createCaptureGateway({ store, bucket, secrets, authorize })).toThrow(
      "CAPTURE_GATEWAY_DISABLED",
    );
    expect((await send(put)).response.status).toBe(404);
    expect(bucket.writes).toBe(0);
  });
});
