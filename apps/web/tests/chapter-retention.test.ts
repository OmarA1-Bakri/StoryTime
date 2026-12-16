import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseVerifiedChapterInput,
  runChapterRetentionJob,
  type ChapterRetentionDependencies,
  type ChapterRetentionFence,
  type ChapterRetentionJob,
  type ChapterRetentionLease,
  type VerifiedChapterInput,
} from "../../worker/src/jobs/chapterRetention";
import { createCallFixture, GRANT_ID } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type Row,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
  };
});

const now = ISSUED_AT + 10_000;
const startedAt = ISSUED_AT + 1_000;
const recordingId = "recording-1";
const chapterId = "chapter-1";
const callId = "call-1";
const binding = {
  environment: "test",
  callId,
  chapterId,
  authorityRevision: 3,
  chapterRoomName: "st-chapter-test-synthetic",
  roomSid: "RM_synthetic",
  remoteParticipantId: "remote-synthetic",
  childParticipantId: "child-synthetic",
  supervisorParticipantId: "nearby-synthetic",
};
const streams = [
  ["remote", "microphone", 0, "PA_remote-old"],
  ["remote", "microphone", 1, "PA_remote-latest"],
  ["remote", "camera", 0, "PA_remote-latest"],
  ["child", "microphone", 0, "PA_child"],
  ["child", "camera", 0, "PA_child"],
] as const;
type Sample = { bytes: Buffer; expectation: ChapterRetentionLease["expectation"] };
type Metadata = {
  schemaVersion: 1;
  environment: "test";
  visibility: "private";
  immutable: true;
  recordingId: string;
  segmentId: string;
  participantSid: string;
  trackSid: string;
  egressId: string;
  generation: number;
  transportAttempt: number;
  authorityVersion: number;
  objectKey: string;
  objectVersion: string;
  firstSampleAt: number;
  expectation: Sample["expectation"];
};
type Handler<Args, Output> = { _handler: (ctx: unknown, args: Args) => Promise<Output> };
type Scheduled = { at: number; name: string; args: Record<string, unknown> };

let audio: Sample;
let video: Sample;
let root: string;
let scratchRoot: string;
let ops: {
  admit: Handler<{ metadata: Metadata }, string | null>;
  listReady: Handler<Record<string, never>, string[]>;
  claim: Handler<{ jobId: string }, ChapterRetentionJob | null>;
  heartbeat: Handler<{ job: ChapterRetentionJob }, boolean>;
  loadLease: Handler<{ job: ChapterRetentionJob }, ChapterRetentionLease | null>;
  recoverLease: Handler<{ jobId: string; attempt: number }, boolean>;
  fail: Handler<{ job: ChapterRetentionJob; code: string }, boolean>;
  commit: Handler<{ fence: ChapterRetentionFence; receipt: VerifiedChapterInput }, string>;
};
let readInputs: (ctx: unknown, id: string) => Promise<VerifiedChapterInput[] | null>;

async function sample(kind: "audio" | "video"): Promise<Sample> {
  const path = join(root, kind === "audio" ? "tone.m4a" : "scene.mp4");
  const spec =
    kind === "audio"
      ? ["-i", "sine=frequency=440:sample_rate=48000:duration=1", "-c:a", "aac"]
      : [
          "-i",
          "color=black:size=32x32:rate=25:duration=1",
          "-c:v",
          "libx264",
          "-video_track_timescale",
          "90000",
        ];
  execFileSync(
    process.env.FFMPEG_PATH ?? "ffmpeg",
    ["-nostdin", "-loglevel", "error", "-f", "lavfi", ...spec, path],
    { stdio: "pipe", windowsHide: true, timeout: 20_000 },
  );
  const bytes = await readFile(path);
  return {
    bytes,
    expectation: {
      kind,
      codec: kind === "audio" ? "aac" : "h264",
      container: "mov,mp4,m4a,3gp,3g2,mj2",
      timebase: kind === "audio" ? "1/48000" : "1/90000",
      durationMs: 1_000,
      durationToleranceMs: 0,
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "storytime-retention-convex-"));
  scratchRoot = join(root, "scratch");
  audio = await sample("audio");
  video = await sample("video");
  ops = await vi.importActual<typeof ops>("../../../convex/chapterRetention");
  ({ readVerifiedChapterInputs: readInputs } = await vi.importActual<{
    readVerifiedChapterInputs: typeof readInputs;
  }>("../../../convex/lib/chapterRetention"));
}, 45_000);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

type Predicate = (row: Row) => boolean;

function fieldAt(row: Row, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => {
    if (!value || typeof value !== "object") return undefined;
    return (value as Record<string, unknown>)[key];
  }, row);
}

function fixture() {
  const db = createCallFixture();
  const grant = db.tables.consentGrants.find((row) => row._id === GRANT_ID)!;
  grant.scopes = ["child_session", "chapter_capture", "private_replay"];
  grant.expiresAt = now + 3_600_000;
  db.tables.callSessions.push({
    _id: callId,
    schemaVersion: 1,
    status: "ENDING",
    environment: "test",
    authorityRevision: 5,
    chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    callerDeviceId: "primary-device",
    recipientDeviceId: "nearby-device",
    consentGrantId: GRANT_ID,
    consentGrantVersion: 2,
  });
  db.tables.trustedDevices.push(
    { _id: "primary-device", adultUserId: OWNER_ID, status: "active", environment: "test" },
    { _id: "nearby-device", adultUserId: GUARDIAN_ID, status: "active", environment: "test" },
  );
  db.tables.chapters.push({
    _id: chapterId,
    schemaVersion: 1,
    status: "FINALIZING",
    profileId: PROFILE_ID,
    familyId: FAMILY_ID,
  });
  db.tables.chapterRecordings = [
    {
      _id: recordingId,
      schemaVersion: 1,
      startedAt,
      stopRequestedAt: now - 2_000,
      stoppedAt: now - 1_000,
      phase: "stopped",
      callId,
      chapterId,
      startAuthorityRevision: 4,
      binding,
      activation: { status: "confirmed" },
      remoteParticipantSid: "PA_remote-latest",
      childParticipantSid: "PA_child",
    },
  ];
  db.tables.chapterRetentionJobs = [];
  db.tables.dataRemovalRequests = [];
  const scheduled: Scheduled[] = [];
  const metadata = streams.map(([, source, index, participantSid], ordinal): Metadata => ({
    schemaVersion: 1,
    environment: "test",
    visibility: "private",
    immutable: true,
    recordingId,
    segmentId: "segment-" + ordinal,
    participantSid,
    trackSid: "TR_track_" + ordinal,
    egressId: "EG_egress_" + ordinal,
    generation: index + 1,
    transportAttempt: 2,
    authorityVersion: 5,
    objectKey: `private/v1/raw${ordinal}-output.${source === "microphone" ? "m4a" : "mp4"}`,
    objectVersion: "immutable-" + ordinal,
    firstSampleAt: startedAt + 100 + index * 1_200,
    expectation: source === "microphone" ? audio.expectation : video.expectation,
  }));
  db.tables.chapterSegments = streams.map(([role, source, segmentIndex], ordinal) => {
    const m = metadata[ordinal];
    return {
      _id: m.segmentId,
      schemaVersion: 1,
      recordingId,
      chapter: binding,
      role,
      source,
      segmentIndex,
      participantSid: m.participantSid,
      trackSid: m.trackSid,
      publishedAt: m.firstSampleAt,
      open: false,
      stopRequested: true,
      startDispatched: true,
      attempt: m.transportAttempt,
      observation: {
        phase: "stopped",
        egressId: m.egressId,
        objectKeyPrefix: "private/v1/raw" + ordinal,
        outputPath: m.objectKey,
        objectKey: m.objectKey,
        file: { sizeBytes: m.expectation.sizeBytes, durationMs: m.expectation.durationMs },
      },
    };
  });

  const ctx = {
    ...db.asAdult(null),
    db: {
      ...db.db,
      normalizeId: (table: string, id: string) => (id.startsWith(table + "-") ? id : null),
      query(table: string) {
        const base = db.db.query(table);
        return {
          ...base,
          withIndex(index: string, range: Parameters<typeof base.withIndex>[1]) {
            if (index === "by_ready") {
              const checks: Predicate[] = [];
              const unexpected = () => {
                throw new Error("Unexpected retention index comparison");
              };
              const q = {
                eq: (path: string, value: unknown) => {
                  checks.push((row) => fieldAt(row, path) === value);
                  return q;
                },
                lte: (path: string, value: number) => {
                  checks.push((row) => Number(fieldAt(row, path)) <= value);
                  return q;
                },
                lt: unexpected,
                gt: unexpected,
                gte: unexpected,
              };
              range(q);
              return {
                take: async (limit: number) =>
                  (await base.collect())
                    .filter((row) => checks.every((check) => check(row)))
                    .slice(0, limit),
              };
            }
            return base.withIndex(index, range);
          },
        };
      },
    },
    scheduler: {
      runAt: async (
        at: number,
        ref: FunctionReference<"mutation">,
        args: Record<string, unknown>,
      ) => {
        scheduled.push({ at, name: getFunctionName(ref), args });
      },
    },
  };
  const run = <Args, Output>(handler: Handler<Args, Output>, args: Args) =>
    db.runMutation(() => handler._handler(ctx, args));
  const claim = async (m = metadata[0]) => {
    const jobId = await run(ops.admit, { metadata: m });
    if (!jobId) throw new Error("Expected admitted fixture");
    const job = await run(ops.claim, { jobId });
    if (!job) throw new Error("Expected claimed fixture");
    return job;
  };
  const load = (job: ChapterRetentionJob) => ops.loadLease._handler(ctx, { job });
  const read = (id = recordingId) => readInputs(ctx, id);
  const workerPorts = (job: ChapterRetentionJob, m: Metadata) => {
    const object = {
      environment: m.environment,
      objectKey: m.objectKey,
      objectVersion: m.objectVersion,
      sizeBytes: m.expectation.sizeBytes,
      visibility: "private",
      immutable: true,
    };
    const bytes = m.expectation.kind === "audio" ? audio.bytes : video.bytes;
    const assertVersion = (
      version: Parameters<ChapterRetentionDependencies["headPrivateObject"]>[0],
    ) => {
      expect(version).toEqual({
        environment: m.environment,
        objectKey: m.objectKey,
        objectVersion: m.objectVersion,
      });
    };
    const deps = {
      now: Date.now,
      loadLease: vi.fn<ChapterRetentionDependencies["loadLease"]>(load),
      headPrivateObject: vi.fn<ChapterRetentionDependencies["headPrivateObject"]>(
        async (version) => {
          assertVersion(version);
          return object;
        },
      ),
      readPrivateObject: vi.fn<ChapterRetentionDependencies["readPrivateObject"]>(
        async (version) => {
          assertVersion(version);
          return {
            metadata: object,
            body: (async function* () {
              yield bytes;
            })(),
          };
        },
      ),
      commit: vi.fn<ChapterRetentionDependencies["commit"]>(async (fence, receipt) => {
        const disposition = await run(ops.commit, { fence, receipt });
        if (disposition !== "committed" && disposition !== "duplicate" && disposition !== "stale") {
          throw new Error("Unexpected server disposition");
        }
        return disposition;
      }),
    };
    return { deps, verify: () => runChapterRetentionJob(job, { scratchRoot }, deps) };
  };
  return { db, ctx, metadata, grant, run, read, load, claim, scheduled, workerPorts };
}

function fenceFor(lease: ChapterRetentionLease): ChapterRetentionFence {
  const { job, expiresAt, authorityVersion, binding, expectation } = lease;
  return { job, expiresAt, authorityVersion, binding, expectation };
}

function syntheticReceipt(lease: ChapterRetentionLease): VerifiedChapterInput {
  const { binding, expectation } = lease;
  return {
    schemaVersion: 1,
    binding,
    evidence: {
      ...expectation,
      schemaVersion: 1,
      status: "verified",
      streamCount: 1,
      expectedDurationMs: expectation.durationMs,
      decoded: true,
      scratchRemoved: true,
    },
  };
}

describe("durable chapter segment retention", () => {
  it("uses real FFmpeg and handlers for immutable receipts across all historical tracks", async () => {
    const f = fixture();
    expect(await f.read()).toBeNull();
    for (const [index, metadata] of f.metadata.entries()) {
      const job = await f.claim(metadata);
      const worker = f.workerPorts(job, metadata);
      const result = await worker.verify();
      expect(result).toMatchObject({ status: "verified", disposition: "committed" });
      if (result.status !== "verified") throw new Error("Expected actual FFmpeg receipt");
      expect(parseVerifiedChapterInput(result.receipt)).toEqual(result.receipt);
      const [fence, committedReceipt] = worker.deps.commit.mock.calls[0];
      expect(await f.run(ops.commit, { fence, receipt: committedReceipt })).toBe("duplicate");
      expect(await worker.verify()).toEqual({ ...result, disposition: "duplicate" });
      expect(worker.deps.readPrivateObject).toHaveBeenCalledTimes(1);
      if (index < f.metadata.length - 1) expect(await f.read()).toBeNull();
    }
    const receipts = await f.read();
    expect(receipts).toHaveLength(5);
    expect(
      receipts
        ?.filter(({ binding }) => binding.role === "remote" && binding.source === "microphone")
        .map(({ binding }) => [binding.trackSid, binding.generation, binding.offsetMs]),
    ).toEqual([
      ["TR_track_0", 1, 100],
      ["TR_track_1", 2, 1300],
    ]);
    expect(f.scheduled.filter((item) => item.name === "chapterFinalization:reconcile")).toEqual(
      f.metadata.map(() => ({
        at: now,
        name: "chapterFinalization:reconcile",
        args: { recordingId },
      })),
    );
    expect(await f.read("recording-other")).toBeNull();
    expect(await readdir(scratchRoot)).toEqual([]);
    await f.db.db.patch(callId, { status: "ENDED", version: 999 });
    await f.db.db.patch(chapterId, { status: "STOPPED" });
    vi.setSystemTime(now + 700_000);
    expect(await f.read()).toEqual(receipts);
    await f.db.db.patch(f.metadata[0].segmentId, { attempt: 3 });
    expect(await f.read()).toBeNull();
    await f.db.db.patch(f.metadata[0].segmentId, { attempt: 2 });
    await f.db.db.patch(chapterId, { status: "DELETING" });
    expect(await f.read()).toBeNull();
  }, 30_000);

  it("rejects stale or wrong independent facts and leaves null-key transport unresolved", async () => {
    const f = fixture();
    const metadata = f.metadata[0];
    for (const change of [
      { recordingId: "recording-other" },
      { segmentId: f.metadata[1].segmentId },
      { participantSid: "PA_remote-latest" },
      { trackSid: "TR_unknown" },
      { egressId: "EG_other" },
      { transportAttempt: 1 },
      { generation: 2 },
      { authorityVersion: 4 },
      { objectKey: "https://origin.invalid/private" },
      { objectVersion: "null" },
      { firstSampleAt: startedAt - 1 },
      { expectation: { ...metadata.expectation, sizeBytes: 0 } },
      { expectation: { ...metadata.expectation, durationMs: 1 } },
    ])
      expect(await f.run(ops.admit, { metadata: { ...metadata, ...change } })).toBeNull();
    const { observation } = f.db.tables.chapterSegments[0];
    await f.db.db.patch(metadata.segmentId, {
      observation: { ...(observation as object), objectKey: null, file: null },
    });
    expect(await f.run(ops.admit, { metadata })).toBeNull();
    expect(await f.read()).toBeNull();
    expect(await ops.listReady._handler(f.ctx, {})).toEqual([]);
    vi.stubEnv("APP_ENV", "production");
    expect(await f.run(ops.admit, { metadata: f.metadata[1] })).toBeNull();
    expect(f.db.tables.chapterRetentionJobs).toEqual([]);
  });

  it("admits and claims idempotently and starts a fenced retry after heartbeat expiry", async () => {
    const f = fixture();
    const metadata = f.metadata[0];
    const jobId = await f.run(ops.admit, { metadata });
    expect(jobId).toBeTruthy();
    expect(await f.run(ops.admit, { metadata })).toBe(jobId);
    expect(
      await f.run(ops.admit, { metadata: { ...metadata, objectVersion: "another-version" } }),
    ).toBeNull();
    if (!jobId) throw new Error("Expected admission");
    expect(await ops.listReady._handler(f.ctx, {})).toEqual([jobId]);
    const [first, rival] = await Promise.all([
      f.run(ops.claim, { jobId }),
      f.run(ops.claim, { jobId }),
    ]);
    expect(first).toMatchObject({ attempt: 1 });
    expect(rival).toBeNull();
    if (!first) throw new Error("Expected lease");
    const lease = await f.load(first);
    if (!lease) throw new Error("Expected live lease");
    expect(await f.load({ ...first, leaseId: "attempt-9" })).toBeNull();
    vi.setSystemTime(now + 30_000);
    expect(await f.run(ops.heartbeat, { job: first })).toBe(true);
    expect((await f.load(first))?.expiresAt).toBe(lease.expiresAt);
    vi.setSystemTime(now + 60_000);
    expect(await f.run(ops.recoverLease, { jobId, attempt: 1 })).toBe(false);
    expect(f.scheduled.at(-1)?.at).toBe(now + 90_000);
    const scheduledAfterRecheck = f.scheduled.length;
    expect(await f.run(ops.recoverLease, { jobId, attempt: 1 })).toBe(false);
    expect(f.scheduled).toHaveLength(scheduledAfterRecheck);
    vi.setSystemTime(now + 90_000);
    expect(await f.load(first)).toBeNull();
    expect(await f.run(ops.recoverLease, { jobId, attempt: 1 })).toBe(true);
    expect(await f.run(ops.claim, { jobId })).toBeNull();
    vi.setSystemTime(now + 91_000);
    expect(await ops.listReady._handler(f.ctx, {})).toEqual([jobId]);
    const second = await f.run(ops.claim, { jobId });
    if (!second) throw new Error("Expected retry lease");
    expect(second).toMatchObject({ attempt: 2 });
    expect(await f.run(ops.recoverLease, { jobId, attempt: 1 })).toBe(false);
    expect(
      await f.run(ops.commit, { fence: fenceFor(lease), receipt: syntheticReceipt(lease) }),
    ).toBe("stale");
    expect(await f.run(ops.fail, { job: second, code: "worker_unavailable" })).toBe(true);
    vi.setSystemTime(now + 93_000);
    const third = await f.run(ops.claim, { jobId });
    if (!third) throw new Error("Expected final retry lease");
    expect(await f.run(ops.fail, { job: third, code: "timeout" })).toBe(true);
    expect(f.db.tables.chapterRetentionJobs[0].state).toMatchObject({ status: "dead_letter" });
    expect(await f.run(ops.claim, { jobId })).toBeNull();
    expect(await f.read()).toBeNull();
  });

  it.each([
    "changed transport",
    "new historical segment",
    "consent supersession",
    "device revocation",
    "profile deletion",
    "account deletion",
    "changed authority",
  ])("rejects commit and further reads after %s", async (change) => {
    const f = fixture();
    const job = await f.claim();
    const lease = await f.load(job);
    if (!lease) throw new Error("Expected lease");
    const fence = fenceFor(lease);
    const receipt = syntheticReceipt(lease);
    switch (change) {
      case "changed transport":
        await f.db.db.patch(f.metadata[0].segmentId, { attempt: 3 });
        break;
      case "new historical segment":
        f.db.tables.chapterSegments.push({
          ...f.db.tables.chapterSegments[1],
          _id: "new-segment",
          segmentIndex: 2,
          trackSid: "TR_new",
          observation: undefined,
        });
        break;
      case "consent supersession":
        f.grant.version = 3;
        break;
      case "device revocation":
        await f.db.db.patch("nearby-device", { status: "revoked" });
        break;
      case "profile deletion":
        f.db.tables.dataRemovalRequests.push({
          _id: "sibling-recording-deletion",
          requestedByUserId: OWNER_ID,
          profileId: PROFILE_ID,
          recordingId: "sibling-recording",
          scope: "recording",
          status: "processing",
          requestedAt: now,
        });
        expect(await f.load(job)).toEqual(lease);
        f.db.tables.dataRemovalRequests.push({
          _id: "pd",
          requestedByUserId: OWNER_ID,
          profileId: PROFILE_ID,
          scope: "profile",
          status: "processing",
          requestedAt: now,
        });
        break;
      case "account deletion":
        f.db.tables.dataRemovalRequests.push({
          _id: "ad",
          requestedByUserId: OWNER_ID,
          scope: "account",
          status: "failed",
          requestedAt: now,
        });
        break;
      case "changed authority":
        await f.db.db.patch(callId, { authorityRevision: 6 });
        break;
    }
    const worker = f.workerPorts(job, f.metadata[0]);
    expect(await worker.verify()).toMatchObject({ status: "held", code: "lease_unavailable" });
    expect(worker.deps.headPrivateObject).not.toHaveBeenCalled();
    expect(await f.run(ops.commit, { fence, receipt })).toBe("stale");
    expect(await f.run(ops.heartbeat, { job })).toBe(false);
    expect(f.db.tables.chapterRetentionJobs[0].state).toMatchObject({ status: "cancelled" });
    expect(await f.read()).toBeNull();
  });

  it("rejects fabricated receipt bindings, digest, size, or duration", async () => {
    const f = fixture();
    const job = await f.claim();
    const lease = await f.load(job);
    if (!lease) throw new Error("Expected lease");
    const fence = fenceFor(lease);
    const receipt = syntheticReceipt(lease);
    for (const invalid of [
      { ...receipt, binding: { ...receipt.binding, recordingId: "wrong-recording" } },
      { ...receipt, binding: { ...receipt.binding, objectVersion: "another-version" } },
      { ...receipt, evidence: { ...receipt.evidence, sha256: "b".repeat(64) } },
      { ...receipt, evidence: { ...receipt.evidence, sizeBytes: 1 } },
      { ...receipt, evidence: { ...receipt.evidence, durationMs: 2_000 } },
    ])
      expect(await f.run(ops.commit, { fence, receipt: invalid })).toBe("stale");
    expect(await f.run(ops.commit, { fence, receipt })).toBe("committed");
  });

  it("lets a concurrent deletion win when the worker commits a decoded receipt", async () => {
    const f = fixture();
    const job = await f.claim();
    const worker = f.workerPorts(job, f.metadata[0]);
    const originalCommit = worker.deps.commit.getMockImplementation()!;
    worker.deps.commit.mockImplementationOnce(async (...args) => {
      await f.db.db.patch(chapterId, { status: "DELETING" });
      return originalCommit(...args);
    });
    expect(await worker.verify()).toMatchObject({ status: "held", code: "lease_unavailable" });
    expect(worker.deps.commit).toHaveBeenCalledOnce();
    expect(f.scheduled.every(({ name }) => name !== "chapterFinalization:reconcile")).toBe(true);
  }, 30_000);
});
