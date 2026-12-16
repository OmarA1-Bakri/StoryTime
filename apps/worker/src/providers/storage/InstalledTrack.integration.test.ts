import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  capturePhysicalKey,
  createCaptureGateway,
  type CaptureGatewayBucket,
} from "../../../../../infra/capture-gateway/gateway";
import {
  captureGatewayNamespace,
  captureGatewayPath,
  captureKey,
  encodeCaptureEnvelope,
  signCaptureRequest,
} from "../../../../../infra/capture-gateway/protocol";
import { CaptureGatewayStore } from "../../../../../infra/capture-gateway/store";
import {
  path as mutationPath,
  namespace,
  sign,
} from "../../../../../infra/replay-mutations/protocol";
import mutationHandler from "../../../../../infra/replay-mutations/worker";
import { replayHeader, replayReaderPath } from "../../../../../infra/replay-reader/protocol";
import reader from "../../../../../infra/replay-reader/worker";
import type { ChapterCaptureManifest } from "../../../../../packages/validators/src/chapterCapture";
import { chapterPurgeClaimSchema } from "../../../../../packages/validators/src/chapterPurge";
import { hostedReplayFactory } from "../../hostedBeta";
import { runChapterCaptureImport } from "../../jobs/chapterCaptureImport";
import { runChapterPurgePass } from "../../jobs/chapterPurge";
import type { ChapterPurgeClient } from "../chapterPurgeClient";
import { HostedChapterCapture } from "./HostedChapterCapture";
import type { PrivateR2ReplayWriteBucket } from "./R2ReplayWriter";
import { SqliteReplayMutationStore } from "./SqliteReplayMutationStore";

const mutationKey = "d".repeat(64);
const readerKey = "e".repeat(64);
const secrets = { producer: "a".repeat(64), worker: "b".repeat(64), evidence: "c".repeat(64) };
const body = Buffer.from("synthetic adult track");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const digest = sha256(body);
const prefix = "chapter-egress/v1/test/remote-microphone/" + "a".repeat(64);
const key = prefix + "-synthetic.ogg";
const rawKey = capturePhysicalKey(key);

function syntheticBuckets() {
  const objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; version: string }>();
  let generation = 0;
  const store = (key: string, bytes: Uint8Array) =>
    objects.set(key, { bytes: Uint8Array.from(bytes), version: "generation-" + ++generation });
  const metadata = (key: string) => {
    const object = objects.get(key);
    return (
      object && {
        key,
        version: object.version,
        etag: "same-content-etag",
        byteLength: object.bytes.length,
        sha256: sha256(object.bytes),
      }
    );
  };
  const head = (key: string) => {
    const object = metadata(key);
    return (
      object && {
        key,
        version: object.version,
        httpEtag: '"same-content-etag"',
        size: object.byteLength,
        checksums: { sha256: Uint8Array.from(Buffer.from(object.sha256, "hex")).buffer },
      }
    );
  };
  const capture: CaptureGatewayBucket = {
    namespace: captureGatewayNamespace,
    bucketId: "synthetic-bucket",
    head: async (key) => metadata(key) ?? null,
    putIfAbsent: async (write, bytes) => {
      if (objects.has(write.key)) return { outcome: "not_committed" };
      store(write.key, bytes);
      return { outcome: "committed", object: metadata(write.key)! };
    },
    openVersion: async (key, version) => {
      const object = metadata(key);
      if (object?.version !== version) return null;
      return { ...object, body: new Response(objects.get(key)!.bytes).body! };
    },
    deleteVersion: async (key, version) => {
      const object = metadata(key);
      if (!object) return "missing";
      if (object.version !== version) return "conflict";
      objects.delete(key);
      return "deleted";
    },
    verifyTerminalWrite: async () => false,
  };
  const replay: PrivateR2ReplayWriteBucket & { delete(key: string): Promise<void> } = {
    head: async (key) => head(key) ?? null,
    get: async (key, { onlyIf, range }) => {
      const object = head(key);
      if (!object || object.httpEtag !== '"' + onlyIf.etagMatches + '"') return null;
      const bytes = objects.get(key)!.bytes.slice(range.offset, range.offset + range.length);
      return { ...object, range, body: new Response(bytes).body! };
    },
    put: async (key, bytes, options) => {
      expect(options.onlyIf.get("if-none-match")).toBe("*");
      expect(options.sha256).toBe(sha256(bytes));
      if (objects.has(key)) return null;
      store(key, bytes);
      return head(key)!;
    },
    delete: async (key) => {
      objects.delete(key);
    },
  };
  return { capture, replay, objects };
}

it("imports, reads and independently purges the two physical track copies", async () => {
  const root = mkdtempSync(join(tmpdir(), "storytime-installed-track-"));
  const buckets = syntheticBuckets();
  const capturePath = join(root, "capture.sqlite");
  const replayPath = join(root, "replay.sqlite");
  const stop = new AbortController().signal;
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  let captureStore: CaptureGatewayStore | undefined;
  let hosted: ReturnType<NonNullable<ReturnType<typeof hostedReplayFactory>>> | undefined;
  try {
    CaptureGatewayStore.provision(capturePath, buckets.capture.bucketId);
    captureStore = CaptureGatewayStore.open(capturePath, buckets.capture.bucketId);
    SqliteReplayMutationStore.provision(replayPath);
    const permit = vi.fn<Parameters<typeof createCaptureGateway>[0]["authorize"]>(async () => true);
    const gateway = createCaptureGateway({
      store: captureStore,
      bucket: buckets.capture,
      secrets,
      authorize: permit,
    });
    const source = new HostedChapterCapture({
      origin: "https://capture.invalid",
      environment: "test",
      secret: secrets.worker,
      send: async (url, init) => gateway(new Request(url, init)),
    });
    const open = hostedReplayFactory(
      {
        APP_ENV: "test",
        NODE_ENV: "test",
        STORYTIME_CHAPTER_PURGE: "1",
        CONVEX_SITE_URL: "https://synthetic.convex.site",
        STORYTIME_HOSTED_REPLAY: "isolated-preview",
        STORYTIME_REPLAY_MUTATION_URL: "https://mutation.invalid",
        STORYTIME_REPLAY_MUTATION_KEY: mutationKey,
        STORYTIME_REPLAY_LEDGER_PATH: replayPath,
      },
      async (url, init) =>
        mutationHandler.fetch(new Request(url, init), {
          APP_ENV: "test",
          STORYTIME_REPLAY_MUTATION_KEY: mutationKey,
          REPLAY_BUCKET: buckets.replay,
        }),
    )!;
    hosted = open();
    const storage = hosted.storage;
    const identity = {
      environment: "test",
      familyId: "synthetic-family",
      chapterId: "synthetic-chapter",
      callId: "synthetic-call",
      recordingId: "synthetic-recording",
      segmentId: "synthetic-segment",
      egressId: "EG_adult",
      participantSid: "PA_adult",
      trackSid: "TR_adult",
      generation: 1,
      transportAttempt: 1,
      authorityVersion: 1,
      role: "remote",
      source: "microphone",
      objectKey: key,
    } as const;
    const manifest = {
      ...identity,
      schemaVersion: 1,
      firstSampleAt: 1000,
      expectation: {
        kind: "audio",
        codec: "opus",
        container: "ogg",
        timebase: "1/48000",
        durationMs: 1000,
        durationToleranceMs: 0,
        sizeBytes: body.length,
        sha256: digest,
      },
    } satisfies ChapterCaptureManifest;
    const envelope = encodeCaptureEnvelope({
      requestId: "ad31b06d-8754-4ad4-8680-c7e9af370a1a",
      timestamp: Date.now(),
      operation: { kind: "put", attemptId: "306717d8-42a0-478f-a798-0f60088a2ac1", manifest },
    });
    const produced = await gateway(
      new Request("https://capture.invalid" + captureGatewayPath, {
        method: "POST",
        headers: {
          "x-capture-request": envelope,
          "x-capture-signature": signCaptureRequest(secrets.producer, envelope),
          "content-type": "application/octet-stream",
          "content-length": String(body.length),
        },
        body: Uint8Array.from(body),
      }),
    );
    expect(produced.status).toBe(204);
    expect(await buckets.capture.head(rawKey)).toMatchObject({
      version: "generation-1",
      sha256: digest,
    });
    expect(await buckets.replay.head(key)).toBeNull();

    const admit = vi.fn(async () => "admitted" as const);
    expect(
      await runChapterCaptureImport(
        {
          ...identity,
          objectKeyPrefix: prefix,
          recordingStartedAt: 1000,
          recordingStoppedAt: 2000,
          file: { sizeBytes: body.length, durationMs: 1000 },
        },
        { source, storage, reserve: async () => "synthetic-intent", admit },
      ),
    ).toEqual({ status: "sealed", disposition: "admitted" });

    // The empty admission marker consumes its own generation before the installed object.
    const installed = { key, version: "generation-3", byteLength: body.length, sha256: digest };
    expect(admit).toHaveBeenCalledWith(
      "synthetic-intent",
      expect.objectContaining({ objectKey: key, objectVersion: installed.version }),
      expect.any(AbortSignal),
    );
    const read = await storage.readPinned(installed, { signal: stop });
    const chunks: Buffer[] = [];
    for await (const chunk of read) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(body);
    await expect(storage.readPinned({ ...installed, version: "generation-1" })).rejects.toThrow();

    for (const privateKey of [key, rawKey]) {
      for (const method of ["HEAD", "GET"]) {
        const response = await reader.fetch(
          new Request("https://reader.invalid" + replayReaderPath, {
            method,
            headers: { authorization: "Bearer " + readerKey, [replayHeader.key]: privateKey },
          }),
          {
            APP_ENV: "test",
            STORYTIME_REPLAY_READER_KEY: readerKey,
            REPLAY_BUCKET: buckets.replay,
          },
        );
        expect(response.status).toBe(400);
      }
    }

    const fence = { deletionId: "synthetic-deletion", targetId: "installed-track", attempt: 1 };
    const installedClaim = chapterPurgeClaimSchema.parse({
      fence,
      target: {
        kind: "object",
        key,
        versionId: installed.version,
        sha256: digest,
        byteLength: body.length,
      },
    });
    const rawClaim = chapterPurgeClaimSchema.parse({
      fence: { ...fence, targetId: "raw-track" },
      target: {
        kind: "capture",
        key,
        environment: "test",
        familyId: manifest.familyId,
        chapterId: manifest.chapterId,
        recordingId: manifest.recordingId,
        segmentId: manifest.segmentId,
        egressId: manifest.egressId,
        sha256: digest,
        byteLength: body.length,
      },
    });
    let nextClaim = installedClaim;
    const queue = {
      listReady: async () => [fence.deletionId],
      claim: vi.fn(async () => nextClaim),
      heartbeat: async () => true,
      authorize: vi.fn<ChapterPurgeClient["authorize"]>(async () => true),
      commit: vi.fn<ChapterPurgeClient["commit"]>(async () => "committed"),
      reconcile: async () => "purging" as const,
    } satisfies ChapterPurgeClient;
    const report = vi.fn();
    const dependencies = { queue, storage, captureClosure: source };
    expect(await runChapterPurgePass(dependencies, stop, report)).toBe(true);
    expect(queue.commit).toHaveBeenNthCalledWith(
      1,
      { fence: installedClaim.fence, outcome: "deleted" },
      stop,
    );
    expect(queue.authorize).toHaveBeenCalledWith(
      { fence: installedClaim.fence, versionId: installed.version },
      stop,
    );
    expect(await buckets.replay.head(key)).toBeNull();
    expect(await buckets.capture.head(rawKey)).toMatchObject({ version: "generation-1" });

    nextClaim = rawClaim;
    expect(await runChapterPurgePass(dependencies, stop, report)).toBe(true);
    expect(queue.commit).toHaveBeenNthCalledWith(
      2,
      { fence: rawClaim.fence, outcome: "deleted" },
      stop,
    );
    expect(queue.authorize).toHaveBeenCalledWith({ fence: rawClaim.fence, versionId: null }, stop);
    expect(permit).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: { kind: "purge", fence: rawClaim.fence, target: rawClaim.target },
      }),
    );
    expect(report).not.toHaveBeenCalled();
    expect(await buckets.capture.head(rawKey)).toBeNull();
    expect(await buckets.replay.head(key)).toBeNull();
    expect(captureStore.byKey(key)?.state).toBe("purged");

    hosted.close();
    hosted = undefined;
    hosted = open();
    async function* bytes() {
      yield body;
    }
    await expect(hosted.storage.createImmutable(key, bytes(), installed)).rejects.toThrow(
      "PRIVATE_REPLAY_KEY_CONFLICT",
    );
    expect(await hosted.storage.head(key)).toBeNull();
  } finally {
    hosted?.close();
    captureStore?.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it("rejects lookalike and other namespaces before touching storage", async () => {
  const { replay, objects } = syntheticBuckets();
  const head = vi.spyOn(replay, "head");
  const time = String(Date.now());
  const id = "306717d8-42a0-478f-a798-0f60088a2ac1";
  for (const invalid of [
    rawKey,
    key.replace("/test/", "/development/"),
    key.replace("/test/", "/production/"),
    key.replace("/v1/", "/v2/"),
    key.replace("remote-microphone", "adult-microphone"),
    key.replace("remote-microphone", "remote-screen"),
    prefix + "-",
    prefix + "-invalid/synthetic.ogg",
    prefix + "-%2e%2e",
    prefix + "-" + "a".repeat(1024),
  ]) {
    expect(captureKey.safeParse(invalid).success).toBe(false);
    const request = new Request("https://mutation.invalid" + mutationPath, {
      method: "POST",
      headers: {
        "x-operation": "head",
        "x-key": invalid,
        "x-id": id,
        "x-time": time,
        "x-signature": sign(mutationKey, [namespace, "head", invalid, id, time, ""]),
      },
    });
    expect(
      (
        await mutationHandler.fetch(request, {
          APP_ENV: "test",
          STORYTIME_REPLAY_MUTATION_KEY: mutationKey,
          REPLAY_BUCKET: replay,
        })
      ).status,
    ).toBe(503);
  }
  expect(head).not.toHaveBeenCalled();
  expect(objects.size).toBe(0);
});
