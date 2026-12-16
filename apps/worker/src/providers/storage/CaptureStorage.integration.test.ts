import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  capturePhysicalKey,
  createCaptureGateway,
  type CaptureWrite,
} from "../../../../../infra/capture-gateway/gateway";
import {
  captureGatewayPath,
  captureRole,
  decodeCaptureEnvelope,
  encodeCaptureEnvelope,
  signCaptureRequest,
  signCaptureResponse,
  type CaptureOperation,
} from "../../../../../infra/capture-gateway/protocol";
import { CaptureGatewayStore, captureDigest } from "../../../../../infra/capture-gateway/store";
import { CaptureStorageBucket } from "../../../../../infra/capture-storage/bucket";
import type { ChapterCaptureManifest } from "../../../../../packages/validators/src/chapterCapture";

const time = 1_800_000_000_000;
const secrets = { producer: "a".repeat(64), worker: "b".repeat(64), evidence: "c".repeat(64) };
const bytes = Uint8Array.from({ length: 70_000 }, (_, index) => index % 251);
const sha256 = captureDigest(bytes);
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
  firstSampleAt: time - 1_000,
  objectKey: `chapter-egress/v1/test/remote-microphone/${"a".repeat(64)}-synthetic.ogg`,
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
} satisfies ChapterCaptureManifest;
const write: CaptureWrite = {
  attemptId: "ad31b06d-8754-4ad4-8680-c7e9af370a1a",
  key: capturePhysicalKey(manifest.objectKey),
  byteLength: bytes.length,
  sha256,
};
const put = { kind: "put", attemptId: write.attemptId, manifest } as const;
const target = {
  kind: "capture",
  environment: "test",
  key: manifest.objectKey,
  familyId: manifest.familyId,
  recordingId: manifest.recordingId,
  chapterId: manifest.chapterId,
  segmentId: manifest.segmentId,
  egressId: manifest.egressId,
  sha256,
  byteLength: bytes.length,
} as const;
const purge = {
  kind: "purge",
  target,
  fence: { deletionId: "synthetic-deletion", targetId: "synthetic-target", attempt: 1 },
} as const;
const probe = {
  kind: "probe",
  target: { ...target, kind: "capture_probe", sha256: null },
} as const;
const locator = { environment: "test", egressId: manifest.egressId } as const;
const body = (version: string) =>
  ({ kind: "body", locator, version, byteLength: bytes.length }) as const;
const payloadName = write.key.slice("raw/test/".length);

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

describe("private synthetic capture volume through the gateway", () => {
  let root: string;
  let volume: string;
  let raw: string;
  let bucketId: string;
  let bucket: CaptureStorageBucket | undefined;
  let store: CaptureGatewayStore | undefined;
  let handler: ReturnType<typeof createCaptureGateway>;
  const authorize = vi.fn<Parameters<typeof createCaptureGateway>[0]["authorize"]>();

  function open() {
    bucket = CaptureStorageBucket.open(volume, bucketId);
    store = CaptureGatewayStore.open(join(root, "gateway.sqlite"), bucketId);
    handler = createCaptureGateway({ store, bucket, secrets, authorize, now: () => time });
  }

  function close() {
    bucket?.close();
    bucket = undefined;
    store?.close();
    store = undefined;
  }

  function restart() {
    close();
    open();
  }

  beforeEach(async () => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("NODE_ENV", "test");
    root = await mkdtemp(join(tmpdir(), "storytime-capture-storage-"));
    volume = join(root, "volume");
    raw = join(volume, "raw");
    bucketId = CaptureStorageBucket.provision(volume);
    CaptureGatewayStore.provision(join(root, "gateway.sqlite"), bucketId);
    authorize.mockReset().mockResolvedValue(true);
    open();
  });

  afterEach(async () => {
    close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function send(operation: CaptureOperation) {
    const encoded = encodeCaptureEnvelope({ requestId: randomUUID(), timestamp: time, operation });
    const secret = secrets[captureRole(operation.kind)];
    const signature = signCaptureRequest(secret, encoded);
    const upload = operation.kind === "put";
    const response = await handler(
      new Request("https://capture.invalid" + captureGatewayPath, {
        method: "POST",
        headers: {
          "x-capture-request": encoded,
          "x-capture-signature": signature,
          ...(upload && {
            "content-type": "application/octet-stream",
            "content-length": String(bytes.length),
          }),
        },
        ...(upload && { body: Uint8Array.from(bytes) }),
      }),
    );
    const result = response.headers.get("x-capture-result");
    if (result) {
      expect(response.headers.get("x-capture-signature")).toBe(
        signCaptureResponse(secret, signature, response.status, result),
      );
    }
    return { response, result: result ? decodeCaptureEnvelope(result) : null };
  }

  async function writeObject() {
    const { result } = await send(put);
    const object = await bucket!.head(write.key);
    expect(object).not.toBeNull();
    expect(result).toEqual({ status: "stored", version: object!.version });
    return object!;
  }

  function editClosedJournal(edit: (db: import("node:sqlite").DatabaseSync) => void) {
    close();
    const db = new (process.getBuiltinModule("node:sqlite")!.DatabaseSync)(
      join(volume, "storage.sqlite"),
    );
    try {
      edit(db);
    } finally {
      db.close();
    }
  }

  it("hashes pinned bytes, quarantines an open stream and verifies physical purge after restart", async () => {
    const { version } = await writeObject();
    expect(await readdir(raw)).toEqual([payloadName]);
    expect(captureDigest(await readFile(join(raw, payloadName)))).toBe(sha256);
    restart();
    expect((await send({ kind: "manifest", locator })).result).toMatchObject({ version });
    const complete = await send(body(version));
    expect(captureDigest(new Uint8Array(await complete.response.arrayBuffer()))).toBe(sha256);
    const openStream = (await send(body(version))).response.body!.getReader();
    const firstChunk = (await openStream.read()).value!;
    expect(captureDigest(firstChunk)).toBe(captureDigest(bytes.subarray(0, 64 * 1024)));
    authorize.mockImplementation(
      async ({ operation }) =>
        operation.kind !== "purge" || store!.byKey(target.key)?.state !== "purging",
    );
    expect((await send(purge)).result).toEqual({ status: "lease_lost" });
    expect(await readdir(raw)).toEqual([payloadName]);
    expect((await send(body(version))).result).toEqual({ status: "missing" });
    await expect(openStream.read()).rejects.toThrow("CAPTURE_BODY_UNAVAILABLE");
    authorize.mockResolvedValue(true);
    expect((await send(purge)).result).toEqual({
      status: "deleted",
      version,
      fenced: true,
      settled: true,
      absent: true,
    });
    expect(await readdir(raw)).toEqual([]);
    await expect(readFile(join(raw, payloadName))).rejects.toMatchObject({ code: "ENOENT" });
    restart();
    expect((await send(purge)).result).toMatchObject({ status: "absent", version });
    expect((await send(put)).result).toEqual({ status: "duplicate" });
    expect((await send({ ...put, attemptId: randomUUID() })).result).toEqual({
      status: "conflict",
    });
    await expect(bucket!.putIfAbsent(write, bytes)).rejects.toThrow("CAPTURE_STORAGE_UNAVAILABLE");
    expect(await readdir(raw)).toEqual([]);
  });

  it("keeps a delayed write pending and settles a lost successful reply from its exact receipt", async () => {
    const started = barrier();
    const release = barrier();
    vi.spyOn(bucket!, "putIfAbsent").mockImplementationOnce(async (targetWrite, content) => {
      started.release();
      await release.ready;
      await bucket!.putIfAbsent(targetWrite, content);
      throw new Error("synthetic reply loss");
    });
    const inFlight = send(put);
    await started.ready;
    try {
      restart();
      expect(await readdir(raw)).toEqual([]);
      expect((await send(probe)).result).toEqual({ status: "provider_pending" });
      expect((await send(purge)).result).toEqual({ status: "retryable" });
      expect((await send(put)).result).toEqual({ status: "duplicate" });
      expect(
        (
          await send({
            kind: "settle",
            key: target.key,
            attemptId: write.attemptId,
            evidence: { outcome: "not_committed" },
          })
        ).result,
      ).toEqual({ status: "retryable" });
    } finally {
      release.release();
      expect((await inFlight).response.status).toBe(503);
    }
    restart();
    expect((await send(probe)).result).toEqual({ status: "provider_pending" });
    const evidence = bucket!.terminalEvidence(write);
    expect(evidence).toMatchObject({ outcome: "committed" });
    expect(bucket!.terminalEvidence({ ...write, byteLength: write.byteLength - 1 })).toBeNull();
    expect(bucket!.terminalEvidence({ ...write, attemptId: randomUUID() })).toBeNull();
    const settle = { kind: "settle", key: target.key, attemptId: write.attemptId } as const;
    expect(
      (await send({ ...settle, evidence: { outcome: "committed", version: randomUUID() } })).result,
    ).toEqual({ status: "retryable" });
    expect((await send({ ...settle, evidence: evidence! })).result).toEqual({ status: "settled" });
    expect((await send(probe)).result).toMatchObject({ status: "provider_final" });
    expect((await send(purge)).result).toMatchObject({ status: "deleted" });
    expect(await readdir(raw)).toEqual([]);
  });

  it("uses distinct generations for identical content and refuses an ETag or another generation", async () => {
    const first = await writeObject();
    const other = {
      ...write,
      key: capturePhysicalKey("another-synthetic-capture"),
      attemptId: randomUUID(),
    };
    const duplicate = await bucket!.putIfAbsent(write, bytes);
    expect(duplicate).toEqual({ outcome: "committed", object: first });
    const second = await bucket!.putIfAbsent(other, bytes);
    expect(second.outcome).toBe("committed");
    if (second.outcome !== "committed") throw new Error("synthetic write failed");
    expect(second.object.etag).toBe(first.etag);
    expect(second.object.version).not.toBe(first.version);
    expect(await bucket!.deleteVersion(write.key, second.object.version)).toBe("conflict");
    expect(await bucket!.deleteVersion(write.key, first.etag)).toBe("conflict");
    expect(await bucket!.openVersion(write.key, second.object.version)).toBeNull();
    expect((await send(purge)).result).toMatchObject({ status: "deleted" });
    await expect(bucket!.putIfAbsent({ ...other, key: write.key }, bytes)).rejects.toThrow();
    expect(await bucket!.head(other.key)).toEqual(second.object);
    expect(await bucket!.deleteVersion(other.key, second.object.version)).toBe("deleted");
    expect(await readdir(raw)).toEqual([]);
  });

  it("recovers a writing journal and removes a partial file before confirming rejection", async () => {
    await writeObject();
    // Stage the durable state left by a process stopped before committing a PUT.
    editClosedJournal((db) => db.prepare("UPDATE objects SET state = 'writing'").run());
    await writeFile(join(raw, payloadName), bytes.subarray(0, 25));
    open();
    expect(await readdir(raw)).toEqual([]);
    expect(await bucket!.head(write.key)).toBeNull();
    expect(bucket!.terminalEvidence(write)).toEqual({ outcome: "not_committed" });
    expect(await bucket!.putIfAbsent(write, bytes)).toEqual({ outcome: "not_committed" });
    expect(await bucket!.verifyTerminalWrite(write, { outcome: "not_committed" })).toBe(true);
    restart();
    expect(await readdir(raw)).toEqual([]);
    expect((await send(purge)).result).toEqual({ status: "retryable" });
  });

  it("requires fresh purge authority if a crash precedes unlink and settles if unlink already happened", async () => {
    const { version } = await writeObject();
    authorize.mockImplementation(async () => store!.byKey(target.key)?.state !== "purging");
    expect((await send(purge)).result).toEqual({ status: "lease_lost" });
    const stagedDelete = () =>
      editClosedJournal((db) => db.prepare("UPDATE objects SET state = 'deleting'").run());
    stagedDelete();
    open();
    expect(await readdir(raw)).toEqual([payloadName]);
    expect((await send(purge)).result).toEqual({ status: "lease_lost" });
    stagedDelete();
    await unlink(join(raw, payloadName));
    open();
    expect(await bucket!.head(write.key)).toBeNull();
    expect((await send(purge)).result).toEqual({ status: "lease_lost" });
    authorize.mockResolvedValue(true);
    expect((await send(purge)).result).toEqual({
      status: "absent",
      version,
      fenced: true,
      settled: true,
      absent: true,
    });
    expect(await readdir(raw)).toEqual([]);
  });

  it("fails closed for another writer, a foreign binding, stray bytes and a production environment", async () => {
    expect(() => CaptureStorageBucket.open(volume, bucketId)).toThrow();
    close();
    expect(() => CaptureStorageBucket.open(volume, randomUUID())).toThrow(
      "CAPTURE_STORAGE_UNAVAILABLE",
    );
    await writeFile(join(raw, "untracked-partial"), bytes.subarray(0, 1));
    expect(() => CaptureStorageBucket.open(volume, bucketId)).toThrow(
      "CAPTURE_STORAGE_UNAVAILABLE",
    );
    await unlink(join(raw, "untracked-partial"));
    open();
    await expect(bucket!.head("replay/test/example")).rejects.toThrow(
      "CAPTURE_STORAGE_UNAVAILABLE",
    );
    vi.stubEnv("APP_ENV", "production");
    expect(() => CaptureStorageBucket.open(volume, bucketId)).toThrow(
      "CAPTURE_STORAGE_UNAVAILABLE",
    );
    expect((await send(put)).response.status).toBe(404);
    expect(await readdir(raw)).toEqual([]);
  });
});
