import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterRetentionLease } from "../../worker/src/jobs/chapterRetention";
import { createCallFixture, GRANT_ID } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type Row,
} from "./fixtures/invitationDb";

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});
vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: convex.httpActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
  };
});

const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
type Handler = { _handler: (ctx: unknown, args: unknown) => Promise<unknown> };
const retention = await vi.importActual<Record<string, Handler>>(
  "../../../convex/chapterRetention",
);
const env = "test";
const workerSecret = "synthetic-retention-worker-credential";
const purgeSecret = "synthetic-isolated-purge-credential";
const now = ISSUED_AT + 20_000;
const startedAt = now - 10_000;
const stoppedAt = now - 1_000;
const callId = "call-capture";
const chapterId = "chapter-capture";
const recordingId = "recording-capture";
const objectVersion = "capture-version-1";
const binding = {
  environment: env,
  callId,
  chapterId,
  authorityRevision: 3,
  chapterRoomName: "st-chapter-test-synthetic",
  roomSid: "RM_synthetic",
  remoteParticipantId: "remote-synthetic",
  childParticipantId: "child-synthetic",
  supervisorParticipantId: "supervisor-synthetic",
};
const expectation = {
  kind: "audio",
  codec: "aac",
  container: "mov,mp4,m4a,3gp,3g2,mj2",
  timebase: "1/48000",
  durationMs: 1_000,
  durationToleranceMs: 0,
  sizeBytes: 128,
  sha256: "a".repeat(64),
};

function manifestFor(index = 0) {
  return {
    schemaVersion: 1,
    environment: env,
    familyId: FAMILY_ID,
    callId,
    chapterId,
    recordingId,
    segmentId: `segment-${index}`,
    participantSid: `PA_generation_${index}`,
    trackSid: `TR_track_${index}`,
    egressId: `EG_recording_${index}`,
    role: "remote",
    source: "microphone",
    generation: index + 1,
    authorityVersion: 5,
    transportAttempt: 2,
    objectKey: `private/v1/raw${index}-output.m4a`,
    firstSampleAt: startedAt + 100,
    expectation,
  };
}

function admission(manifest = manifestFor()) {
  const { role, source, familyId, callId, chapterId, ...metadata } = manifest;
  return { ...metadata, objectVersion };
}

type Reference = FunctionReference<"mutation" | "query">;
type WorkerDispatch = (reference: Reference, args: unknown) => Promise<unknown>;

function request(
  operation: string,
  args: unknown,
  dispatch: WorkerDispatch,
  secret = workerSecret,
) {
  const path = `/internal/${operation}`;
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing worker route ${path}`);
  const action = match[0] as unknown as {
    _handler: (
      ctx: { runQuery: WorkerDispatch; runMutation: WorkerDispatch },
      request: Request,
    ) => Promise<Response>;
  };
  return action._handler(
    { runQuery: dispatch, runMutation: dispatch },
    new Request(`https://synthetic.convex.site${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify(args),
    }),
  );
}

function fixture(segmentCount = 1) {
  const db = createCallFixture();
  const grant = db.tables.consentGrants.find((row) => row._id === GRANT_ID)!;
  grant.scopes = ["child_session", "chapter_capture", "private_replay"];
  grant.expiresAt = now + 3_600_000;
  db.tables.callSessions.push({
    _id: callId,
    schemaVersion: 1,
    status: "ENDED",
    environment: env,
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
    { _id: "primary-device", adultUserId: OWNER_ID, status: "active", environment: env },
    { _id: "nearby-device", adultUserId: GUARDIAN_ID, status: "active", environment: env },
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
      stopRequestedAt: stoppedAt - 1_000,
      stoppedAt,
      phase: "stopped",
      callId,
      chapterId,
      startAuthorityRevision: 4,
      binding,
      activation: { status: "confirmed" },
      finalizationDueAt: now + 60_000,
    },
  ];
  db.tables.chapterDeletionRequests = [];
  db.tables.chapterRetentionJobs = [];
  db.tables.chapterCaptureIntents = [];
  db.tables.dataRemovalRequests = [];
  db.tables.chapterSegments = Array.from({ length: segmentCount }, (_, index) => {
    const manifest = manifestFor(index);
    return {
      _id: manifest.segmentId,
      schemaVersion: 1,
      recordingId,
      chapter: binding,
      role: manifest.role,
      source: manifest.source,
      segmentIndex: index,
      publishedAt: manifest.firstSampleAt,
      participantSid: manifest.participantSid,
      trackSid: manifest.trackSid,
      open: false,
      stopRequested: true,
      startDispatched: true,
      attempt: manifest.transportAttempt,
      observation: {
        phase: "stopped",
        egressId: manifest.egressId,
        objectKeyPrefix: `private/v1/raw${index}`,
        outputPath: manifest.objectKey,
        objectKey: manifest.objectKey,
        file: { sizeBytes: expectation.sizeBytes, durationMs: expectation.durationMs },
      },
    };
  });
  const scheduled: { name: string; at: number; args: unknown }[] = [];
  const ctx = {
    ...db.asAdult(null),
    db: {
      ...db.db,
      normalizeId: (table: string, id: string) => (id.startsWith(`${table}-`) ? id : null),
      query(table: string) {
        const base = db.db.query(table);
        return {
          ...base,
          withIndex(index: string, range: Parameters<typeof base.withIndex>[1]) {
            if (index !== "by_target" && index !== "by_ready") return base.withIndex(index, range);
            function field(row: Row, path: string) {
              return path
                .split(".")
                .reduce<unknown>(
                  (value, part) =>
                    value && typeof value === "object"
                      ? (value as Record<string, unknown>)[part]
                      : undefined,
                  row,
                );
            }
            const checks: ((row: Row) => boolean)[] = [];
            const unsupported = () => {
              throw new Error("Unsupported test range");
            };
            const q = {
              eq: (path: string, value: unknown) => {
                checks.push((row) => field(row, path) === value);
                return q;
              },
              lte: (path: string, value: unknown) => {
                checks.push((row) => Number(field(row, path)) <= Number(value));
                return q;
              },
              gt: unsupported,
              gte: unsupported,
              lt: unsupported,
            };
            range(q);
            return {
              ...base,
              take: async (count: number) =>
                (await base.collect())
                  .filter((row) => checks.every((check) => check(row)))
                  .slice(0, count),
            };
          },
        };
      },
    },
    scheduler: {
      runAt: async (at: number, ref: Reference, args: unknown) => {
        scheduled.push({ name: getFunctionName(ref), at, args });
      },
    },
  };
  const dispatch: WorkerDispatch = (reference, args) => {
    const operation = getFunctionName(reference).split(":")[1];
    return operation === "captureList" || operation === "listReady" || operation === "loadLease"
      ? retention[operation]._handler(ctx, args)
      : db.runMutation(() => retention[operation]._handler(ctx, args));
  };
  const send = async (operation: string, args: unknown) => {
    const response = await request(`chapter-retention/${operation}`, args, dispatch);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json();
  };
  const reserve = (manifest = manifestFor()) => send("capture-reserve", { manifest });
  const admit = (intentId: string) => send("capture-admit", { intentId, metadata: admission() });
  const list = (cursor?: string) => send("capture-list", { cursor });
  return { send, reserve, admit, list, scheduled, tables: db.tables };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubEnv("APP_ENV", env);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  vi.stubEnv("CHAPTER_RETENTION_WORKER_SECRET", workerSecret);
  vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", purgeSecret);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("chapter capture worker transport", () => {
  it("fails closed before dispatch on production, bad credentials, extra fields and oversized input", async () => {
    const dispatch = vi.fn<WorkerDispatch>();
    vi.stubEnv("APP_ENV", "production");
    expect((await request("chapter-retention/list", {}, dispatch)).status).toBe(404);
    vi.stubEnv("APP_ENV", env);
    expect((await request("chapter-retention/list", {}, dispatch, purgeSecret)).status).toBe(401);
    expect((await request("chapter-retention/list", { extraneous: true }, dispatch)).status).toBe(
      400,
    );
    expect(
      (await request("chapter-retention/list", { oversized: "a".repeat(16_384) }, dispatch)).status,
    ).toBe(413);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("registers purge commands with an isolated credential and direct responses", async () => {
    const dispatch = vi.fn<WorkerDispatch>().mockResolvedValue(true);
    const args = {
      fence: { deletionId: "deletion-a", targetId: "target-a", attempt: 1 },
      versionId: null,
    };
    expect((await request("chapter-purge/authorize", args, dispatch)).status).toBe(401);
    const authorized = await request("chapter-purge/authorize", args, dispatch, purgeSecret);
    expect(await authorized.json()).toBe(true);
    expect(dispatch.mock.calls.map(([ref, value]) => [getFunctionName(ref), value])).toEqual([
      ["chapterPurge:authorize", args],
    ]);
    await request(
      "chapter-purge/claim",
      { deletionId: "deletion-a", captureEnabled: true },
      dispatch,
      purgeSecret,
    );
    const [reference, forwarded] = dispatch.mock.calls[1];
    expect(getFunctionName(reference)).toBe("chapterPurge:claim");
    expect(forwarded).toEqual({ deletionId: "deletion-a", captureEnabled: true });
  });

  it("keeps a null provider key held and discovers late evidence under the same segment generation", async () => {
    const f = fixture();
    const segment = f.tables.chapterSegments[0];
    const complete = segment.observation;
    segment.observation = { ...(complete as object), objectKey: null, file: null };
    expect((await f.list()).candidates).toEqual([
      expect.objectContaining({ objectKey: null, generation: 1 }),
    ]);
    expect(await f.reserve()).toBeNull();
    expect(f.tables.chapterCaptureIntents).toHaveLength(0);
    segment.observation = complete;
    expect((await f.list()).candidates).toEqual([
      expect.objectContaining({ objectKey: manifestFor().objectKey, generation: 1 }),
    ]);
    expect(await f.reserve()).toEqual(expect.any(String));
    expect(f.tables.chapterCaptureIntents[0]).toMatchObject({
      manifest: manifestFor(),
      writeUntil: now + 120_000,
    });
    expect(f.tables.chapterCaptureIntents[0]).not.toHaveProperty("objectVersion");
  });

  it("paginates all historical generations and never reuses one segment's seal for another", async () => {
    const f = fixture(17);
    const first = await f.list();
    expect(first.candidates.map(({ generation }: { generation: number }) => generation)).toEqual(
      Array.from({ length: 16 }, (_, i) => i + 1),
    );
    expect(await f.list(first.cursor)).toMatchObject({
      candidates: [{ generation: 17 }],
      cursor: null,
    });
    const id = await f.reserve();
    expect(
      await f.send("capture-admit", { intentId: id, metadata: admission(manifestFor(1)) }),
    ).toBe("stale");
    expect(f.tables.chapterRetentionJobs).toHaveLength(0);
  });

  it("deduplicates concurrent reserves and commits exactly one immutable version", async () => {
    const f = fixture();
    const [first, second] = await Promise.all([f.reserve(), f.reserve()]);
    expect(first).toEqual(expect.any(String));
    expect(second).toBe(first);
    expect(
      await f.reserve({
        ...manifestFor(),
        expectation: { ...expectation, sha256: "b".repeat(64) },
      }),
    ).toBeNull();
    expect(await f.reserve({ ...manifestFor(), firstSampleAt: startedAt + 99 })).toBeNull();
    expect((await Promise.all([f.admit(first), f.admit(first)])).sort()).toEqual([
      "admitted",
      "duplicate",
    ]);
    expect(
      await f.send("capture-admit", {
        intentId: first,
        metadata: { ...admission(), objectVersion: "wrong-version" },
      }),
    ).toBe("stale");
    expect(f.tables.chapterCaptureIntents).toHaveLength(1);
    expect(f.tables.chapterRetentionJobs).toHaveLength(1);
    expect(f.tables.chapterCaptureIntents[0]).toMatchObject({
      objectVersion,
      jobId: f.tables.chapterRetentionJobs[0]._id,
    });
    expect((await f.list()).candidates).toEqual([]);
  });

  it("lets exact deletion take precedence over a late install and keeps the unreceipted target visible", async () => {
    const f = fixture();
    f.tables.chapterDeletionRequests.push({
      _id: "sibling-deletion",
      chapterId: "sibling-chapter",
      profileId: PROFILE_ID,
    });
    const id = await f.reserve();
    expect(id).toEqual(expect.any(String));
    f.tables.chapterDeletionRequests.push({
      _id: "exact-deletion",
      chapterId,
      profileId: PROFILE_ID,
    });
    expect(await f.reserve()).toBeNull();
    expect(await f.admit(id)).toBe("stale");
    expect(f.tables.chapterRetentionJobs).toHaveLength(0);
    expect(f.tables.chapterCaptureIntents).toEqual([
      expect.objectContaining({ _id: id, chapterId, manifest: manifestFor() }),
    ]);
  });

  it("claims, loads, renews, commits and replays the same receipt after a lost acknowledgement", async () => {
    const f = fixture();
    const id = await f.reserve();
    expect(await f.admit(id)).toBe("admitted");
    const [jobId] = await f.send("list", {});
    const job = await f.send("claim", { jobId });
    expect(await f.send("claim", { jobId })).toBeNull();
    const lease: ChapterRetentionLease = await f.send("load", { job });
    vi.setSystemTime(now + 50_000);
    expect(await f.send("heartbeat", { job })).toBe(true);
    vi.setSystemTime(now + 70_000);
    expect(await f.send("load", { job })).toEqual(lease);
    const fence = {
      job,
      expiresAt: lease.expiresAt,
      binding: lease.binding,
      authorityVersion: lease.authorityVersion,
      expectation,
    };
    const receipt = {
      schemaVersion: 1,
      binding: lease.binding,
      evidence: {
        ...expectation,
        expectedDurationMs: expectation.durationMs,
        schemaVersion: 1,
        status: "verified",
        streamCount: 1,
        decoded: true,
        scratchRemoved: true,
      },
    };
    expect(await f.send("commit", { fence, receipt })).toBe("committed");
    vi.setSystemTime(lease.expiresAt + 1);
    expect(await f.send("commit", { fence, receipt })).toBe("duplicate");
    expect(f.scheduled.filter(({ name }) => name === "chapterFinalization:reconcile")).toEqual([
      { name: "chapterFinalization:reconcile", args: { recordingId }, at: now + 70_000 },
    ]);
  });

  it("fences a delayed heartbeat and held capture retries after quarantine", async () => {
    const f = fixture();
    const id = await f.reserve();
    vi.setSystemTime(now + 120_000);
    expect(await f.admit(id)).toBe("stale");
    expect(await f.reserve()).toBe(id);
    expect(await f.admit(id)).toBe("admitted");
    const [jobId] = await f.send("list", {});
    const job = await f.send("claim", { jobId });
    vi.setSystemTime(now + 130_000);
    f.tables.chapterDeletionRequests.push({ _id: "exact-deletion", chapterId });
    expect(await f.send("heartbeat", { job })).toBe(false);
    expect(await f.send("load", { job })).toBeNull();
    expect(await f.send("fail", { job, code: "timeout" })).toBe(false);
    expect(f.tables.chapterRetentionJobs[0].state).toMatchObject({ status: "cancelled" });
  });

  it("rejects an expired attempt despite consecutive timely heartbeats", async () => {
    const f = fixture();
    expect(await f.admit(await f.reserve())).toBe("admitted");
    const [jobId] = await f.send("list", {});
    const job = await f.send("claim", { jobId });
    const lease: ChapterRetentionLease = await f.send("load", { job });
    expect(lease.expiresAt).toBe(now + 660_000);
    for (let elapsed = 50_000; elapsed < 660_000; elapsed += 50_000) {
      vi.setSystemTime(now + elapsed);
      expect(await f.send("heartbeat", { job })).toBe(true);
    }
    vi.setSystemTime(lease.expiresAt);
    expect(await f.send("heartbeat", { job })).toBe(false);
    expect(await f.send("load", { job })).toBeNull();
    expect(await f.send("fail", { job, code: "timeout" })).toBe(false);
  });
});
