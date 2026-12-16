import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chapterTurnStages,
  type ChapterTurnUsage,
} from "../../../packages/validators/src/chapterTurnProcessing";
import { createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  OWNER_MEMBERSHIP_ID,
  PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const server = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: server.internalMutationGeneric,
    mutation: server.mutationGeneric,
    query: server.queryGeneric,
  };
});

type Handler<Args, Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
const { page } = await vi.importActual<{
  page: Handler<{ familyId: string; cursor: string | null }, unknown>;
}>("../../../convex/usageEconomics");
const { register } = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" }, { deviceId: string }>;
}>("../../../convex/devices");

const chapterId = "private-fixture-chapter";
const createdAt = ISSUED_AT - 1000;
const familyPageSize = 8;
const maxJobs = 64;
const callId = `call-${chapterId}`;
const boundaryId = "private-fixture-boundary";
const recordingId = "private-fixture-recording";
const roomBinding = {
  environment: "test",
  callId,
  chapterId,
  authorityRevision: 5,
  chapterRoomName: `st-chapter-test-${"a".repeat(40)}`,
  roomSid: "RM_fixture",
  remoteParticipantId: `chapter-remote-${"d".repeat(40)}`,
  childParticipantId: `chapter-child-${"c".repeat(40)}`,
  supervisorParticipantId: "private-supervisor",
};
const maxSegments = 64;
const maxEvents = 512;
const deliveryUsage = {
  tickets: 4,
  providerAccepted: 1,
  providerRejected: 1,
  unregistered: 1,
  unavailable: 0,
  foregroundAcks: 2,
  videoBytes: 1_048_576,
  captionsBytes: 0,
  thumbnailBytes: 8192,
};

const successfulUsage = chapterTurnStages.map((stage, index): ChapterTurnUsage => ({
  stage,
  provider: "fixture",
  status: "succeeded",
  model: `fixture-${stage}`,
  unit: index === 0 ? "audio_ms" : "request",
  units: index === 0 ? 500 : 1,
  costMicros: 0,
}));

function settledJob(overrides: Partial<Row> = {}): Row {
  return {
    _id: "private-fixture-job",
    callId,
    schemaVersion: 1,
    chapterId,
    environment: "test",
    processingMode: "synthetic",
    status: "published",
    attempt: 2,
    settlements: [
      {
        attempt: 1,
        workerId: "private-fixture-worker",
        leaseDigest: "a".repeat(64),
        outcome: "provider_unavailable",
        usage: [{ ...successfulUsage[0], status: "failed", units: 200 }],
      },
      {
        attempt: 2,
        workerId: "private-fixture-worker",
        leaseDigest: "b".repeat(64),
        sceneDigest: "c".repeat(64),
        outcome: "finished",
        usage: successfulUsage,
      },
    ],
    ...overrides,
  };
}

function seedChapter(fixture: ReturnType<typeof createCallFixture>, overrides: Partial<Row> = {}) {
  const chapter = {
    _id: chapterId,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "READY",
    version: 1,
    createdAt,
    updatedAt: ISSUED_AT,
    ...overrides,
  };
  fixture.tables.chapters.push(chapter);
  fixture.tables.callSessions.push({
    _id: `call-${chapter._id}`,
    schemaVersion: 1,
    environment: "test",
    chapterId: chapter._id,
    familyId: chapter.familyId,
    profileId: chapter.profileId,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    status: "ENDED",
    open: false,
    version: 12,
    authorityRevision: 6,
  });
}

function computeAttempt(
  number: number,
  observations: { stage: string; cpuMicros: number | null }[],
  overrides: Record<string, unknown> = {},
) {
  return {
    attemptId: `private-fixture-composition-${number}`,
    claimedAt: createdAt + number,
    observations,
    sealed: false,
    ...overrides,
  };
}

function seedComposition(
  fixture: ReturnType<typeof createCallFixture>,
  jobOverrides: Partial<Row> = {},
  boundaryOverrides: Partial<Row> = {},
) {
  fixture.tables.chapterCompositionOutbox.push({
    _id: "private-fixture-composition",
    schemaVersion: 1,
    kind: "COMPOSE_REPLAY",
    status: "READY",
    chapterId,
    boundaryId,
    manifestVersion: 1,
    idempotencyKey: `compose:${chapterId}:1`,
    attempt: 1,
    chapterVersion: 2,
    computeAttempts: [computeAttempt(1, [{ stage: "render", cpuMicros: 42 }])],
    ...jobOverrides,
  });
  fixture.tables.chapterReplayBoundaries.push({
    _id: boundaryId,
    schemaVersion: 1,
    chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    callId,
    environment: "test",
    chapterVersion: 1,
    ...boundaryOverrides,
  });
}

function seedRecording(
  fixture: ReturnType<typeof createCallFixture>,
  overrides: Partial<Row> = {},
) {
  fixture.tables.chapterRecordings.push({
    _id: recordingId,
    schemaVersion: 1,
    callId,
    chapterId,
    binding: roomBinding,
    ...overrides,
  });
}

function segment(index: number, overrides: Partial<Row> = {}): Row {
  return {
    _id: `private-fixture-segment-${index}`,
    schemaVersion: 1,
    recordingId,
    chapter: roomBinding,
    trackSid: `TR_fixture_${index}`,
    role: "remote",
    source: "microphone",
    segmentIndex: index,
    startDispatched: true,
    open: false,
    observation: { egressId: `EG_fixture_${index}`, phase: "stopped", file: { durationMs: 500 } },
    ...overrides,
  };
}

function egressEvent(index: number, eventId: string, overrides: Record<string, unknown> = {}): Row {
  return {
    _id: eventId,
    schemaVersion: 1,
    recordingId,
    event: {
      eventId,
      kind: "egress",
      phase: "stopped",
      egressId: `EG_fixture_${index}`,
      trackSid: `TR_fixture_${index}`,
      roomName: roomBinding.chapterRoomName,
      roomSid: roomBinding.roomSid,
      occurredAt: ISSUED_AT,
      providerStartedAtNs: "1000000000000000000",
      providerEndedAtNs: "1000000000000000019",
      ...overrides,
    },
  };
}

function presenceEvent(
  connectionId: string,
  kind: "joined" | "left",
  occurredAt: number,
  overrides: Partial<Row> = {},
): Row {
  const eventId = `${connectionId}-${kind}`;
  return {
    _id: eventId,
    schemaVersion: 1,
    callId,
    chapterId,
    environment: "test",
    provisionIntentId: "private-fixture-provision",
    roomName: roomBinding.chapterRoomName,
    roomSid: roomBinding.roomSid,
    callVersion: kind === "joined" ? 7 : 10,
    authorityRevision: 5,
    role: "child",
    identity: roomBinding.childParticipantId,
    connectionId,
    eventId,
    kind,
    occurredAt,
    createdAt: ISSUED_AT,
    ...overrides,
  };
}

async function setup() {
  const fixture = createCallFixture();
  for (const grant of fixture.tables.consentGrants)
    grant.scopes = ["child_session", "private_replay"];
  fixture.tables.chapterTurnJobs = [];
  fixture.tables.chapterCompositionOutbox = [];
  fixture.tables.chapterReplayBoundaries = [];
  fixture.tables.chapterRecordings = [];
  fixture.tables.chapterSegments = [];
  fixture.tables.chapterSegmentEvents = [];
  fixture.tables.chapterPresenceEvents = [];
  fixture.tables.chapterDeletionRequests = [];
  fixture.tables.dataRemovalRequests = [];
  const { deviceId } = await register._handler(fixture.caller, {
    environment: "test",
    platform: "web",
  });

  // The shared fixture sorts by filtered fields. Model the chapter index's full ordering.
  const query = fixture.db.query;
  const jobReads = vi.fn<(limit: number) => void>();
  const compositionReads = vi.fn<(table: string, limit: number) => void>();
  const egressReads = vi.fn<(table: string, limit: number) => void>();
  const presenceReads = vi.fn<(limit: number) => void>();
  const queryReads = vi.spyOn(fixture.db, "query").mockImplementation((table) => {
    const source = query(table);
    const egressIndex =
      table === "chapterRecordings"
        ? "by_call"
        : table === "chapterSegments"
          ? "by_stream"
          : table === "chapterSegmentEvents"
            ? "by_track_kind"
            : null;
    if (egressIndex !== null) {
      return {
        ...source,
        withIndex(index, build) {
          expect(index).toBe(egressIndex);
          const indexed = source.withIndex(index, build);
          return {
            ...indexed,
            take(limit) {
              egressReads(table, limit);
              return indexed.take(limit);
            },
          };
        },
      };
    }
    if (table === "chapterPresenceEvents") {
      return {
        ...source,
        withIndex(index, build) {
          expect(index).toBe("by_chapter");
          const indexed = source.withIndex(index, build);
          return {
            ...indexed,
            take(limit) {
              presenceReads(limit);
              return indexed.take(limit);
            },
          };
        },
      };
    }
    if (table === "chapterCompositionOutbox" || table === "chapterReplayBoundaries") {
      return {
        ...source,
        withIndex(index, build) {
          expect(index).toBe("by_chapter");
          const indexed = source.withIndex(index, build);
          return {
            ...indexed,
            take(limit) {
              compositionReads(table, limit);
              return indexed.take(limit);
            },
          };
        },
      };
    }
    if (table !== "chapters" && table !== "chapterTurnJobs") return source;
    return {
      ...source,
      withIndex(index, build) {
        const indexed = source.withIndex(index, build);
        if (table === "chapterTurnJobs") {
          expect(index).toBe("by_chapter");
          return {
            ...indexed,
            take(limit) {
              jobReads(limit);
              return indexed.take(limit);
            },
          };
        }
        expect(index).toBe("by_family_created");
        return {
          ...indexed,
          order(direction) {
            expect(direction).toBe("desc");
            return {
              ...indexed,
              async paginate(options) {
                expect(options).toMatchObject({
                  numItems: familyPageSize,
                  maximumRowsRead: familyPageSize,
                });
                const offset = options.cursor === null ? 0 : Number(options.cursor);
                if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("InvalidCursor");
                const rows = (await indexed.collect()).sort(
                  (left, right) => Number(right.createdAt) - Number(left.createdAt),
                );
                const end = offset + options.numItems;
                return {
                  page: rows.slice(offset, end),
                  isDone: end >= rows.length,
                  continueCursor: String(end),
                };
              },
            };
          },
        };
      },
    };
  });
  return {
    ...fixture,
    deviceId,
    jobReads,
    compositionReads,
    egressReads,
    presenceReads,
    queryReads,
  };
}

const args = { familyId: FAMILY_ID, cursor: null };
const denied = { data: { code: "usage_access_denied" } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("registered chapter usage query", () => {
  it("returns saved fixture quantities and attempts without receipt metadata or inferred prices", async () => {
    const fixture = await setup();
    seedChapter(fixture);
    fixture.tables.chapterTurnJobs.push(
      settledJob(),
      settledJob({ _id: "legacy-job", attempt: 1, settlements: undefined }),
      settledJob({ _id: "unclaimed-job", attempt: 0, settlements: undefined }),
      settledJob({ _id: "cross-environment-job", environment: "development" }),
      settledJob({ _id: "cross-call-job", callId: "other-call" }),
      settledJob({ _id: "cross-chapter-job", chapterId: "other-chapter" }),
    );
    const before = fixture.snapshot();

    await expect(page._handler(fixture.caller, args)).resolves.toEqual({
      chapters: [
        {
          createdAt,
          summary: {
            attempts: 3,
            failedAttempts: 1,
            retries: 1,
            unmeasuredAttempts: 1,
            stages: [
              {
                stage: "stt",
                provider: "fixture",
                unit: "audio_ms",
                units: 700,
                failed: 1,
                blocked: 0,
              },
              ...chapterTurnStages.slice(1).map((stage) => ({
                stage,
                provider: "fixture",
                unit: "request",
                units: 1,
                failed: 0,
                blocked: 0,
              })),
            ],
            estimatedUsd: null,
            reconciledUsd: null,
          },
        },
      ],
      nextCursor: null,
    });
    expect(fixture.snapshot()).toEqual(before);
  });

  it("projects only saved delivery quantities and preserves missing history", async () => {
    const fixture = await setup();
    seedChapter(fixture, { deliveryUsage });
    seedChapter(fixture, { _id: "legacy-chapter", createdAt: createdAt - 1 });
    const emptySummary = {
      attempts: 0,
      failedAttempts: 0,
      retries: 0,
      unmeasuredAttempts: 0,
      stages: [],
      estimatedUsd: null,
      reconciledUsd: null,
    };

    await expect(page._handler(fixture.caller, args)).resolves.toStrictEqual({
      chapters: [
        { createdAt, summary: emptySummary, deliveryUsage },
        { createdAt: createdAt - 1, summary: emptySummary },
      ],
      nextCursor: null,
    });
  });

  it("projects only the observed retry totals when chapter and boundary versions have advanced", async () => {
    const fixture = await setup();
    seedChapter(fixture, { version: 7 });
    seedComposition(fixture, {
      attempt: 2,
      chapterVersion: 6,
      computeAttempts: [
        computeAttempt(
          1,
          [
            { stage: "render", cpuMicros: 150_000 },
            { stage: "thumbnail", cpuMicros: 100_000 },
            { stage: "replayProbe", cpuMicros: null },
            { stage: "replayDecode", cpuMicros: 50_000 },
            { stage: "thumbnailVerify", cpuMicros: null },
            { stage: "replayProbe", cpuMicros: null },
          ],
          { sealed: true, terminalAt: createdAt + 10, outcome: "failed" },
        ),
        computeAttempt(
          2,
          [
            { stage: "render", cpuMicros: 800_000 },
            { stage: "thumbnail", cpuMicros: 200_000 },
            { stage: "replayProbe", cpuMicros: null },
            { stage: "replayDecode", cpuMicros: 155_000 },
            { stage: "thumbnailVerify", cpuMicros: 0 },
            { stage: "replayProbe", cpuMicros: null },
            { stage: "replayProbe", cpuMicros: null },
          ],
          { terminalAt: createdAt + 20, outcome: "committed" },
        ),
      ],
    });
    const before = fixture.snapshot();

    await expect(page._handler(fixture.caller, args)).resolves.toStrictEqual({
      chapters: [
        {
          createdAt,
          summary: {
            attempts: 0,
            failedAttempts: 0,
            retries: 0,
            unmeasuredAttempts: 0,
            stages: [],
            estimatedUsd: null,
            reconciledUsd: null,
          },
          compositionUsage: {
            attempts: 2,
            sealedAttempts: 1,
            measuredChildren: 7,
            unmeasuredChildren: 6,
            observedCpuMicros: 1_455_000,
          },
        },
      ],
      nextCursor: null,
    });
    expect(fixture.compositionReads.mock.calls).toEqual([
      ["chapterCompositionOutbox", 2],
      ["chapterReplayBoundaries", 2],
    ]);
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([null, 0])(
    "preserves partial history with a CPU observation of %s",
    async (cpuMicros) => {
      const fixture = await setup();
      seedChapter(fixture, { status: "COMPOSING" });
      seedComposition(fixture, {
        status: "RUNNING",
        attempt: 3,
        computeAttempts: [computeAttempt(3, [{ stage: "render", cpuMicros }])],
      });

      await expect(page._handler(fixture.caller, args)).resolves.toMatchObject({
        chapters: [
          {
            compositionUsage: {
              attempts: 3,
              sealedAttempts: 0,
              measuredChildren: cpuMicros === null ? 0 : 1,
              unmeasuredChildren: cpuMicros === null ? 1 : 0,
              observedCpuMicros: cpuMicros,
            },
          },
        ],
      });
    },
  );

  it.each([
    ["legacy history", { computeAttempts: undefined }, {}],
    ["empty history", { computeAttempts: [] }, {}],
    ["out-of-bounds claim", { attempt: 4 }, {}],
    [
      "too many entries for claims",
      { computeAttempts: [computeAttempt(1, []), computeAttempt(2, [])] },
      {},
    ],
    [
      "invalid CPU",
      { computeAttempts: [computeAttempt(1, [{ stage: "render", cpuMicros: 86_400_000_001 }])] },
      {},
    ],
    [
      "invalid stage",
      { computeAttempts: [computeAttempt(1, [{ stage: "private-stage", cpuMicros: 1 }])] },
      {},
    ],
    ["empty seal", { computeAttempts: [computeAttempt(1, [], { sealed: true })] }, {}],
    [
      "duplicate attempt",
      {
        attempt: 2,
        computeAttempts: [
          computeAttempt(1, [], { terminalAt: createdAt, outcome: "failed" }),
          computeAttempt(1, []),
        ],
      },
      {},
    ],
    ["boundary ID mismatch", { boundaryId: "different-boundary" }, {}],
    ["family mismatch", {}, { familyId: "other-family" }],
    ["profile mismatch", {}, { profileId: "other-profile" }],
    ["call mismatch", {}, { callId: "other-call" }],
    ["environment mismatch", {}, { environment: "development" }],
  ] as const)(
    "omits %s while keeping authorized delivery and turn usage",
    async (_, job, boundary) => {
      const fixture = await setup();
      seedChapter(fixture, { deliveryUsage });
      seedComposition(fixture, job, boundary);
      fixture.tables.chapterTurnJobs.push(settledJob());

      const result = await page._handler(fixture.caller, args);
      expect(result).toMatchObject({ chapters: [{ deliveryUsage, summary: { attempts: 2 } }] });
      expect(result).not.toHaveProperty("chapters.0.compositionUsage");
    },
  );

  it.each(["chapterCompositionOutbox", "chapterReplayBoundaries"] as const)(
    "omits history when %s has zero or multiple matching rows",
    async (table) => {
      const fixture = await setup();
      seedChapter(fixture);
      seedComposition(fixture);
      const [row] = fixture.tables[table];
      fixture.tables[table] = [{ ...row, chapterId: "other-chapter" }];
      expect(await page._handler(fixture.caller, args)).not.toHaveProperty(
        "chapters.0.compositionUsage",
      );
      fixture.tables[table] = [row, { ...row, _id: "duplicate" }];
      expect(await page._handler(fixture.caller, args)).not.toHaveProperty(
        "chapters.0.compositionUsage",
      );
    },
  );

  it("rejects malformed delivery quantities without exposing stored values", async () => {
    const fixture = await setup();
    seedChapter(fixture, {
      deliveryUsage: { ...deliveryUsage, providerTicket: "private-fixture-ticket" },
    });

    await expect(page._handler(fixture.caller, args)).rejects.toMatchObject({
      data: { code: "usage_unavailable" },
    });
  });

  it("counts dispatched tracks once and sums settled stopped and failed observations exactly", async () => {
    const fixture = await setup();
    seedChapter(fixture, { deliveryUsage });
    seedRecording(fixture);
    fixture.tables.chapterSegments.push(
      segment(0),
      segment(1, { observation: { egressId: "EG_fixture_1", phase: "failed", file: null } }),
      segment(2),
      segment(3, { open: true }),
      segment(4, { observation: undefined }),
      segment(5, { startDispatched: false }),
      segment(6, { recordingId: "other-recording" }),
    );
    fixture.tables.chapterSegmentEvents.push(
      egressEvent(0, "measured"),
      egressEvent(0, "identical-pair-with-another-event-id"),
      egressEvent(0, "legacy", { providerStartedAtNs: undefined, providerEndedAtNs: undefined }),
      egressEvent(0, "unrelated-room", {
        roomSid: "RM_other",
        providerEndedAtNs: "1000000000000000038",
      }),
      {
        ...egressEvent(0, "unrelated-recording", { providerEndedAtNs: "1000000000000000038" }),
        recordingId: "other-recording",
      },
      egressEvent(1, "failed-with-runtime", { phase: "failed", providerStartedAtNs: "1" }),
      egressEvent(3, "still-open"),
      egressEvent(4, "unconfirmed"),
      egressEvent(5, "undispatched"),
    );
    const before = fixture.snapshot();
    await expect(page._handler(fixture.caller, args)).resolves.toStrictEqual({
      chapters: [
        {
          createdAt,
          summary: {
            attempts: 0,
            failedAttempts: 0,
            retries: 0,
            unmeasuredAttempts: 0,
            stages: [],
            estimatedUsd: null,
            reconciledUsd: null,
          },
          deliveryUsage,
          egressUsage: {
            measuredRecordings: 2,
            unmeasuredRecordings: 3,
            observedRuntimeNs: "1000000000000000037",
          },
        },
      ],
      nextCursor: null,
    });
    expect(fixture.egressReads.mock.calls).toEqual([
      ["chapterRecordings", 2],
      ["chapterSegments", maxSegments + 1],
      ["chapterSegmentEvents", maxEvents + 1],
    ]);
    expect(fixture.snapshot()).toEqual(before);
  });

  it("distinguishes a measured zero from missing and nonterminal evidence", async () => {
    const fixture = await setup();
    seedChapter(fixture);
    seedRecording(fixture);
    fixture.tables.chapterSegments.push(segment(0), segment(1));
    fixture.tables.chapterSegmentEvents.push(
      egressEvent(0, "zero", { providerEndedAtNs: "1000000000000000000" }),
      egressEvent(1, "legacy", { providerStartedAtNs: undefined, providerEndedAtNs: undefined }),
      egressEvent(1, "active", { phase: "active" }),
    );
    const usage = { measuredRecordings: 1, unmeasuredRecordings: 1, observedRuntimeNs: "0" };
    await expect(page._handler(fixture.caller, args)).resolves.toMatchObject({
      chapters: [{ egressUsage: usage }],
    });
    fixture.tables.chapterSegmentEvents.shift();
    await expect(page._handler(fixture.caller, args)).resolves.toMatchObject({
      chapters: [
        {
          egressUsage: { measuredRecordings: 0, unmeasuredRecordings: 2, observedRuntimeNs: null },
        },
      ],
    });
  });

  it.each([
    ["different pair", { providerEndedAtNs: "1000000000000000020" }],
    [
      "different pair with equal elapsed time",
      { providerStartedAtNs: "1000000000000000001", providerEndedAtNs: "1000000000000000020" },
    ],
    ["different egress", { egressId: "EG_other" }],
    ["different track", { trackSid: "TR_other" }],
    ["different terminal phase", { phase: "failed" }],
    ["missing half of the stored pair", { providerStartedAtNs: undefined }],
    ["out-of-range stored pair", { providerEndedAtNs: "9223372036854775808" }],
  ] as const)("keeps a %s unmeasured in either event order", async (_, overrides) => {
    const fixture = await setup();
    seedChapter(fixture);
    seedRecording(fixture);
    fixture.tables.chapterSegments.push(segment(0), segment(1));
    const known = egressEvent(0, "known");
    const conflicting = egressEvent(0, "conflicting", overrides);
    for (const events of [
      [known, conflicting],
      [conflicting, known],
    ]) {
      fixture.tables.chapterSegmentEvents = [...events, egressEvent(1, "unaffected")];
      await expect(page._handler(fixture.caller, args)).resolves.toMatchObject({
        chapters: [
          {
            egressUsage: {
              measuredRecordings: 1,
              unmeasuredRecordings: 1,
              observedRuntimeNs: "19",
            },
          },
        ],
      });
    }
  });

  it.each([
    { trackSid: "TR_fixture_0" },
    { observation: { egressId: "EG_fixture_0", phase: "stopped" } },
  ])("treats overlapping dispatched bindings as unmeasured", async (overrides) => {
    const fixture = await setup();
    seedChapter(fixture);
    seedRecording(fixture);
    fixture.tables.chapterSegments.push(segment(0), segment(1, overrides));
    fixture.tables.chapterSegmentEvents.push(egressEvent(0, "first"), egressEvent(1, "second"));
    await expect(page._handler(fixture.caller, args)).resolves.toMatchObject({
      chapters: [
        {
          egressUsage: { measuredRecordings: 0, unmeasuredRecordings: 2, observedRuntimeNs: null },
        },
      ],
    });
  });

  it.each([
    ["recording chapter", { chapterId: "other-chapter" }, {}],
    ["recording binding call", { binding: { ...roomBinding, callId: "other-call" } }, {}],
    ["recording environment", { binding: { ...roomBinding, environment: "development" } }, {}],
    ["segment room", {}, { chapter: { ...roomBinding, roomSid: "RM_other" } }],
    ["segment authority", {}, { chapter: { ...roomBinding, authorityRevision: 4 } }],
    ["segment chapter", {}, { chapter: { ...roomBinding, chapterId: "other-chapter" } }],
    ["undispatched", {}, { startDispatched: false }],
  ] as const)(
    "omits unsafe or absent %s history before reading events",
    async (_, recording, track) => {
      const fixture = await setup();
      seedChapter(fixture, { deliveryUsage });
      seedRecording(fixture, recording);
      fixture.tables.chapterSegments.push(segment(0, track));
      fixture.tables.chapterSegmentEvents.push(egressEvent(0, "unread"));
      const result = await page._handler(fixture.caller, args);
      expect(result).toMatchObject({ chapters: [{ deliveryUsage }] });
      expect(result).not.toHaveProperty("chapters.0.egressUsage");
      expect(fixture.egressReads).not.toHaveBeenCalledWith(
        "chapterSegmentEvents",
        expect.anything(),
      );
    },
  );

  it("omits ambiguous recording rows and a recording bound to the adult lobby", async () => {
    const fixture = await setup();
    seedChapter(fixture);
    seedRecording(fixture);
    fixture.tables.chapterSegments.push(segment(0));
    fixture.tables.chapterSegmentEvents.push(egressEvent(0, "unread"));
    await fixture.db.patch(callId, {
      adultLobby: { roomName: "other-name", roomSid: roomBinding.roomSid },
    });
    expect(await page._handler(fixture.caller, args)).not.toHaveProperty("chapters.0.egressUsage");
    await fixture.db.patch(callId, { adultLobby: undefined });
    seedRecording(fixture, { _id: "duplicate-recording" });
    expect(await page._handler(fixture.caller, args)).not.toHaveProperty("chapters.0.egressUsage");
    expect(fixture.egressReads.mock.calls).toEqual([
      ["chapterRecordings", 2],
      ["chapterRecordings", 2],
    ]);
  });

  it("omits truncated egress history while keeping other usage", async () => {
    const fixture = await setup();
    seedChapter(fixture, { deliveryUsage });
    seedRecording(fixture);
    fixture.tables.chapterSegments = Array.from({ length: maxSegments }, (_, i) => segment(i));
    fixture.tables.chapterSegmentEvents = Array.from({ length: maxEvents }, (_, i) =>
      egressEvent(0, `event-${i}`),
    );
    await expect(page._handler(fixture.caller, args)).resolves.toMatchObject({
      chapters: [
        {
          deliveryUsage,
          egressUsage: {
            measuredRecordings: 1,
            unmeasuredRecordings: maxSegments - 1,
            observedRuntimeNs: "19",
          },
        },
      ],
    });
    fixture.tables.chapterSegmentEvents.push(egressEvent(0, "over-limit"));
    const truncatedEvents = await page._handler(fixture.caller, args);
    expect(truncatedEvents).toMatchObject({ chapters: [{ deliveryUsage }] });
    expect(truncatedEvents).not.toHaveProperty("chapters.0.egressUsage");

    fixture.egressReads.mockClear();
    fixture.tables.chapterSegments.push(segment(maxSegments));
    const truncatedSegments = await page._handler(fixture.caller, args);
    expect(truncatedSegments).toMatchObject({ chapters: [{ deliveryUsage }] });
    expect(truncatedSegments).not.toHaveProperty("chapters.0.egressUsage");
    expect(fixture.egressReads.mock.calls).toEqual([
      ["chapterRecordings", 2],
      ["chapterSegments", maxSegments + 1],
    ]);
  });

  it.each([
    [0, 40_000],
    [2_000, 38_000],
  ])(
    "returns participant history with first join at %i alongside other usage",
    async (joinedAt, observedParticipantMs) => {
      const fixture = await setup();
      seedChapter(fixture, { deliveryUsage });
      seedComposition(fixture);
      seedRecording(fixture);
      fixture.tables.chapterTurnJobs.push(settledJob());
      fixture.tables.chapterSegments.push(segment(0));
      fixture.tables.chapterSegmentEvents.push(egressEvent(0, "settled-track"));
      fixture.tables.chapterPresenceEvents.push(
        presenceEvent("child-first", "left", 24_000),
        presenceEvent("child-reconnect", "joined", 32_000),
        presenceEvent("child-reconnect", "left", 48_000),
        presenceEvent("remote", "joined", 0, {
          role: "remote",
          identity: roomBinding.remoteParticipantId,
        }),
        presenceEvent("child-first", "joined", joinedAt),
      );

      const result = await page._handler(fixture.caller, args);
      expect(result).toMatchObject({
        chapters: [
          {
            summary: { attempts: 2, estimatedUsd: null, reconciledUsd: null },
            deliveryUsage,
            compositionUsage: { observedCpuMicros: 42 },
            egressUsage: { observedRuntimeNs: "19" },
          },
        ],
        nextCursor: null,
      });
      expect(result).toHaveProperty("chapters.0.participantUsage", {
        measuredConnections: 2,
        unmeasuredConnections: 1,
        observedParticipantMs,
      });
      expect(fixture.presenceReads.mock.calls).toEqual([[maxEvents + 1]]);
      expect(fixture.queryReads).not.toHaveBeenCalledWith("chapterPresence");
    },
  );

  it("distinguishes absent participant history, an unknown connection, and a measured zero", async () => {
    const fixture = await setup();
    seedChapter(fixture);
    fixture.tables.chapterPresenceEvents.push(
      presenceEvent("foreign", "joined", 2_000, { chapterId: "foreign-chapter" }),
    );
    expect(await page._handler(fixture.caller, args)).not.toHaveProperty(
      "chapters.0.participantUsage",
    );
    fixture.tables.chapterPresenceEvents.push(presenceEvent("child", "joined", 2_000));
    expect(await page._handler(fixture.caller, args)).toHaveProperty(
      "chapters.0.participantUsage",
      {
        measuredConnections: 0,
        unmeasuredConnections: 1,
        observedParticipantMs: null,
      },
    );
    fixture.tables.chapterPresenceEvents.push(presenceEvent("child", "left", 2_000));
    expect(await page._handler(fixture.caller, args)).toHaveProperty(
      "chapters.0.participantUsage",
      {
        measuredConnections: 1,
        unmeasuredConnections: 0,
        observedParticipantMs: 0,
      },
    );
  });

  it.each(["mixed room", "truncated"] as const)(
    "omits %s participant history while preserving other usage",
    async (history) => {
      const fixture = await setup();
      seedChapter(fixture, { deliveryUsage });
      const joined = presenceEvent("child", "joined", 2_000);
      const left = presenceEvent("child", "left", 3_000);
      fixture.tables.chapterPresenceEvents =
        history === "mixed room"
          ? [joined, { ...left, roomSid: "RM_other" }]
          : [
              joined,
              left,
              ...Array.from({ length: maxEvents - 1 }, (_, i) =>
                presenceEvent(`additional-${i}`, "joined", 0),
              ),
            ];
      const result = await page._handler(fixture.caller, args);
      expect(result).toMatchObject({ chapters: [{ deliveryUsage }] });
      expect(result).not.toHaveProperty("chapters.0.participantUsage");
      expect(fixture.presenceReads.mock.calls).toEqual([[maxEvents + 1]]);
    },
  );

  it("denies unauthenticated, unrelated, guardian and cross-family reads before chapter lookup", async () => {
    const fixture = await setup();
    seedChapter(fixture, { deliveryUsage });
    seedComposition(fixture);
    const outsider = fixture.bind(OTHER_ID, "sess_Outsider");
    for (const ctx of [fixture.recipient, outsider]) {
      await register._handler(ctx, { environment: "test", platform: "web" });
    }
    const unauthenticated = { ...fixture.caller, auth: { getUserIdentity: async () => null } };
    for (const ctx of [unauthenticated, fixture.recipient, outsider]) {
      await expect(page._handler(ctx, args)).rejects.toMatchObject(denied);
    }
    await expect(
      page._handler(fixture.caller, { ...args, familyId: "other-family" }),
    ).rejects.toMatchObject(denied);
    expect(fixture.queryReads).not.toHaveBeenCalledWith("chapters");
    expect(fixture.queryReads).not.toHaveBeenCalledWith("chapterPresenceEvents");
    expect(fixture.compositionReads).not.toHaveBeenCalled();
    expect(fixture.egressReads).not.toHaveBeenCalled();
  });

  it.each(["member", "device", "child mode", "family", "account"])(
    "rechecks %s authority on a continuation",
    async (boundary) => {
      const fixture = await setup();
      for (let i = 0; i <= familyPageSize; i++) {
        seedChapter(fixture, { _id: `chapter-${i}`, createdAt: createdAt + i });
      }
      await expect(page._handler(fixture.caller, args)).resolves.toMatchObject({
        nextCursor: String(familyPageSize),
      });
      if (boundary === "member") await fixture.db.patch(OWNER_MEMBERSHIP_ID, { status: "revoked" });
      if (boundary === "device") await fixture.db.patch(fixture.deviceId, { status: "revoked" });
      if (boundary === "child mode") {
        fixture.tables.childModeLocks = [
          {
            _id: "child-lock",
            userId: OWNER_ID,
            sessionHash: fixture.tables.trustedDevices[0].sessionBindingHash,
          },
        ];
      }
      if (boundary === "family") await fixture.db.patch(FAMILY_ID, { status: "deleting" });
      if (boundary === "account") {
        fixture.tables.dataRemovalRequests.push({
          _id: "account-deletion",
          scope: "account",
          requestedByUserId: OWNER_ID,
        });
      }
      fixture.queryReads.mockClear();
      await expect(
        page._handler(fixture.caller, { ...args, cursor: String(familyPageSize) }),
      ).rejects.toMatchObject(denied);
      expect(fixture.queryReads).not.toHaveBeenCalledWith("chapters");
      expect(fixture.queryReads).not.toHaveBeenCalledWith("chapterPresenceEvents");
    },
  );

  it("refuses unsupported runtime environments and excludes chapters bound to another environment", async () => {
    const fixture = await setup();
    seedChapter(fixture, { deliveryUsage });
    fixture.tables.chapterTurnJobs.push(settledJob());
    await fixture.db.patch(callId, { environment: "development" });
    await expect(page._handler(fixture.caller, args)).resolves.toEqual({
      chapters: [],
      nextCursor: null,
    });
    expect(fixture.jobReads).not.toHaveBeenCalled();
    vi.stubEnv("APP_ENV", "production");
    await expect(page._handler(fixture.caller, args)).rejects.toMatchObject(denied);
  });

  it("walks descending bounded pages, including an empty page with a continuation", async () => {
    const fixture = await setup();
    await expect(page._handler(fixture.caller, args)).resolves.toEqual({
      chapters: [],
      nextCursor: null,
    });
    seedChapter(fixture);
    seedChapter(fixture, { _id: "older", createdAt: createdAt - 1 });
    seedChapter(fixture, { _id: "oldest", createdAt: createdAt - 2 });
    seedChapter(fixture, {
      _id: "foreign-chapter",
      familyId: "other-family",
      createdAt: ISSUED_AT,
    });
    for (let i = 1; i <= familyPageSize; i++) {
      seedChapter(fixture, { _id: `hidden-${i}`, createdAt: createdAt + i, status: "DRAFT" });
    }
    const first = await page._handler(fixture.caller, args);
    expect(first).toEqual({ chapters: [], nextCursor: String(familyPageSize) });
    await expect(
      page._handler(fixture.caller, { ...args, cursor: String(familyPageSize) }),
    ).resolves.toMatchObject({
      chapters: [
        { createdAt, summary: { attempts: 0, stages: [] } },
        { createdAt: createdAt - 1, summary: { attempts: 0, stages: [] } },
        { createdAt: createdAt - 2, summary: { attempts: 0, stages: [] } },
      ],
      nextCursor: null,
    });
    await expect(
      page._handler(fixture.caller, { ...args, cursor: "invalid" }),
    ).rejects.toMatchObject({
      data: { code: "usage_page_invalid" },
    });
  });

  it.each(["DELETING", "DELETED", "quarantine", "profile removal", "replay consent"])(
    "hides %s usage before touching settlement rows",
    async (boundary) => {
      const fixture = await setup();
      seedChapter(fixture, { deliveryUsage });
      seedComposition(fixture);
      fixture.tables.chapterTurnJobs.push(settledJob());
      if (boundary === "DELETING" || boundary === "DELETED") {
        await fixture.db.patch(chapterId, { status: boundary });
      }
      if (boundary === "quarantine") {
        fixture.tables.chapterDeletionRequests.push({
          _id: "deletion",
          chapterId,
          status: "quarantined",
        });
      }
      if (boundary === "profile removal") {
        fixture.tables.dataRemovalRequests.push({
          _id: "removal",
          profileId: PROFILE_ID,
          scope: "profile",
        });
      }
      if (boundary === "replay consent") fixture.tables.consentGrants[0].scopes = ["child_session"];
      await expect(page._handler(fixture.caller, args)).resolves.toEqual({
        chapters: [],
        nextCursor: null,
      });
      expect(fixture.jobReads).not.toHaveBeenCalled();
      expect(fixture.compositionReads).not.toHaveBeenCalled();
      expect(fixture.egressReads).not.toHaveBeenCalled();
      expect(fixture.queryReads).not.toHaveBeenCalledWith("chapterPresenceEvents");
    },
  );

  it("refuses an oversized chapter without returning a partial summary", async () => {
    const fixture = await setup();
    seedChapter(fixture);
    fixture.tables.chapterTurnJobs = Array.from({ length: maxJobs }, (_, i) =>
      settledJob({ _id: `job-${i}`, attempt: 1, settlements: undefined }),
    );
    await expect(page._handler(fixture.caller, args)).resolves.toMatchObject({
      chapters: [{ summary: { attempts: maxJobs, unmeasuredAttempts: maxJobs } }],
    });
    fixture.tables.chapterTurnJobs.push(settledJob());
    await expect(page._handler(fixture.caller, args)).rejects.toMatchObject({
      data: { code: "usage_limit_exceeded" },
    });
    expect(fixture.jobReads.mock.calls).toEqual([[maxJobs + 1], [maxJobs + 1]]);
  });

  it("reports malformed authorized settlements with a content-free error", async () => {
    const fixture = await setup();
    seedChapter(fixture);
    fixture.tables.chapterTurnJobs.push(settledJob({ attempt: -1 }));
    await expect(page._handler(fixture.caller, args)).rejects.toMatchObject({
      data: { code: "usage_unavailable" },
    });
  });
});
