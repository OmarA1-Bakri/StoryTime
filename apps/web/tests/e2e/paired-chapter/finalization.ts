import { expect } from "@playwright/test";
import { buffer } from "node:stream/consumers";
import { LocalChapterCaptureProducer } from "../../../../worker/src/providers/storage/ChapterCaptureClosure";
import type {
  ChapterRetentionJob,
  ChapterRetentionLease,
} from "../../../../worker/src/jobs/chapterRetention";
import { verifyChapterSegment } from "../../../../worker/src/jobs/chapterSegment";
import type { createBackend } from "./backend";
import { createRawTrack, type ReplaySandbox } from "./replay";

type Backend = ReturnType<typeof createBackend>;
type Segment = Backend["db"]["tables"][string][number];
type SegmentLease = { segmentId: string; attempt: number };

export async function stopTrack(
  backend: Backend,
  sandbox: ReplaySandbox,
  segment: Segment,
  index: number,
  firstSampleAtMs: number,
) {
  const observation = segment.observation as {
    egressId: string;
    outputPath: string;
  };
  const objectKey = observation.outputPath.replace("{time}", "output");
  const { expectation, stored } = await createRawTrack(
    sandbox,
    objectKey,
    segment.source === "microphone",
    index,
  );
  const file = { sizeBytes: stored.byteLength, durationMs: expectation.durationMs };
  const lease = await backend.invoke<SegmentLease | null>("chapterSegments:claim", {
    segmentId: segment._id,
  });
  if (!lease) throw new Error("Missing track stop lease");
  expect(await backend.invoke("chapterSegments:heartbeat", lease)).toMatchObject({
    operation: "stop",
    egressId: observation.egressId,
    input: {
      role: segment.role,
      source: segment.source,
      participantSid: segment.participantSid,
      trackSid: segment.trackSid,
    },
  });
  const result = {
    kind: "present",
    observation: { ...observation, phase: "stopped", objectKey, file },
  };
  const saved = () => backend.db.tables.chapterSegments.find((row) => row._id === segment._id);
  const before = structuredClone(saved());
  await backend.invoke("chapterSegments:settle", { ...lease, attempt: lease.attempt - 1, result });
  expect(saved()).toEqual(before);
  await backend.invoke("chapterSegments:settle", { ...lease, result });
  expect(saved()).toMatchObject({
    open: false,
    stopRequested: true,
    attempt: lease.attempt,
    observation: result.observation,
  });
  const stopped = structuredClone(saved());
  await backend.invoke("chapterSegments:settle", { ...lease, result });
  await backend.invoke("chapterSegments:settle", {
    ...lease,
    result: { kind: "present", observation: segment.observation },
  });
  expect(saved()).toEqual(stopped);

  const binding = {
    schemaVersion: 1,
    environment: "test",
    recordingId: backend.row("chapterRecordings")._id,
    segmentId: segment._id,
    participantSid: String(segment.participantSid),
    trackSid: String(segment.trackSid),
    egressId: observation.egressId,
    generation: Number(segment.segmentIndex) + 1,
    transportAttempt: lease.attempt,
    authorityVersion: Number(backend.binding().expectedAuthorityRevision),
    objectKey,
    firstSampleAt: Number(backend.row("chapterRecordings").startedAt) + firstSampleAtMs,
    expectation,
  } as const;
  const manifest = {
    ...binding,
    chapterId: backend.row("chapters")._id,
    familyId: String(backend.row("chapters").familyId),
    callId: backend.binding().callId,
    role: segment.role === "remote" ? "remote" : "child",
    source: segment.source === "camera" ? "camera" : "microphone",
  } as const;
  const producer = new LocalChapterCaptureProducer({
    ...sandbox.captureRoots,
    environment: "test",
  });
  await producer.publish(
    manifest,
    async () => buffer(await sandbox.storage.readPinned(stored)),
    AbortSignal.timeout(5_000),
  );
  return {
    metadata: {
      ...binding,
      visibility: "private",
      immutable: true,
      objectVersion: stored.version,
    } as const,
    manifest,
  };
}

export async function verifyTrack(
  backend: Backend,
  sandbox: ReplaySandbox,
  { metadata }: Awaited<ReturnType<typeof stopTrack>>,
) {
  expect(await backend.resolveStoppedTrack(metadata.segmentId)).toEqual({
    egressId: metadata.egressId,
    key: metadata.objectKey,
    byteLength: metadata.expectation.sizeBytes,
  });
  expect(
    await backend.invoke("chapterRetention:admit", {
      metadata: { ...metadata, transportAttempt: metadata.transportAttempt - 1 },
    }),
  ).toBeNull();
  const jobId = await backend.invoke<string | null>("chapterRetention:admit", { metadata });
  if (!jobId) throw new Error("Missing private track retention job");
  expect(await backend.invoke("chapterRetention:admit", { metadata })).toBe(jobId);
  const job = await backend.invoke<ChapterRetentionJob | null>("chapterRetention:claim", { jobId });
  if (!job) throw new Error("Missing private track retention claim");
  const lease = await backend.invoke<ChapterRetentionLease | null>("chapterRetention:loadLease", {
    job,
  });
  if (!lease) throw new Error("Missing private track retention fence");
  const { expiresAt, authorityVersion, binding, expectation } = lease;
  expect(binding).toMatchObject({
    segmentId: metadata.segmentId,
    trackSid: metadata.trackSid,
    egressId: metadata.egressId,
    generation: metadata.generation,
    objectKey: metadata.objectKey,
    objectVersion: metadata.objectVersion,
    offsetMs: metadata.firstSampleAt - Number(backend.row("chapterRecordings").startedAt),
  });
  expect(expectation).toEqual(metadata.expectation);
  const evidence = await verifyChapterSegment(
    {
      source: await sandbox.storage.readPinned({
        key: binding.objectKey,
        version: binding.objectVersion,
        byteLength: expectation.sizeBytes,
        sha256: expectation.sha256,
      }),
      expectation,
      expectedSha256: expectation.sha256,
      maxBytes: expectation.sizeBytes,
      scratchRoot: sandbox.scratchRoot,
      timeoutMs: 5_000,
    },
    { ffmpegPath: process.env.FFMPEG_PATH, ffprobePath: process.env.FFPROBE_PATH },
  );
  if (evidence.status !== "verified") {
    throw new Error(`Paired raw track failed verification: ${evidence.stage}/${evidence.code}`);
  }
  const commit = {
    fence: { job, expiresAt, authorityVersion, binding, expectation },
    receipt: { schemaVersion: 1, binding, evidence },
  };
  expect(
    await backend.invoke("chapterRetention:commit", {
      ...commit,
      fence: { ...commit.fence, expiresAt: expiresAt - 1 },
    }),
  ).toBe("stale");
  expect(await backend.invoke("chapterRetention:commit", commit)).toBe("committed");
  const saved = () => backend.db.tables.chapterRetentionJobs.find(({ _id }) => _id === jobId);
  expect(saved()).toMatchObject({ state: { status: "verified", receipt: commit.receipt } });
  const verified = structuredClone(saved());
  expect(await backend.invoke("chapterRetention:commit", commit)).toBe("duplicate");
  expect(saved()).toEqual(verified);
  return commit.receipt;
}
