import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCaptureGateway,
  type CaptureGatewayBucket,
  type CaptureObject,
} from "../../../../../infra/capture-gateway/gateway";
import {
  captureEnvelope,
  captureEnvelopeHeader,
  captureGatewayNamespace,
  captureGatewayPath,
  captureResultHeader,
  captureSignatureHeader,
  decodeCaptureEnvelope,
  encodeCaptureEnvelope,
  signCaptureRequest,
  signCaptureResponse,
  type CaptureOperation,
} from "../../../../../infra/capture-gateway/protocol";
import { CaptureGatewayStore } from "../../../../../infra/capture-gateway/store";
import { createChapterRetentionClient } from "../chapterRetentionClient";
import {
  runChapterCaptureImport,
  type ChapterCaptureManifest,
} from "../../jobs/chapterCaptureImport";
import { HostedChapterCapture } from "./HostedChapterCapture";
import { LocalPrivateReplayStorage } from "./PrivateReplayStorage";

const bytes = Buffer.from("synthetic test-only stopped segment");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const locator = { environment: "test", egressId: "EG_demo" } as const;
const identity = {
  ...locator,
  familyId: "family",
  chapterId: "chapter",
  recordingId: "recording",
  segmentId: "segment",
};
const binding = {
  ...identity,
  callId: "call",
  role: "remote",
  source: "microphone",
  participantSid: "PA_demo",
  trackSid: "TR_demo",
  generation: 2,
  transportAttempt: 3,
  authorityVersion: 4,
} as const;
const prefix = "chapter-egress/v1/test/remote-microphone/" + "a".repeat(64);
const objectKey = prefix + "-output.ogg";
const manifest: ChapterCaptureManifest = {
  ...binding,
  objectKey,
  schemaVersion: 1,
  firstSampleAt: 5107,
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
};
const candidate = {
  ...binding,
  objectKey,
  objectKeyPrefix: prefix,
  recordingStartedAt: 5000,
  recordingStoppedAt: 6500,
  file: { sizeBytes: bytes.length, durationMs: 1000 },
};
const target = {
  ...identity,
  kind: "capture",
  key: objectKey,
  byteLength: bytes.length,
  sha256,
} as const;
const probe = { ...target, kind: "capture_probe", sha256: null } as const;
const fence = { deletionId: "deletion", targetId: "target", attempt: 2 };
const version = "native-generation";
const origin = "https://capture.example.test";
const allow = async () => true;
const signal = () => new AbortController().signal;
const secrets = {
  worker: randomBytes(32).toString("hex"),
  producer: randomBytes(32).toString("hex"),
  evidence: randomBytes(32).toString("hex"),
};
const config = { environment: "test", origin, secret: secrets.worker } as const;

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let root: string;
let store: CaptureGatewayStore;
let storage: LocalPrivateReplayStorage;
let bucket: CaptureGatewayBucket;
let gateway: ReturnType<typeof createCaptureGateway>;
let client: HostedChapterCapture;
let current: CaptureObject | null;
let events: string[];
let allowed: boolean;
let gatewayAllowed: boolean;
let send: typeof fetch;
const reserve = vi.fn(async (_manifest: ChapterCaptureManifest) => {
  events.push("reserve");
  return allowed ? "intent" : null;
});
const admit = vi.fn(async () => {
  events.push("admit");
  return "admitted" as const;
});
function run(source = client, stop = signal(), input: unknown = candidate) {
  return runChapterCaptureImport(input, { storage, source, reserve, admit }, stop);
}
function operationOf(request: Request) {
  return captureEnvelope.parse(
    decodeCaptureEnvelope(request.headers.get(captureEnvelopeHeader) ?? ""),
  ).operation;
}

async function publish(input = manifest) {
  const operation: CaptureOperation = { kind: "put", attemptId: randomUUID(), manifest: input };
  const encoded = encodeCaptureEnvelope({
    requestId: randomUUID(),
    timestamp: Date.now(),
    operation,
  });
  return gateway(
    new Request(origin + captureGatewayPath, {
      method: "POST",
      headers: {
        [captureEnvelopeHeader]: encoded,
        [captureSignatureHeader]: signCaptureRequest(secrets.producer, encoded),
        "content-type": "application/octet-stream",
        "content-length": String(bytes.length),
      },
      body: bytes,
    }),
  );
}

beforeEach(async () => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), "storytime-capture-transport-"));
  storage = new LocalPrivateReplayStorage({ rootDirectory: join(root, "retained") });
  const path = join(root, "capture.sqlite");
  CaptureGatewayStore.provision(path, "fixture");
  store = CaptureGatewayStore.open(path, "fixture");
  current = null;
  allowed = true;
  gatewayAllowed = true;
  events = [];
  bucket = {
    namespace: captureGatewayNamespace,
    bucketId: "fixture",
    async putIfAbsent(write, body) {
      if (current || !bytes.equals(body)) throw new Error("unexpected write");
      current = {
        key: write.key,
        byteLength: write.byteLength,
        sha256: write.sha256,
        version,
        etag: "same-etag",
      };
      return { outcome: "committed", object: current };
    },
    async head(key) {
      return current?.key === key ? current : null;
    },
    async openVersion(key, pin) {
      if (!current || current.key !== key || pin !== current.version) return null;
      return {
        ...current,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      };
    },
    async deleteVersion(key, pin) {
      if (!current || current.key !== key || current.version !== pin) return "conflict";
      current = null;
      return "deleted";
    },
    async verifyTerminalWrite() {
      return false;
    },
  };
  gateway = createCaptureGateway({
    store,
    bucket,
    secrets,
    async authorize({ operation }) {
      if (operation.kind !== "purge") return gatewayAllowed;
      return (
        gatewayAllowed &&
        operation.fence.attempt === fence.attempt &&
        operation.fence.targetId === fence.targetId &&
        operation.fence.deletionId === fence.deletionId
      );
    },
  });
  send = async (url, init) => {
    const request = new Request(url, init);
    events.push(operationOf(request).kind);
    return gateway(request);
  };
  client = new HostedChapterCapture({ ...config, send });
});

afterEach(async () => {
  store?.close();
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});

// Simulate malformed but correctly signed service replies independently of gateway checks.
function withReply(
  kind: CaptureOperation["kind"],
  replace: (result: unknown) => unknown,
  body?: () => ReadableStream<Uint8Array>,
) {
  return new HostedChapterCapture({
    ...config,
    send: async (url, init) => {
      const request = new Request(url, init);
      const response = await gateway(request);
      if (operationOf(request).kind !== kind) return response;
      const result = decodeCaptureEnvelope(response.headers.get(captureResultHeader) ?? "");
      const encoded = encodeCaptureEnvelope(replace(result));
      const headers = new Headers(response.headers);
      headers.set(captureResultHeader, encoded);
      headers.set(
        captureSignatureHeader,
        signCaptureResponse(
          secrets.worker,
          request.headers.get(captureSignatureHeader) ?? "",
          response.status,
          encoded,
        ),
      );
      if (body) await response.body?.cancel();
      return new Response(body ? body() : response.body, { status: response.status, headers });
    },
  });
}

describe("authenticated test capture", () => {
  it("imports a registered gateway manifest and admits only the installed generation", async () => {
    expect((await publish()).status).toBe(204);
    expect(current?.key).toMatch(/^raw\/test\/[a-f0-9]{64}$/);
    const requests: unknown[] = [];
    const queue = createChapterRetentionClient(
      "https://fixture.convex.site",
      randomBytes(32).toString("hex"),
      async (url, init) => {
        const request = new Request(url, init);
        const action = new URL(request.url).pathname.split("/").pop();
        switch (action) {
          case "capture-list":
            return Response.json({ candidates: [candidate], cursor: null });
          case "capture-reserve":
          case "capture-admit":
            events.push(action);
            requests.push(await request.json());
            return Response.json(action === "capture-reserve" ? "intent" : "admitted");
          default:
            return new Response(null, { status: 404 });
        }
      },
    );
    const page = await queue.listCapture(null, signal());
    expect(
      await runChapterCaptureImport(page.candidates[0], {
        storage,
        source: client,
        reserve: queue.reserve,
        admit: queue.admit,
      }),
    ).toEqual({ status: "sealed", disposition: "admitted" });
    expect(events).toEqual([
      "manifest",
      "capture-reserve",
      "capture-reserve",
      "body",
      "capture-admit",
    ]);
    const installed = await storage.head(objectKey);
    expect(installed).toMatchObject({ sha256, byteLength: bytes.length });
    expect(installed?.version).not.toBe(version);
    expect(requests).toEqual([
      { manifest },
      { manifest },
      {
        intentId: "intent",
        metadata: expect.objectContaining({
          objectKey,
          objectVersion: installed?.version,
          firstSampleAt: 5107,
          expectation: manifest.expectation,
        }),
      },
    ]);
    events = [];
    expect(await run()).toMatchObject({ status: "sealed" });
    expect(events).toEqual(["manifest", "reserve", "reserve", "admit"]);
  });

  it("does not reuse a signed response across requests in the same millisecond", async () => {
    await publish();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    let previous: Response | undefined;
    try {
      const source = new HostedChapterCapture({
        ...config,
        send: async (url, init) => (previous ??= await send(url, init)),
      });
      expect(await source.loadManifest(locator, signal())).toEqual(manifest);
      await expect(source.loadManifest(locator, signal())).rejects.toThrow(
        "chapter_capture_gateway_unavailable",
      );
      await expect(source.openBody(locator, bytes.length, signal())).rejects.toThrow(
        "chapter_capture_gateway_unavailable",
      );
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { familyId: "other" },
    { generation: 1 },
    { trackSid: "TR_other" },
    { authorityVersion: 3 },
    { recordingStartedAt: 5108 },
    { file: { durationMs: 1000, sizeBytes: bytes.length + 1 } },
  ])("rejects registered binding or timing drift %# before reserve", async (change) => {
    await publish();
    expect(await run(client, signal(), { ...candidate, ...change })).toEqual({
      status: "held",
      code: "manifest_mismatch",
    });
    expect(events).toEqual(["manifest"]);
  });

  it("holds a missing measured first sample and a denied reserve without opening bytes", async () => {
    await publish();
    const missing = withReply("manifest", () => ({
      status: "stored",
      version,
      manifest: { ...manifest, firstSampleAt: undefined },
    }));
    expect(await run(missing)).toEqual({ status: "held", code: "manifest_mismatch" });
    expect(reserve).not.toHaveBeenCalled();
    allowed = false;
    expect(await run()).toEqual({ status: "held", code: "authority_unavailable" });
    expect(events).not.toContain("body");
  });

  it("rejects an identical-byte and ETag replacement at the pinned read and purge", async () => {
    await publish();
    reserve.mockImplementationOnce(async () => {
      current = { ...current!, version: "replacement" };
      return "intent";
    });
    expect(await run()).toMatchObject({ status: "held" });
    expect(admit).not.toHaveBeenCalled();
    expect(await client.inspectExact(probe, signal())).toEqual({ status: "provider_pending" });
    expect(await client.closeExact(target, allow, signal(), fence)).toBe("conflict");
    expect(current?.version).toBe("replacement");
  });

  it.each([{ version: "another" }, { sha256: "b".repeat(64) }, { byteLength: bytes.length + 1 }])(
    "rejects signed body metadata drift %#",
    async (change) => {
      await publish();
      const source = withReply("body", () => ({
        status: "stored",
        version,
        sha256,
        byteLength: bytes.length,
        ...change,
      }));
      expect(await run(source)).toEqual({ status: "held", code: "body_mismatch" });
      expect(await storage.head(objectKey)).toBeNull();
      expect(admit).not.toHaveBeenCalled();
    },
  );

  it.each([Buffer.alloc(bytes.length), bytes.subarray(1), Buffer.concat([bytes, bytes])])(
    "verifies actual response size and digest %#",
    async (data) => {
      await publish();
      const source = withReply(
        "body",
        (result) => result,
        () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue(data);
              controller.close();
            },
          }),
      );
      expect(await run(source)).toEqual({ status: "held", code: "body_mismatch" });
      expect(await storage.head(objectKey)).toBeNull();
      expect(admit).not.toHaveBeenCalled();
    },
  );

  it("cancels the blocked response stream and never admits a partial write", async () => {
    await publish();
    const entered = barrier();
    const cancelled = vi.fn();
    const stop = new AbortController();
    const source = withReply(
      "body",
      (result) => result,
      () =>
        new ReadableStream(
          {
            pull() {
              entered.release();
            },
            cancel: cancelled,
          },
          { highWaterMark: 0 },
        ),
    );
    const running = run(source, stop.signal);
    await entered.promise;
    stop.abort();
    expect(await running).toEqual({ status: "held", code: "cancelled" });
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(await storage.head(objectKey)).toBeNull();
    expect(admit).not.toHaveBeenCalled();
  });

  it("isolates the request and rejects response substitution or a different service key", async () => {
    await publish();
    const other = new HostedChapterCapture({ ...config, secret: secrets.producer, send });
    expect(await run(other)).toEqual({ status: "held", code: "dependency_unavailable" });
    const tampered = new HostedChapterCapture({
      ...config,
      send: async (url, init) => {
        expect(url).toBe(origin + captureGatewayPath);
        expect(init).toMatchObject({
          method: "POST",
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
        });
        const response = await send(url, init);
        response.headers.set(captureResultHeader, encodeCaptureEnvelope({ status: "missing" }));
        return response;
      },
    });
    expect(await run(tampered)).toEqual({ status: "held", code: "dependency_unavailable" });
    expect(reserve).not.toHaveBeenCalled();
  });

  it("rejects unsafe configuration, cross-namespace keys and production changes before dispatch", async () => {
    for (const invalid of [
      "http://capture.test",
      origin + "/path",
      origin + "?key=value",
      "https://user@capture.test",
    ]) {
      expect(() => new HostedChapterCapture({ ...config, origin: invalid, send })).toThrow(
        "chapter_capture_gateway_disabled",
      );
    }
    expect(await client.inspectExact({ ...probe, key: "replays/test/another" }, signal())).toEqual({
      status: "provider_pending",
    });
    vi.stubEnv("NODE_ENV", "production");
    expect(() => new HostedChapterCapture({ ...config, send })).toThrow(
      "chapter_capture_gateway_disabled",
    );
    await expect(client.loadManifest(locator, signal())).rejects.toThrow(
      "chapter_capture_gateway_unavailable",
    );
    expect(events).toEqual([]);
  });
});

describe("authenticated raw closure", () => {
  it("binds the exact target, verifies the lease and fences repeat deletion", async () => {
    await publish();
    expect(await client.inspectExact({ ...probe, segmentId: "other" }, signal())).toEqual({
      status: "provider_pending",
    });
    expect(await client.inspectExact({ ...probe, sha256: "b".repeat(64) }, signal())).toEqual({
      status: "provider_pending",
    });
    expect(await client.inspectExact(probe, signal())).toEqual({
      status: "provider_final",
      sha256,
    });
    const remove = vi.spyOn(bucket, "deleteVersion");
    expect(
      await client.closeExact({ ...target, recordingId: "other" }, allow, signal(), fence),
    ).toBe("conflict");
    expect(await client.closeExact(target, allow, signal())).toBe("lease_lost");
    expect(await client.closeExact(target, async () => false, signal(), fence)).toBe("lease_lost");
    expect(await client.closeExact(target, allow, signal(), { ...fence, attempt: 1 })).toBe(
      "lease_lost",
    );
    expect(remove).not.toHaveBeenCalled();
    const authorize = vi.fn(allow);
    expect(await client.closeExact(target, authorize, signal(), fence)).toBe("deleted");
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(current).toBeNull();
    expect(store.byKey(objectKey)?.state).toBe("purged");
    expect(await client.closeExact(target, allow, signal(), fence)).toBe("absent");
    expect(remove).toHaveBeenCalledTimes(1);
    await publish();
    expect(current).toBeNull();
    expect(await run()).toEqual({ status: "held", code: "manifest_missing" });
  });

  it("keeps an admitted delayed PUT pending despite an empty HEAD until confirmed settlement", async () => {
    const entered = barrier();
    const finish = barrier();
    const put = bucket.putIfAbsent.bind(bucket);
    bucket.putIfAbsent = async (...args) => {
      entered.release();
      await finish.promise;
      return put(...args);
    };
    const writing = publish();
    await entered.promise;
    try {
      expect(current).toBeNull();
      expect(await client.inspectExact(probe, signal())).toEqual({ status: "provider_pending" });
      expect(await client.closeExact(target, allow, signal(), fence)).toBe("retryable");
      expect(await run()).toEqual({ status: "held", code: "manifest_missing" });
    } finally {
      finish.release();
      await writing;
    }
    expect(await client.inspectExact(probe, signal())).toEqual({
      status: "provider_final",
      sha256,
    });
    expect(await client.closeExact(target, allow, signal(), fence)).toBe("deleted");
  });

  it("does not interpret disappearance without an authorized intent as deletion", async () => {
    await publish();
    current = null;
    expect(await client.inspectExact(probe, signal())).toEqual({ status: "provider_pending" });
    expect(await client.closeExact(target, allow, signal(), fence)).toBe("retryable");
  });

  it.each([{ fenced: false }, { settled: false }, { version: null }])(
    "rejects signed incomplete proof %#",
    async (change) => {
      await publish();
      const proof = { version, settled: true, fenced: true, ...change };
      const inspect = withReply("probe", () => ({ status: "provider_final", sha256, ...proof }));
      expect(await inspect.inspectExact(probe, signal())).toEqual({ status: "provider_pending" });
      const purge = withReply("purge", () => ({ status: "deleted", absent: true, ...proof }));
      expect(await purge.closeExact(target, allow, signal(), fence)).toBe("retryable");
    },
  );

  it("requires signed absence, then recovers the exact deletion on retry", async () => {
    await publish();
    const lost = withReply("purge", () => ({
      status: "deleted",
      version,
      settled: true,
      fenced: true,
    }));
    expect(await lost.closeExact(target, allow, signal(), fence)).toBe("retryable");
    expect(await client.closeExact(target, allow, signal(), fence)).toBe("absent");
  });

  it("does not dispatch after cancellation or acknowledge a lost lease", async () => {
    await publish();
    const stop = new AbortController();
    expect(
      await client.closeExact(
        target,
        async () => {
          stop.abort();
          return true;
        },
        stop.signal,
        fence,
      ),
    ).toBe("lease_lost");
    expect(events).toEqual([]);
    gatewayAllowed = false;
    expect(await client.closeExact(target, allow, signal(), fence)).toBe("lease_lost");
    expect(current).not.toBeNull();
    gatewayAllowed = true;
    const check = vi.fn(allow).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await client.closeExact(target, check, signal(), fence)).toBe("lease_lost");
    expect(await client.closeExact(target, allow, signal(), fence)).toBe("absent");
  });
});
