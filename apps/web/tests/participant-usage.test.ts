import { describe, expect, it, vi } from "vitest";
import { createInvitationFixture, FAMILY_ID, PROFILE_ID, type Row } from "./fixtures/invitationDb";

const chapter = { _id: "chapter-fixture", familyId: FAMILY_ID, profileId: PROFILE_ID };
const call = {
  _id: "call-fixture",
  chapterId: chapter._id,
  familyId: chapter.familyId,
  profileId: chapter.profileId,
  environment: "test",
  version: 12,
  authorityRevision: 6,
  adultLobby: {
    roomName: "st-lobby-test-fixture",
    roomSid: "RM_lobby",
    remote: { identity: "remote-adult-fixture" },
    nearby: { identity: "nearby-adult-fixture" },
  },
};

const { readParticipantUsage } = await vi.importActual<{
  readParticipantUsage(
    ctx: Pick<ReturnType<typeof createInvitationFixture>, "db">,
    chapterDoc: typeof chapter,
    callDoc: typeof call,
  ): Promise<unknown>;
}>("../../../convex/lib/participantUsage");

const childIdentity = `chapter-child-${"c".repeat(40)}`;
const remoteIdentity = `chapter-remote-${"d".repeat(40)}`;
const chapterRoom = `st-chapter-test-${"a".repeat(40)}`;

function event(
  connectionId: string,
  kind: "joined" | "left",
  occurredAt: number,
  overrides: Partial<Row> = {},
): Row {
  const eventId = `${connectionId}-${kind}`;
  return {
    _id: eventId,
    schemaVersion: 1,
    callId: call._id,
    chapterId: chapter._id,
    environment: call.environment,
    provisionIntentId: "provision-fixture",
    roomName: chapterRoom,
    roomSid: "RM_chapter",
    callVersion: kind === "joined" ? 7 : 10,
    authorityRevision: 5,
    role: "child",
    identity: childIdentity,
    connectionId,
    eventId,
    kind,
    occurredAt,
    createdAt: 70_000,
    ...overrides,
  };
}

function measure(events: Row[], options: { snapshots?: Row[]; callDoc?: typeof call } = {}) {
  const fixture = createInvitationFixture({
    chapterPresenceEvents: events,
    chapterPresence: options.snapshots ?? [],
  });
  return readParticipantUsage(fixture, chapter, options.callDoc ?? call);
}

describe("readParticipantUsage", () => {
  it("distinguishes 40-second and 38-second histories with the same latest presence", async () => {
    const firstLeave = event("child-first", "left", 24_000);
    const secondJoin = event("child-reconnect", "joined", 32_000);
    const secondLeave = event("child-reconnect", "left", 48_000);
    const remoteJoin = event("remote-first", "joined", 0, {
      role: "remote",
      identity: remoteIdentity,
    });
    const snapshots = [firstLeave, secondLeave, remoteJoin];
    const sharedHistory = [firstLeave, secondJoin, secondLeave, remoteJoin];

    for (const [firstJoinedAt, observedParticipantMs] of [
      [0, 40_000],
      [2_000, 38_000],
    ]) {
      const rows = [event("child-first", "joined", firstJoinedAt), ...sharedHistory];
      const expected = { measuredConnections: 2, unmeasuredConnections: 1, observedParticipantMs };
      await expect(measure(rows, { snapshots })).resolves.toEqual(expected);
      await expect(measure([...rows].reverse(), { snapshots })).resolves.toEqual(expected);
    }
  });

  it("adds overlapping connections independently and collapses repeated endpoints", async () => {
    const join = event("child-first", "joined", 1_000);
    const leave = event("child-first", "left", 6_000);
    const rows = [
      join,
      { ...join, _id: "identical-delivery", createdAt: 71_000 },
      event("child-first", "joined", 1_000, { eventId: "repeated-join" }),
      event("child-reconnect", "joined", 3_000),
      leave,
      event("child-first", "left", 6_000, { eventId: "repeated-leave" }),
      event("child-reconnect", "left", 8_000),
    ];
    await expect(measure(rows)).resolves.toEqual({
      measuredConnections: 2,
      unmeasuredConnections: 0,
      observedParticipantMs: 10_000,
    });
  });

  it("preserves zero for a join and leave observed at the same time", async () => {
    await expect(
      measure([event("child", "left", 2_000), event("child", "joined", 2_000)]),
    ).resolves.toEqual({
      measuredConnections: 1,
      unmeasuredConnections: 0,
      observedParticipantMs: 0,
    });
  });

  it.each([
    ["join only", [event("child", "joined", 1_000)]],
    ["leave only", [event("child", "left", 2_000)]],
    ["backwards time", [event("child", "joined", 3_000), event("child", "left", 2_000)]],
    [
      "backwards call version",
      [
        event("child", "joined", 1_000, { callVersion: 10 }),
        event("child", "left", 2_000, { callVersion: 9 }),
      ],
    ],
    [
      "different authority revisions",
      [event("child", "joined", 1_000), event("child", "left", 2_000, { authorityRevision: 6 })],
    ],
    [
      "different identities",
      [
        event("child", "joined", 1_000),
        event("child", "left", 2_000, { identity: `chapter-child-${"e".repeat(40)}` }),
      ],
    ],
    [
      "different roles",
      [
        event("child", "joined", 1_000),
        event("child", "left", 2_000, { role: "remote", identity: remoteIdentity }),
      ],
    ],
    [
      "different join times",
      [
        event("child", "joined", 1_000),
        event("child", "joined", 1_500, { eventId: "joined-again" }),
        event("child", "left", 2_000),
      ],
    ],
    [
      "different leave times",
      [
        event("child", "joined", 1_000),
        event("child", "left", 2_000),
        event("child", "left", 3_000, { eventId: "left-again" }),
      ],
    ],
    [
      "a supervisor identity",
      [
        event("child", "joined", 1_000, { identity: call.adultLobby.nearby.identity }),
        event("child", "left", 2_000, { identity: call.adultLobby.nearby.identity }),
      ],
    ],
  ] satisfies [string, Row[]][])(
    "keeps %s unmeasured in either row order",
    async (_label, rows) => {
      const expected = {
        measuredConnections: 0,
        unmeasuredConnections: 1,
        observedParticipantMs: null,
      };
      await expect(measure(rows)).resolves.toEqual(expected);
      await expect(measure([...rows].reverse())).resolves.toEqual(expected);
    },
  );

  it("fences a reused event ID across connections and retains independent evidence", async () => {
    const rows = [
      event("child-one", "joined", 1_000, { eventId: "shared-event" }),
      event("child-two", "joined", 2_000, { eventId: "shared-event" }),
      event("child-three", "joined", 3_000, { eventId: "shared-event" }),
      event("child-one", "left", 4_000),
      event("child-two", "left", 5_000),
      event("child-three", "left", 6_000),
      event("child-four", "joined", 7_000),
      event("child-four", "left", 8_000),
    ];
    const expected = {
      measuredConnections: 1,
      unmeasuredConnections: 3,
      observedParticipantMs: 1_000,
    };
    await expect(measure(rows)).resolves.toEqual(expected);
    await expect(measure([...rows].reverse())).resolves.toEqual(expected);
  });

  it("reads only the bounded chapter event index", async () => {
    const foreignRows = Array.from({ length: 513 }, (_, index) =>
      event(`foreign-${index}`, "joined", 0, { chapterId: "sibling-chapter" }),
    );
    const fixture = createInvitationFixture({
      chapterPresenceEvents: [
        ...foreignRows,
        event("child", "joined", 1_000),
        event("child", "left", 2_000),
      ],
    });
    const table = fixture.db.query("chapterPresenceEvents");
    const runIndex = table.withIndex;
    const limits: number[] = [];
    const withIndex = vi.spyOn(table, "withIndex").mockImplementation((index, build) => {
      const indexed = runIndex(index, build);
      return {
        ...indexed,
        take(limit) {
          limits.push(limit);
          return indexed.take(limit);
        },
      };
    });
    const query = vi.spyOn(fixture.db, "query").mockReturnValue(table);
    await expect(readParticipantUsage(fixture, chapter, call)).resolves.toEqual({
      measuredConnections: 1,
      unmeasuredConnections: 0,
      observedParticipantMs: 1_000,
    });
    expect(query.mock.calls).toEqual([["chapterPresenceEvents"]]);
    expect(withIndex.mock.calls).toEqual([["by_chapter", expect.any(Function)]]);
    expect(limits).toEqual([513]);
  });

  it("omits absent or truncated history, while retaining exactly 512 events", async () => {
    const rows = Array.from({ length: 512 }, (_, index) => event(`child-${index}`, "joined", 0));
    await expect(
      measure([], { snapshots: [event("child", "left", 2_000)] }),
    ).resolves.toBeUndefined();
    await expect(measure(rows)).resolves.toEqual({
      measuredConnections: 0,
      unmeasuredConnections: 512,
      observedParticipantMs: null,
    });
    await expect(measure([...rows, event("extra", "joined", 0)])).resolves.toBeUndefined();
  });

  it.each([
    { roomName: `st-chapter-test-${"f".repeat(40)}` },
    { roomSid: "RM_wrong" },
    { provisionIntentId: "wrong-provision" },
    { callId: "wrong-call" },
    { environment: "development" },
    { callVersion: call.version + 1 },
    { authorityRevision: call.authorityRevision + 1 },
    { occurredAt: Number.MAX_SAFE_INTEGER + 1 },
    { occurredAt: 1.5 },
    { occurredAt: -1 },
  ])("omits unsafe or cross-scope history %j", async (overrides) => {
    const rows = [event("child", "joined", 0), event("child", "left", 2_000, overrides)];
    await expect(measure(rows)).resolves.toBeUndefined();
    await expect(measure([...rows].reverse())).resolves.toBeUndefined();
  });

  it("omits a mismatched chapter/call scope and lobby room evidence", async () => {
    const rows = [event("child", "joined", 0), event("child", "left", 2_000)];
    await expect(
      measure(rows, { callDoc: { ...call, profileId: "wrong" } }),
    ).resolves.toBeUndefined();
    await expect(
      measure(rows.map((row) => ({ ...row, roomName: call.adultLobby.roomName }))),
    ).resolves.toBeUndefined();
    await expect(
      measure(rows.map((row) => ({ ...row, roomSid: call.adultLobby.roomSid }))),
    ).resolves.toBeUndefined();
  });

  it("retains a safe subtotal at the integer limit and omits overflow", async () => {
    const large = [
      event("child-one", "joined", 0),
      event("child-one", "left", Number.MAX_SAFE_INTEGER),
    ];
    await expect(measure(large)).resolves.toEqual({
      measuredConnections: 1,
      unmeasuredConnections: 0,
      observedParticipantMs: Number.MAX_SAFE_INTEGER,
    });
    await expect(
      measure([...large, event("child-two", "joined", 0), event("child-two", "left", 1)]),
    ).resolves.toBeUndefined();
  });
});
