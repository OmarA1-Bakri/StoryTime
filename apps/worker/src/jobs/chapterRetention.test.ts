import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  parseVerifiedChapterInput,
  runChapterRetentionJob,
  type ChapterRetentionBinding,
  type ChapterRetentionDependencies,
  type ChapterRetentionJob,
  type ChapterRetentionLease,
} from "./chapterRetention";
import * as segment from "./chapterSegment";

const job: ChapterRetentionJob = {
  environment: "test",
  jobId: "job1",
  leaseId: "lease1",
  attempt: 1,
};
const binding: ChapterRetentionBinding = {
  environment: "test",
  familyId: "family1",
  chapterId: "chapter1",
  callId: "call1",
  recordingId: "recording1",
  segmentId: "segment1",
  role: "remote",
  source: "microphone",
  trackSid: "TR_track1",
  egressId: "EG_egress1",
  objectKey: "private/chapter1/segment1.m4a",
  objectVersion: "version1",
  generation: 2,
  offsetMs: 850,
};

let root: string;
let scratchRoot: string;
let bytes: Buffer;
let expectation: ChapterRetentionLease["expectation"];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "storytime-retention-"));
  const fixture = join(root, "synthetic.m4a");
  execFileSync(
    process.env.FFMPEG_PATH ?? "ffmpeg",
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=1",
      "-c:a",
      "aac",
      fixture,
    ],
    { stdio: "pipe", windowsHide: true, timeout: 20_000 },
  );
  bytes = await readFile(fixture);
  expectation = {
    kind: "audio",
    codec: "aac",
    container: "mov,mp4,m4a,3gp,3g2,mj2",
    timebase: "1/48000",
    durationMs: 1_000,
    durationToleranceMs: 0,
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}, 25_000);

beforeEach(async () => {
  scratchRoot = await mkdtemp(join(root, "scratch-"));
});

afterEach(async () => {
  await rm(scratchRoot, { recursive: true, force: true });
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function* stream(data: Buffer) {
  yield data.subarray(0, 2048);
  yield data.subarray(2048);
}

function fixtureProcessRunner() {
  return vi.fn<segment.ChapterSegmentProcessRunner>(async ({ captureStdout }) => ({
    exitCode: 0,
    stdout: captureStdout
      ? JSON.stringify({
          streams: [{ codec_type: "audio", codec_name: "aac", time_base: "1/48000" }],
          format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "1.000000" },
        })
      : "",
    timedOut: false,
    cancelled: false,
    spawnFailed: false,
    stdoutTruncated: false,
  }));
}

function useFixtureProcessResults() {
  // The real-media cases verify this fixture. Keep streaming, hashing, and scratch cleanup active.
  const runCommand = fixtureProcessRunner();
  const verify = segment.verifyChapterSegment;
  const verifier = vi
    .spyOn(segment, "verifyChapterSegment")
    .mockImplementation((input) => verify(input, { runCommand }));
  onTestFinished(() => {
    verifier.mockRestore();
  });
  return runCommand;
}

function harness() {
  const state: { now: number; lease: ChapterRetentionLease | null } = {
    now: 10_000,
    lease: {
      job,
      authority: "allowed",
      authorityVersion: 1,
      expiresAt: 20_000,
      binding,
      expectation,
      receipt: null,
    },
  };
  const metadata = {
    environment: binding.environment,
    objectKey: binding.objectKey,
    objectVersion: binding.objectVersion,
    visibility: "private",
    immutable: true,
    sizeBytes: bytes.byteLength,
  };
  const deps = {
    now: () => state.now,
    loadLease: vi.fn<ChapterRetentionDependencies["loadLease"]>(async () => state.lease),
    headPrivateObject: vi.fn<ChapterRetentionDependencies["headPrivateObject"]>(
      async () => metadata,
    ),
    readPrivateObject: vi.fn<ChapterRetentionDependencies["readPrivateObject"]>(async () => ({
      metadata,
      body: stream(bytes),
    })),
    commit: vi.fn<ChapterRetentionDependencies["commit"]>(async (fence, receipt) => {
      const lease = state.lease;
      if (
        !lease ||
        lease.authorityVersion !== fence.authorityVersion ||
        state.now >= lease.expiresAt
      ) {
        return "stale";
      }
      if (lease.receipt) return "duplicate";
      state.lease = { ...lease, receipt };
      return "committed";
    }),
  };
  return { state, metadata, deps };
}

describe("chapter retention job", () => {
  it("hashes, probes and decodes synthetic private bytes and replays the committed receipt", async () => {
    const { deps } = harness();
    const result = await runChapterRetentionJob(job, { scratchRoot }, deps);
    expect(result).toMatchObject({
      status: "verified",
      disposition: "committed",
      receipt: {
        schemaVersion: 1,
        binding,
        evidence: {
          codec: "aac",
          kind: "audio",
          streamCount: 1,
          durationMs: 1000,
          decoded: true,
          scratchRemoved: true,
          sizeBytes: bytes.byteLength,
          sha256: expectation.sha256,
        },
      },
    });
    if (result.status !== "verified") throw new Error("No receipt");
    expect(parseVerifiedChapterInput(JSON.parse(JSON.stringify(result.receipt)))).toEqual(
      result.receipt,
    );
    expect(Object.isFrozen(result.receipt)).toBe(true);
    expect(Object.isFrozen(result.receipt.binding)).toBe(true);
    expect(Object.isFrozen(result.receipt.evidence)).toBe(true);
    expect(deps.loadLease).toHaveBeenCalledTimes(3);
    expect(deps.readPrivateObject).toHaveBeenCalledWith(
      { environment: "test", objectKey: binding.objectKey, objectVersion: "version1" },
      expect.any(AbortSignal),
    );
    expect(await runChapterRetentionJob(job, { scratchRoot }, deps)).toEqual({
      ...result,
      disposition: "duplicate",
    });
    expect(deps.headPrivateObject).toHaveBeenCalledTimes(1);
    expect(deps.readPrivateObject).toHaveBeenCalledTimes(1);
    expect(deps.commit).toHaveBeenCalledTimes(1);
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("rejects missing, URL-shaped, cross-source, malformed and additional receipt fields", async () => {
    const { deps } = harness();
    const result = await runChapterRetentionJob(job, { scratchRoot }, deps);
    if (result.status !== "verified") throw new Error("No receipt");
    const { receipt } = result;
    const { offsetMs, ...bindingWithoutOffset } = receipt.binding;
    expect(offsetMs).toBe(850);
    for (const invalid of [
      { ...receipt, schemaVersion: 2 },
      { ...receipt, binding: bindingWithoutOffset },
      {
        ...receipt,
        binding: { ...binding, objectKey: "https://storage.invalid/private?token=fixture" },
      },
      { ...receipt, binding: { ...binding, objectVersion: "null" } },
      { ...receipt, binding: { ...binding, source: "camera" } },
      { ...receipt, evidence: { ...receipt.evidence, durationMs: 999 } },
      { ...receipt, evidence: { ...receipt.evidence, providerResponse: {} } },
    ]) {
      expect(parseVerifiedChapterInput(invalid)).toBeNull();
    }
  });

  it("holds unresolved object keys and rejects production work before private access", async () => {
    const { deps } = harness();
    deps.loadLease.mockImplementationOnce(
      async () =>
        ({
          job,
          authority: "allowed",
          authorityVersion: 1,
          expiresAt: 20_000,
          expectation,
          receipt: null,
          binding: { ...binding, objectKey: null },
        }) as unknown as ChapterRetentionLease,
    );
    await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toMatchObject({
      status: "held",
      code: "lease_unavailable",
    });
    await expect(
      runChapterRetentionJob({ ...job, environment: "prod" }, { scratchRoot }, deps),
    ).resolves.toMatchObject({
      status: "held",
      code: "invalid_job",
    });
    expect(deps.loadLease).toHaveBeenCalledTimes(1);
    expect(deps.headPrivateObject).not.toHaveBeenCalled();
    expect(deps.readPrivateObject).not.toHaveBeenCalled();
    expect(deps.commit).not.toHaveBeenCalled();
  });

  it("rejects stale retries and refuses to read after the current binding changes", async () => {
    const { deps, state, metadata } = harness();
    const original = state.lease!;
    state.lease = { ...original, job: { ...job, attempt: 2, leaseId: "lease2" } };
    await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toMatchObject({
      status: "held",
      code: "lease_unavailable",
    });
    expect(deps.headPrivateObject).not.toHaveBeenCalled();

    state.lease = original;
    deps.headPrivateObject.mockImplementationOnce(async () => {
      state.lease = { ...original, binding: { ...binding, trackSid: "TR_other", generation: 3 } };
      return metadata;
    });
    await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toMatchObject({
      status: "held",
      code: "lease_unavailable",
    });
    expect(deps.readPrivateObject).not.toHaveBeenCalled();
    expect(deps.commit).not.toHaveBeenCalled();
  });

  it.each([
    { visibility: "public" },
    { immutable: false },
    { objectVersion: "version2" },
    { objectKey: "private/another-chapter/segment" },
    { sizeBytes: 1 },
  ])("fails closed on mismatched object metadata %j", async (changes) => {
    const { deps, metadata } = harness();
    deps.headPrivateObject.mockResolvedValueOnce({ ...metadata, ...changes });
    await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toMatchObject({
      status: "held",
      code: "private_object_mismatch",
    });
    expect(deps.readPrivateObject).not.toHaveBeenCalled();

    const begin = vi.fn();
    deps.readPrivateObject.mockResolvedValueOnce({
      metadata: { ...metadata, ...changes },
      body: {
        async *[Symbol.asyncIterator]() {
          begin();
          yield bytes;
        },
      },
    });
    await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toMatchObject({
      status: "held",
      code: "private_object_mismatch",
    });
    expect(begin).not.toHaveBeenCalled();
    expect(deps.commit).not.toHaveBeenCalled();
  });

  it("requires the exact byte digest before probing and byte length before commit", async () => {
    const { deps, state, metadata } = harness();
    const initial = state.lease!;
    const runCommand = fixtureProcessRunner();
    // Keep streaming, hashing, and scratch cleanup real. The positive and media-fact cases
    // exercise the installed tools, while this case controls their results to isolate byte checks.
    const verify = segment.verifyChapterSegment;
    const verifier = vi
      .spyOn(segment, "verifyChapterSegment")
      .mockImplementation((input) => verify(input, { runCommand }));
    try {
      const changed = Buffer.from(bytes);
      changed[0] ^= 1;
      deps.readPrivateObject.mockResolvedValueOnce({ metadata, body: stream(changed) });
      await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toMatchObject({
        status: "failed",
        code: "checksum_mismatch",
      });
      expect(runCommand).not.toHaveBeenCalled();
      expect(await readdir(scratchRoot)).toEqual([]);

      const larger = { ...metadata, sizeBytes: bytes.byteLength + 1 };
      state.lease = { ...initial, expectation: { ...expectation, sizeBytes: larger.sizeBytes } };
      deps.headPrivateObject.mockResolvedValueOnce(larger);
      deps.readPrivateObject.mockResolvedValueOnce({ metadata: larger, body: stream(bytes) });
      await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toMatchObject({
        status: "held",
        code: "size_mismatch",
      });
      expect(runCommand.mock.calls.map(([command]) => command.captureStdout)).toEqual([
        true,
        false,
      ]);
      expect(deps.commit).not.toHaveBeenCalled();
      expect(await readdir(scratchRoot)).toEqual([]);
    } finally {
      verifier.mockRestore();
    }
  });

  it.each([
    [{ codec: "opus" }, "codec_mismatch"],
    [{ container: "matroska,webm" }, "container_mismatch"],
    [{ timebase: "1/44100" }, "timebase_mismatch"],
    [{ durationMs: 501 }, "duration_mismatch"],
  ] as const)(
    "requires independently expected media facts %j",
    async (change, code) => {
      const { deps, state } = harness();
      state.lease = { ...state.lease!, expectation: { ...expectation, ...change } };
      await expect(
        runChapterRetentionJob(job, { scratchRoot, timeoutMs: 10_000 }, deps),
      ).resolves.toMatchObject({
        status: "failed",
        code,
      });
      expect(deps.commit).not.toHaveBeenCalled();
      expect(await readdir(scratchRoot)).toEqual([]);
    },
    15_000,
  );

  it.each(["revoked", "expired", "superseded"] as const)(
    "cleans scratch and withholds the receipt if the job is %s during verification",
    async (change) => {
      const { deps, state, metadata } = harness();
      deps.readPrivateObject.mockResolvedValueOnce({
        metadata,
        body: {
          async *[Symbol.asyncIterator]() {
            yield bytes;
            if (change === "revoked") state.lease = null;
            if (change === "expired") state.now = 20_000;
            if (change === "superseded" && state.lease) {
              state.lease = { ...state.lease, authorityVersion: 2 };
            }
          },
        },
      });
      await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toMatchObject({
        status: "held",
        code: "lease_unavailable",
      });
      expect(deps.commit).not.toHaveBeenCalled();
      expect(await readdir(scratchRoot)).toEqual([]);
    },
  );

  it("withholds success when deletion wins the atomic commit race", async () => {
    const runCommand = useFixtureProcessResults();
    const { deps, state } = harness();
    deps.commit.mockImplementationOnce(async () => {
      state.lease = null;
      return "stale";
    });
    await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toMatchObject({
      status: "held",
      code: "lease_unavailable",
    });
    expect(deps.commit).toHaveBeenCalledTimes(1);
    expect(deps.readPrivateObject).toHaveBeenCalledTimes(1);
    expect(runCommand.mock.calls.map(([command]) => command.captureStdout)).toEqual([true, false]);
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("recovers a committed receipt when the first acknowledgment was lost", async () => {
    const runCommand = useFixtureProcessResults();
    const { deps, state } = harness();
    deps.commit.mockImplementationOnce(async (_fence, receipt) => {
      state.lease = { ...state.lease!, receipt };
      throw new Error("private provider diagnostic");
    });
    expect(await runChapterRetentionJob(job, { scratchRoot }, deps)).toEqual({
      status: "held",
      code: "dependency_unavailable",
      retryable: true,
    });
    expect(await readdir(scratchRoot)).toEqual([]);
    await expect(runChapterRetentionJob(job, { scratchRoot }, deps)).resolves.toEqual({
      status: "verified",
      disposition: "duplicate",
      receipt: deps.commit.mock.calls[0]?.[1],
    });
    expect(deps.headPrivateObject).toHaveBeenCalledTimes(1);
    expect(deps.readPrivateObject).toHaveBeenCalledTimes(1);
    expect(deps.commit).toHaveBeenCalledTimes(1);
    expect(runCommand.mock.calls.map(([command]) => command.captureStdout)).toEqual([true, false]);
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("returns one committed result when two verifiers reach the receipt writer concurrently", async () => {
    const { deps, state } = harness();
    const writers: Array<() => void> = [];
    deps.commit.mockImplementation(async (_fence, receipt) => {
      await new Promise<void>((ready) => {
        writers.push(ready);
        if (writers.length === 2) for (const proceed of writers) proceed();
      });
      if (state.lease?.receipt) return "duplicate";
      state.lease = { ...state.lease!, receipt };
      return "committed";
    });
    const results = await Promise.all([
      runChapterRetentionJob(job, { scratchRoot, timeoutMs: 10_000 }, deps),
      runChapterRetentionJob(job, { scratchRoot, timeoutMs: 10_000 }, deps),
    ]);
    expect(results).toEqual(
      expect.arrayContaining([
        { status: "verified", disposition: "committed", receipt: state.lease?.receipt },
        { status: "verified", disposition: "duplicate", receipt: state.lease?.receipt },
      ]),
    );
    expect(deps.commit).toHaveBeenCalledTimes(2);
    expect(await readdir(scratchRoot)).toEqual([]);
  }, 15_000);

  it("bounds an unresponsive lease lookup using the job deadline", async () => {
    const { deps } = harness();
    vi.useFakeTimers();
    try {
      deps.loadLease.mockImplementationOnce(async () => new Promise(() => {}));
      const pending = runChapterRetentionJob(job, { scratchRoot, timeoutMs: 10 }, deps);
      await vi.advanceTimersByTimeAsync(10);
      await expect(pending).resolves.toEqual({ status: "held", code: "timeout", retryable: true });
      expect(deps.loadLease).toHaveBeenCalledTimes(1);
      expect(deps.headPrivateObject).not.toHaveBeenCalled();
      expect(deps.commit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a stalled private operation and releases the reader on cancellation", async () => {
    const { deps, metadata } = harness();
    const cancellation = new AbortController();
    deps.headPrivateObject.mockImplementationOnce(async () => {
      cancellation.abort("private diagnostic");
      return new Promise(() => {});
    });
    expect(
      await runChapterRetentionJob(job, { scratchRoot, signal: cancellation.signal }, deps),
    ).toEqual({
      status: "held",
      code: "cancelled",
      retryable: false,
    });
    expect(deps.readPrivateObject).not.toHaveBeenCalled();

    const abortRead = new AbortController();
    const closed = vi.fn();
    deps.readPrivateObject.mockImplementationOnce(async (_version, signal) => {
      signal.addEventListener("abort", closed, { once: true });
      return {
        metadata,
        body: {
          async *[Symbol.asyncIterator]() {
            abortRead.abort();
            yield bytes;
          },
        },
      };
    });
    expect(
      await runChapterRetentionJob(job, { scratchRoot, signal: abortRead.signal }, deps),
    ).toEqual({
      status: "held",
      code: "cancelled",
      retryable: false,
    });
    expect(closed).toHaveBeenCalledTimes(1);
    expect(deps.commit).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });
});
