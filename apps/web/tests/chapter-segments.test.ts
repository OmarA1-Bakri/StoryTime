import { createHash } from "node:crypto";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInvitationFixture, type Row } from "./fixtures/invitationDb";

const authority = vi.hoisted(() => ({
  checkRecordingAuthority: vi.fn(async () => true),
  refreshRecording: vi.fn(async () => undefined),
}));
vi.mock("../../../convex/lib/chapterRecording", () => authority);
vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
  };
});

const epoch = Date.UTC(2026, 0, 1);
const recordingId = "recording-1";
const remoteParticipantSid = "PA_remote";
const childParticipantSid = "PA_child";
const secret = "synthetic-segment-secret-for-unit-tests";
const chapter = {
  environment: "test",
  callId: "call-1",
  chapterId: "chapter-1",
  authorityRevision: 2,
  chapterRoomName: "st-chapter-test-" + "a".repeat(40),
  roomSid: "RM_chapter",
  remoteParticipantId: "chapter-remote-" + "b".repeat(40),
  childParticipantId: "chapter-child-" + "c".repeat(40),
  supervisorParticipantId: "nearby-supervisor",
};

type Role = "remote" | "child";
type Source = "camera" | "microphone";
type Phase = "requested" | "active" | "stopping" | "stopped" | "failed";
type Publication = {
  kind: "published" | "unpublished";
  eventId: string;
  occurredAt: number;
  roomName: string;
  roomSid: string;
  identity: string;
  participantSid: string;
  trackSid: string;
  source: Source;
};
type Egress = Pick<Publication, "eventId" | "occurredAt" | "roomName" | "roomSid" | "trackSid"> & {
  kind: "egress";
  egressId: string;
  phase: Phase;
  providerStartedAtNs?: string;
  providerEndedAtNs?: string;
};
type SegmentArgs = { segmentId: string };
type Lease = SegmentArgs & { attempt: number };
type Work = {
  operation: "start" | "reconcile" | "observe" | "stop";
  input: {
    chapter: typeof chapter;
    participantSid: string;
    trackSid: string;
    role: Role;
    source: Source;
    segmentIndex: number;
  };
  egressId?: string;
};
type Observation = {
  egressId: string;
  phase: Phase;
  objectKeyPrefix: string;
  outputPath: string;
  objectKey: string | null;
  file: { sizeBytes: number | null; durationMs: number | null } | null;
};
type Result = { kind: "present"; observation: Observation } | { kind: "absent" | "unavailable" };
type Summary = { activeStreams: number; allStopped: boolean };
type Handler<Args, Result, Ctx = TestContext> = {
  _handler: (ctx: Ctx, args: Args) => Promise<Result>;
};
type ActionCtx = {
  runMutation<A, R>(
    reference: FunctionReference<"mutation", "public", A & Record<string, unknown>, R>,
    args: A,
  ): Promise<R>;
};

const segments = await vi.importActual<{
  ingest: Handler<Publication | Egress, boolean>;
  claim: Handler<SegmentArgs, Lease | null>;
  heartbeat: Handler<Lease, Work | null>;
  settle: Handler<Lease & { result: Result }, null>;
  recoverDue: Handler<object, number>;
  process: Handler<SegmentArgs, null, ActionCtx>;
}>("../../../convex/chapterSegments");

const helpers = await vi.importActual<{
  segmentSummary(ctx: TestContext, id: string): Promise<Summary>;
  stopSegments(ctx: TestContext, id: string, now: number): Promise<void>;
  parseSegmentResponse(work: Work, body: unknown): Promise<Result>;
}>("../../../convex/lib/chapterSegments");

const indices: Record<string, string[]> = {
  by_room: ["binding.chapterRoomName", "binding.roomSid"],
  by_event: ["event.eventId"],
  by_track_kind: [
    "recordingId",
    "event.trackSid",
    "event.kind",
    "event.participantSid",
    "event.source",
    "event.occurredAt",
  ],
  by_stream: ["recordingId", "role", "source", "segmentIndex"],
  by_track: ["recordingId", "trackSid"],
  by_open: ["recordingId", "open", "role", "source", "segmentIndex"],
  by_due: ["dueAt"],
};
function field(row: Row, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (current, key) =>
        current && typeof current === "object"
          ? (current as Record<string, unknown>)[key]
          : undefined,
      row,
    );
}

function context() {
  const db = createInvitationFixture({
    chapterRecordings: [
      {
        _id: recordingId,
        binding: chapter,
        phase: "starting",
        activation: { status: "confirmed" },
        startedAt: epoch + 500,
        remoteParticipantSid,
        childParticipantSid,
      },
    ],
    chapterSegments: [],
    chapterSegmentEvents: [],
  });
  const scheduled: { delay: number; id: string }[] = [];
  const ctx = {
    db: {
      ...db.db,
      query(table: string) {
        const predicates: ((row: Row) => boolean)[] = [];
        let direction = 1;
        let fields: string[] = [];
        const read = () =>
          (db.tables[table] ?? [])
            .filter((row) => predicates.every((predicate) => predicate(row)))
            .sort((a, b) => {
              for (const key of fields) {
                const left = field(a, key);
                const right = field(b, key);
                if (typeof left === "number" && typeof right === "number" && left !== right) {
                  return (left - right) * direction;
                }
              }
              return 0;
            });
        const index = {
          eq(key: string, value: unknown) {
            predicates.push((row) => field(row, key) === value);
            return index;
          },
          lt(key: string, value: number) {
            predicates.push((row) => Number(field(row, key)) < value);
            return index;
          },
          lte(key: string, value: number) {
            predicates.push((row) => Number(field(row, key)) <= value);
            return index;
          },
          gt(key: string, value: undefined) {
            expect(value).toBeUndefined();
            predicates.push((row) => field(row, key) !== undefined);
            return index;
          },
        };
        const query = {
          withIndex(name: string, apply: (range: typeof index) => void) {
            fields = indices[name];
            expect(fields).toBeDefined();
            apply(index);
            return query;
          },
          order(order: "asc" | "desc") {
            direction = order === "desc" ? -1 : 1;
            return query;
          },
          first: async () => read()[0] ?? null,
          take: async (count: number) => read().slice(0, count),
          collect: async () => read(),
        };
        return query;
      },
    },
    scheduler: {
      runAfter: async (delay: number, ref: FunctionReference<"action">, args: SegmentArgs) => {
        expect(getFunctionName(ref)).toBe("chapterSegments:process");
        scheduled.push({ delay, id: args.segmentId });
      },
    },
  };
  return { db, ctx, scheduled };
}
type TestContext = ReturnType<typeof context>["ctx"];
let fixture: ReturnType<typeof context>;

function mutate<Args, Result>(handler: Handler<Args, Result>, args: Args) {
  return fixture.db.runMutation(() => handler._handler(fixture.ctx, args));
}
const summary = () => helpers.segmentSummary(fixture.ctx, recordingId);
const rows = () => fixture.db.tables.chapterSegments;
const ledger = () => fixture.db.tables.chapterSegmentEvents;
const stop = () =>
  fixture.db.runMutation(() => helpers.stopSegments(fixture.ctx, recordingId, Date.now()));
const segmentArgs = (index = 0) => ({ segmentId: rows()[index]._id });

function publication(
  role: Role = "remote",
  source: Source = "camera",
  suffix = "one",
): Publication {
  return {
    kind: "published",
    eventId: [role, source, suffix].join("-"),
    occurredAt: epoch + 1000,
    roomName: chapter.chapterRoomName,
    roomSid: chapter.roomSid,
    identity: role === "remote" ? chapter.remoteParticipantId : chapter.childParticipantId,
    participantSid: role === "remote" ? remoteParticipantSid : childParticipantSid,
    trackSid: ["TR", role, source, suffix].join("_"),
    source,
  };
}
function unpublish(event: Publication, occurredAt = event.occurredAt) {
  return mutate(segments.ingest, {
    ...event,
    eventId: event.eventId + "-unpublish",
    kind: "unpublished",
    occurredAt,
  });
}
function terminalEgress(event: Publication) {
  const occurredAt = Date.now();
  const occurredAtNs = BigInt(occurredAt) * 1_000_000n;
  return {
    kind: "egress",
    eventId: "egress-terminal",
    occurredAt,
    roomName: event.roomName,
    roomSid: event.roomSid,
    trackSid: event.trackSid,
    egressId: "EG_" + event.trackSid,
    phase: "stopped",
    providerStartedAtNs: (occurredAtNs - 500_000_007n).toString(),
    providerEndedAtNs: (occurredAtNs + 999_999_999n).toString(),
  } satisfies Egress;
}
async function claim(index = 0) {
  const lease = await mutate(segments.claim, segmentArgs(index));
  if (!lease) throw new Error("test expected a claim");
  return lease;
}
async function dispatch(index = 0) {
  const lease = await claim(index);
  const work = await mutate(segments.heartbeat, lease);
  if (!work) throw new Error("test expected provider work");
  return { lease, work };
}
function wireObservation(
  work: Work,
  phase: Phase,
  id = work.egressId ?? "EG_" + work.input.trackSid,
  file = false,
) {
  const input = work.input;
  const b = input.chapter;
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "storytime-chapter-track-egress-v1",
        b.environment,
        b.callId,
        b.chapterId,
        b.authorityRevision,
        b.chapterRoomName,
        b.roomSid,
        input.role,
        input.source,
        input.participantSid,
        input.trackSid,
        input.segmentIndex,
      ]),
    )
    .digest("hex");
  const objectKeyPrefix = [
    "chapter-egress/v1",
    b.environment,
    input.role + "-" + input.source,
    digest,
  ].join("/");
  return {
    chapterRoomName: b.chapterRoomName,
    roomSid: b.roomSid,
    role: input.role,
    source: input.source,
    trackSid: input.trackSid,
    participantSid: input.participantSid,
    segmentIndex: input.segmentIndex,
    egressId: id,
    phase,
    media: "unverified",
    objectKeyPrefix,
    outputPath: objectKeyPrefix + "-fake-{time}",
    objectKey: file ? objectKeyPrefix + "-fake-12.ogg" : null,
    file: file ? { sizeBytes: 100, durationMs: 25 } : null,
  };
}
async function provider(
  { lease, work }: Awaited<ReturnType<typeof dispatch>>,
  phase: Phase,
  file = false,
) {
  const observation = wireObservation(work, phase, undefined, file);
  const result = await helpers.parseSegmentResponse(work, {
    operation: work.operation,
    result: work.operation === "reconcile" ? { state: "present", observation } : observation,
  });
  expect(result.kind).toBe("present");
  await mutate(segments.settle, { ...lease, result });
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(epoch + 2000);
  vi.stubEnv("APP_ENV", "test");
  authority.checkRecordingAuthority.mockReset().mockResolvedValue(true);
  authority.refreshRecording.mockClear();
  fixture = context();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("private chapter segment lifecycle", () => {
  it("retains exact provider times for terminal events and keeps legacy events readable", async () => {
    const event = publication();
    const stopped = terminalEgress(event);
    const failed = {
      ...stopped,
      eventId: "egress-failed",
      phase: "failed" as const,
      providerStartedAtNs: (BigInt(stopped.providerStartedAtNs) + 1n).toString(),
    };
    const legacy: Egress = {
      kind: "egress",
      eventId: "egress-legacy",
      occurredAt: stopped.occurredAt,
      roomName: stopped.roomName,
      roomSid: stopped.roomSid,
      trackSid: stopped.trackSid,
      egressId: stopped.egressId,
      phase: "stopped",
    };
    expect(await mutate(segments.ingest, event)).toBe(true);
    expect(await mutate(segments.ingest, stopped)).toBe(false);
    expect(ledger().map((row) => row.event)).toEqual([event]);
    await provider(await dispatch(), "active");
    expect(await mutate(segments.ingest, { ...stopped, egressId: "EG_other" })).toBe(false);

    for (const accepted of [legacy, stopped, failed]) {
      expect(await mutate(segments.ingest, accepted)).toBe(true);
    }
    const scheduled = [...fixture.scheduled];
    expect(await mutate(segments.ingest, { ...stopped })).toBe(true);
    expect(
      await mutate(segments.ingest, {
        ...stopped,
        providerStartedAtNs: failed.providerStartedAtNs,
      }),
    ).toBe(false);
    expect(await mutate(segments.ingest, { ...legacy, eventId: stopped.eventId })).toBe(false);
    expect(await mutate(segments.ingest, { ...stopped, eventId: legacy.eventId })).toBe(false);
    expect(ledger().map((row) => row.event)).toEqual([event, legacy, stopped, failed]);
    expect(fixture.scheduled).toEqual(scheduled);
    expect(rows()[0].observation).toMatchObject({ phase: "active" });
  });

  it("rejects invalid provider times at mutation ingress without saving or scheduling", async () => {
    const event = publication();
    const stopped = terminalEgress(event);
    await mutate(segments.ingest, event);
    await provider(await dispatch(), "active");
    const scheduled = [...fixture.scheduled];
    const invalid: Partial<Egress>[] = [
      { providerStartedAtNs: undefined },
      { providerEndedAtNs: undefined },
      { providerStartedAtNs: "0" },
      { providerStartedAtNs: "-1" },
      { providerStartedAtNs: "01" },
      { providerStartedAtNs: "1\n" },
      { providerStartedAtNs: "1e3" },
      { providerStartedAtNs: "9".repeat(100) },
      { providerStartedAtNs: "9223372036854775808" },
      { providerEndedAtNs: "9223372036854775808" },
      { providerEndedAtNs: "1" },
      { providerEndedAtNs: ((BigInt(stopped.occurredAt) + 1000n) * 1_000_000n).toString() },
      { phase: "requested" },
      { phase: "active" },
      { phase: "stopping" },
    ];
    for (const override of invalid) {
      expect(await mutate(segments.ingest, { ...stopped, ...override })).toBe(false);
    }
    expect(ledger().map((row) => row.event)).toEqual([event]);
    expect(fixture.scheduled).toEqual(scheduled);
  });

  it("counts each of four current distinct streams only after provider activation", async () => {
    const events = [
      publication(),
      publication("remote", "microphone"),
      publication("child"),
      publication("child", "microphone"),
    ];
    for (const event of events) expect(await mutate(segments.ingest, event)).toBe(true);
    expect(rows()).toHaveLength(4);
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: false });
    for (let i = 0; i < events.length; i++) {
      const started = await dispatch(i);
      expect(started.work.operation).toBe("start");
      await provider(started, i === 3 ? "requested" : "active");
    }
    expect(await summary()).toEqual({ activeStreams: 3, allStopped: false });
    vi.mocked(Date.now).mockReturnValue(epoch + 3000);
    const poll = await dispatch(3);
    expect(poll.work.operation).toBe("observe");
    await provider(poll, "active");
    expect(await summary()).toEqual({ activeStreams: 4, allStopped: false });
  });

  it("denies wrong room, supervisor, stale time and SID, and stores immutable event identities", async () => {
    const event = publication();
    for (const invalid of [
      { ...event, roomSid: "RM_wrong" },
      { ...event, identity: chapter.supervisorParticipantId },
      { ...event, participantSid: "PA_other" },
      { ...event, occurredAt: epoch - 1 },
    ])
      expect(await mutate(segments.ingest, invalid)).toBe(false);
    expect(ledger()).toHaveLength(0);
    const deniedOutsideSandbox = "production";
    vi.stubEnv("APP_ENV", deniedOutsideSandbox);
    expect(await mutate(segments.ingest, event)).toBe(false);
    vi.stubEnv("APP_ENV", "test");
    expect(
      await Promise.all([mutate(segments.ingest, event), mutate(segments.ingest, event)]),
    ).toEqual([true, true]);
    expect(await mutate(segments.ingest, { ...event, trackSid: "TR_conflict" })).toBe(false);
    expect(ledger()).toHaveLength(1);
    expect(rows()).toHaveLength(1);
  });

  it("remembers an early unpublish and preserves a newer published segment", async () => {
    const removed = publication();
    expect(await unpublish(removed, epoch + 1200)).toBe(true);
    expect(await mutate(segments.ingest, removed)).toBe(true);
    expect(rows()).toHaveLength(0);
    const current = { ...publication("remote", "camera", "new"), occurredAt: epoch + 1300 };
    await mutate(segments.ingest, current);
    await mutate(segments.ingest, {
      ...publication("remote", "camera", "older"),
      occurredAt: epoch + 1250,
    });
    await unpublish(current, epoch + 1299);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].trackSid).toBe(current.trackSid);
    expect(rows()[0].stopRequested).toBe(false);
  });

  it("serializes replaced tracks after a current SID changes and ignores stale starts", async () => {
    const first = publication();
    await mutate(segments.ingest, first);
    await provider(await dispatch(), "active");
    await fixture.db.db.patch(recordingId, { remoteParticipantSid: "PA_reconnected" });
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: false });
    expect(
      await mutate(segments.ingest, { ...first, eventId: "old-connection", trackSid: "TR_stale" }),
    ).toBe(false);
    const next = { ...publication("remote", "camera", "new"), participantSid: "PA_reconnected" };
    await mutate(segments.ingest, next);
    expect(await mutate(segments.heartbeat, await claim(1))).toBeNull();
    const old = await dispatch();
    expect(old.work.operation).toBe("stop");
    expect(old.work.input.participantSid).toBe(remoteParticipantSid);
    await provider(old, "stopped", true);
    vi.mocked(Date.now).mockReturnValue(epoch + 12_000);
    const fresh = await dispatch(1);
    expect(fresh.work.operation).toBe("start");
    expect(fresh.work.input).toMatchObject({ participantSid: "PA_reconnected", segmentIndex: 1 });
    expect(rows()[0].observation).toMatchObject({
      phase: "stopped",
      file: { sizeBytes: 100, durationMs: 25 },
    });
  });

  it("leases work once and reconciles a start lost between dispatch and settlement", async () => {
    await mutate(segments.ingest, publication());
    const [first, duplicate] = await Promise.all([
      mutate(segments.claim, segmentArgs()),
      mutate(segments.claim, segmentArgs()),
    ]);
    expect(first).toBeTruthy();
    expect(duplicate).toBeNull();
    if (!first) throw new Error("expected first lease");
    expect((await mutate(segments.heartbeat, first))?.operation).toBe("start");
    expect(await mutate(segments.heartbeat, first)).toBeNull();
    vi.mocked(Date.now).mockReturnValue(epoch + 47_001);
    expect(await mutate(segments.recoverDue, {})).toBe(1);
    const recovered = await dispatch();
    expect(recovered.work.operation).toBe("reconcile");
    await mutate(segments.settle, { ...first, result: { kind: "absent" } });
    expect(rows()[0].attempt).toBe(recovered.lease.attempt);
    await provider(recovered, "active");
    expect(await summary()).toEqual({ activeStreams: 1, allStopped: false });
  });

  it("preserves uncertainty when reconciliation only proves absence and later accepts one cleanup wake", async () => {
    const event = publication();
    await mutate(segments.ingest, event);
    const started = await dispatch();
    await mutate(segments.settle, { ...started.lease, result: { kind: "unavailable" } });
    await stop();
    for (const wait of [0, 2000, 4000, 8000, 10_000, 10_000, 10_000]) {
      vi.mocked(Date.now).mockReturnValue(Date.now() + wait);
      const recovered = await dispatch();
      expect(recovered.work.operation).toBe("reconcile");
      await mutate(segments.settle, { ...recovered.lease, result: { kind: "absent" } });
    }
    expect(rows()[0].deadLetterAt).toBe(Date.now());
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: false });
    const webhook = {
      kind: "egress" as const,
      eventId: "egress-hint",
      occurredAt: Date.now(),
      roomName: event.roomName,
      roomSid: event.roomSid,
      trackSid: event.trackSid,
      egressId: "EG_claimed",
      phase: "stopped" as const,
    };
    expect(await mutate(segments.ingest, webhook)).toBe(true);
    expect(rows()[0]).toMatchObject({ lateRecoveryUsed: true });
    expect(rows()[0].observation).toBeUndefined();
    await provider(await dispatch(), "active");
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: false });
    const cleanup = await dispatch();
    expect(cleanup.work).toMatchObject({ operation: "stop", egressId: "EG_" + event.trackSid });
    await provider(cleanup, "stopped");
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: true });
  });

  it("withholds a start when permission is revoked before dispatch", async () => {
    await mutate(segments.ingest, publication("child"));
    authority.checkRecordingAuthority.mockResolvedValue(false);
    const lease = await claim();
    await fixture.db.db.patch(recordingId, { phase: "stopping" });
    expect(await mutate(segments.heartbeat, lease)).toBeNull();
    expect(rows()[0]).toMatchObject({ startDispatched: false, stopRequested: true, open: false });
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: true });
  });

  it("defers a reconnect publication until activation has committed", async () => {
    await fixture.db.db.patch(recordingId, {
      phase: "degraded",
      activation: { status: "running" },
      childParticipantSid: "PA_expected_reconnect",
    });
    const event = { ...publication("child"), participantSid: "PA_expected_reconnect" };
    await mutate(segments.ingest, event);
    authority.checkRecordingAuthority.mockResolvedValue(false);
    expect(await mutate(segments.heartbeat, await claim())).toBeNull();
    expect(rows()[0]).toMatchObject({ startDispatched: false, open: true });
    await fixture.db.db.patch(recordingId, { activation: { status: "confirmed" } });
    authority.checkRecordingAuthority.mockResolvedValue(true);
    vi.mocked(Date.now).mockReturnValue(epoch + 12_000);
    expect((await dispatch()).work.operation).toBe("start");
  });

  it("keeps terminal transport evidence while a later observation fills missing file metadata", async () => {
    const event = publication();
    await mutate(segments.ingest, event);
    await provider(await dispatch(), "active");
    await stop();
    await provider(await dispatch(), "stopped");
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: true });
    expect(rows()[0].observation).toMatchObject({ phase: "stopped", objectKey: null, file: null });
    const egress = {
      kind: "egress" as const,
      eventId: "late-file-hint",
      occurredAt: Date.now(),
      roomName: event.roomName,
      roomSid: event.roomSid,
      trackSid: event.trackSid,
      egressId: "EG_" + event.trackSid,
      phase: "active" as const,
    };
    expect(await mutate(segments.ingest, egress)).toBe(true);
    expect(rows()[0].observation).toMatchObject({ phase: "stopped", file: null });
    const observing = await dispatch();
    expect(observing.work.operation).toBe("observe");
    await provider(observing, "stopped", true);
    expect(rows()[0].observation).toMatchObject({ phase: "stopped", file: { sizeBytes: 100 } });
    expect(rows()[0].dueAt).toBeUndefined();
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: true });
  });

  it("stops a late provider effect after revocation while the transport is in flight", async () => {
    await mutate(segments.ingest, publication("child"));
    vi.stubEnv("STORYTIME_WEB_ORIGIN", "https://storytime.synthetic");
    vi.stubEnv("STORYTIME_CHAPTER_MEDIA_SECRET", secret);
    let release!: (value: Response) => void;
    const response = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let started!: (work: Work) => void;
    const called = new Promise<Work>((resolve) => {
      started = resolve;
    });
    const fetch = vi.fn(async (url: URL, options: RequestInit) => {
      expect(url.href).toBe("https://storytime.synthetic/api/internal/chapter-media");
      expect(options.headers).toMatchObject({ authorization: "Bearer " + secret });
      expect(options.redirect).toBe("error");
      started(JSON.parse(String(options.body)) as Work);
      return response;
    });
    vi.stubGlobal("fetch", fetch);
    const runMutation = (async (ref, args) => {
      switch (getFunctionName(ref)) {
        case "chapterSegments:claim":
          return mutate(segments.claim, args as SegmentArgs);
        case "chapterSegments:heartbeat":
          return mutate(segments.heartbeat, args as Lease);
        case "chapterSegments:settle":
          return mutate(segments.settle, args as Lease & { result: Result });
        default:
          throw new Error("unexpected action mutation");
      }
    }) as ActionCtx["runMutation"];
    const job = segments.process._handler({ runMutation }, segmentArgs());
    const work = await called;
    expect(work.operation).toBe("start");
    expect(rows()[0].startDispatched).toBe(true);
    authority.checkRecordingAuthority.mockResolvedValue(false);
    await stop();
    release(Response.json({ operation: "start", result: wireObservation(work, "active") }));
    await job;
    expect(fetch).toHaveBeenCalledOnce();
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: false });
    const cleanup = await dispatch();
    expect(cleanup.work.operation).toBe("stop");
    await provider(cleanup, "stopping");
    vi.mocked(Date.now).mockReturnValue(epoch + 3000);
    const confirming = await dispatch();
    expect(confirming.work.operation).toBe("observe");
    await provider(confirming, "stopped");
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: true });
  });

  it("rejects partial or foreign provider evidence and stores no claimed media", async () => {
    await mutate(segments.ingest, publication());
    const { work, lease } = await dispatch();
    const valid = wireObservation(work, "active");
    for (const result of [
      { ...valid, roomSid: "RM_other" },
      { ...valid, participantSid: "PA_other" },
      { ...valid, objectKeyPrefix: valid.objectKeyPrefix.replace(/[0-9a-f]{64}$/, "b".repeat(64)) },
      { ...valid, file: { sizeBytes: 100, durationMs: 25 } },
      { ...valid, objectKey: "https://private.synthetic/key?token=synthetic" },
      { ...valid, media: "verified" },
    ]) {
      const parsed = await helpers.parseSegmentResponse(work, { operation: "start", result });
      expect(parsed).toEqual({ kind: "unavailable" });
    }
    await mutate(segments.settle, { ...lease, result: { kind: "unavailable" } });
    expect(rows()[0].observation).toBeUndefined();
    expect(await summary()).toEqual({ activeStreams: 0, allStopped: false });
    expect(fixture.db.storedJson()).not.toContain("token=synthetic");
  });
});
