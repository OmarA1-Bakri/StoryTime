import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type Source = { chapterId: string };
type Draft = { callId: string; chapterId: string; chapterNumber: number };

const continuation = await vi.importActual<{
  preview: Handler<Source>;
  start: Handler<Source & { requestId: string; expectedChapterNumber: number }, Draft>;
}>("../../../convex/chapterContinuation");
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" }, { deviceId: string }>;
}>("../../../convex/devices");
const calls = await vi.importActual<{
  create: Handler<
    { familyId: string; profileId: string; recipientAdultId: string; requestId: string },
    { callId: string; chapterId: string }
  >;
  cancel: Handler<{ callId: string; expectedVersion: number; requestId: string }>;
}>("../../../convex/calls");

const sourceId = "synthetic-saved-chapter";
const originalCallId = "synthetic-ended-call";
const REQUEST_A = "fd1abcab-5fd1-42ab-9000-01d9be000001";
const REQUEST_B = "fd1abcab-5fd1-42ab-9000-01d9be000002";
const REQUEST_C = "fd1abcab-5fd1-42ab-9000-01d9be000003";
const expectedCopy = {
  title: "Moon Cat at the Cloud Garden",
  summary:
    "The previous chapter followed Moon Cat at the Cloud Garden. The stars had gone missing.",
};
const mediaObject = {
  objectVersion: "synthetic-version",
  sizeBytes: 4096,
  sha256: "a".repeat(64),
};
const options = [
  ["character", "character-moon-cat", "Moon Cat"],
  ["setting", "setting-cloud-garden", "Cloud Garden"],
  ["problem", "problem-lost-stars", "The stars have gone missing"],
  ["tone", "tone-giggly", "Giggly and silly"],
  ["visualFormat", "visual-format-picture-book", "Picture book"],
];

let fixture: ReturnType<typeof createCallFixture>;
let callerDeviceId: string;
let recipientDeviceId: string;

function run<Args, Result>(handler: Handler<Args, Result>, ctx: TestContext, args: Args) {
  return fixture.runMutation(() => handler._handler(ctx, args));
}

function preview(chapterId = sourceId, ctx = fixture.caller) {
  return continuation.preview._handler(ctx, { chapterId });
}

function start({ chapterId = sourceId, requestId = REQUEST_A, expectedChapterNumber = 2 } = {}) {
  return run(continuation.start, fixture.caller, { chapterId, requestId, expectedChapterNumber });
}

function normalCall(requestId = REQUEST_A) {
  return run(calls.create, fixture.caller, {
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    recipientAdultId: GUARDIAN_ID,
    requestId,
  });
}

function seedReady(chapterId: string, callId: string) {
  const chapter = {
    _id: chapterId,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "READY",
    version: 8,
    createdAt: ISSUED_AT - 6_000,
    updatedAt: ISSUED_AT - 1_000,
  };
  const call = {
    _id: callId,
    schemaVersion: 1,
    environment: "test",
    chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    callerDeviceId,
    recipientDeviceId,
    status: "ENDED",
    open: false,
  };
  for (const [table, row] of [
    [fixture.tables.chapters, chapter],
    [fixture.tables.callSessions, call],
  ] as const) {
    const existing = table.find(({ _id }) => _id === row._id);
    if (existing) Object.assign(existing, row);
    else table.push(row);
  }
  fixture.tables.chapterReplayPublications.push({
    _id: `publication-${chapterId}`,
    schemaVersion: 1,
    chapterId,
    callId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    chapterVersion: chapter.version,
    environment: "test",
    video: { ...mediaObject, objectKey: `private/test/${chapterId}.mp4` },
    captions: { ...mediaObject, objectKey: `private/test/${chapterId}.vtt` },
    durationMs: 10_000,
    captionCueCount: 1,
  });
  fixture.tables.chapterSetupStates.push({
    _id: `setup-${chapterId}`,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    chapterId,
    callId,
    environment: "test",
    binding: { callId, chapterId, environment: "test" },
    phase: "locked",
    actor: "remote",
    batonVersion: 1,
    seed: Object.fromEntries(options.map(([category, , label]) => [category, label])),
    choices: options.map(([category, optionId, label], index) => ({
      category,
      optionId,
      label,
      role: index % 2 === 0 ? "child" : "remote",
      sequence: index + 1,
      decidedAt: ISSUED_AT - 5_000 + index,
    })),
    lockedByAdultId: call.callerAdultId,
    lockedByDeviceId: callerDeviceId,
    lockedFromVersion: 3,
    chapterVersion: 5,
    lockedAt: ISSUED_AT - 2_000,
    createdAt: chapter.createdAt,
    updatedAt: ISSUED_AT - 2_000,
  });
}

function mockAdventureIndex() {
  // The shared fixture implements top-level fields. Model this one nested compound index locally.
  const originalQuery = fixture.db.query;
  fixture.db.query = (table) => {
    const query = originalQuery(table);
    if (table !== "chapters") return query;
    return {
      ...query,
      withIndex(index, build) {
        if (index !== "by_adventure_chapter") return query.withIndex(index, build);
        const filters = new Map<string, unknown>();
        function unsupported(): never {
          throw new Error("Unexpected operation on the adventure chapter index");
        }
        const range = {
          eq(field: string, value: unknown) {
            filters.set(field, value);
            return range;
          },
          gte(field: string, value: number) {
            expect(field).toBe("continuation.chapterNumber");
            expect(value).toBe(2);
            return range;
          },
          lt: unsupported,
          lte: unsupported,
          gt: unsupported,
        };
        build(range);
        expect(Array.from(filters.keys())).toEqual([
          "familyId",
          "profileId",
          "continuation.lineageKey",
        ]);
        return {
          ...query,
          order(direction) {
            expect(direction).toBe("desc");
            return {
              ...query,
              first: async () => {
                let latest: Row | null = null;
                let highestNumber = 1;
                for (const row of fixture.tables.chapters) {
                  if (
                    row.familyId !== filters.get("familyId") ||
                    row.profileId !== filters.get("profileId")
                  )
                    continue;
                  const stored = row.continuation as
                    { lineageKey: string; chapterNumber: number } | undefined;
                  if (
                    stored &&
                    stored.lineageKey === filters.get("continuation.lineageKey") &&
                    stored.chapterNumber > highestNumber
                  ) {
                    highestNumber = stored.chapterNumber;
                    latest = row;
                  }
                }
                return latest;
              },
            };
          },
        };
      },
    };
  };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  fixture = createCallFixture();
  fixture.tables.chapterSetupStates = [];
  fixture.tables.chapterReplayPublications = [];
  fixture.tables.chapterDeletionRequests = [];
  fixture.tables.childModeLocks = [];
  for (const grant of fixture.tables.consentGrants)
    grant.scopes = ["child_session", "private_replay"];
  const register = (ctx: TestContext) =>
    run(devices.register, ctx, { environment: "test", platform: "web" });
  callerDeviceId = (await register(fixture.caller)).deviceId;
  recipientDeviceId = (await register(fixture.recipient)).deviceId;
  await register(fixture.bind(OTHER_ID, "sess_Unrelated"));
  seedReady(sourceId, originalCallId);
  mockAdventureIndex();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("saved adventure continuation", () => {
  it("previews a legacy root without writes and creates an ordinary fresh draft after confirmation", async () => {
    const before = fixture.snapshot();
    expect(await preview()).toEqual({ chapterNumber: 1, nextChapterNumber: 2, ...expectedCopy });
    expect(fixture.snapshot()).toEqual(before);

    const insertCount = fixture.db.calls.insert.length;
    const result = await start();
    expect(result).toEqual({
      callId: expect.any(String),
      chapterId: expect.any(String),
      chapterNumber: 2,
    });
    expect(fixture.tables.chapters[0]).toEqual(before.chapters[0]);
    expect(fixture.tables.chapterSetupStates).toEqual(before.chapterSetupStates);
    expect(fixture.tables.chapterReplayPublications).toEqual(before.chapterReplayPublications);
    expect(fixture.tables.callSessions[0]).toEqual(before.callSessions[0]);
    expect(fixture.tables.entitlements).toEqual(before.entitlements);
    expect(fixture.tables.chapters[1]).toMatchObject({
      _id: result.chapterId,
      status: "DRAFT",
      version: 1,
      continuation: { lineageKey: expect.stringMatching(/^[a-f0-9]{64}$/), chapterNumber: 2 },
    });
    expect(fixture.tables.callSessions[1]).toMatchObject({
      _id: result.callId,
      chapterId: result.chapterId,
      recipientAdultId: GUARDIAN_ID,
      status: "CREATED",
      version: 1,
      authorityRevision: 1,
      continuationSeedOptionIds: Object.fromEntries(
        options.map(([category, optionId]) => [category, optionId]),
      ),
    });
    expect(fixture.db.calls.insert.slice(insertCount).map(({ table }) => table)).toEqual([
      "chapters",
      "callSessions",
      "callNotificationIntents",
      "callCreateReceipts",
      "scheduledCallJobs",
      "auditLogs",
    ]);
    expect(JSON.stringify(fixture.db.calls.insert.slice(insertCount))).not.toContain(sourceId);
    expect(JSON.stringify(fixture.db.calls.insert.slice(insertCount))).not.toContain(
      expectedCopy.title,
    );
  });

  it("commits one draft for two confirmations and replays the winning receipt after refresh", async () => {
    const race = Promise.all([start(), start()]);
    const competing = start({ requestId: REQUEST_B });
    const [first, duplicate] = await race;
    expect(first.chapterNumber).toBe(2);
    expect(duplicate).toEqual(first);
    await expect(competing).rejects.toMatchObject({ data: { code: "call_version_conflict" } });
    expect(await preview()).toMatchObject({ chapterNumber: 1, nextChapterNumber: 3 });
    await expect(start()).resolves.toEqual(first);
    expect(fixture.tables.callCreateReceipts).toHaveLength(1);
    expect(fixture.tables.chapters).toHaveLength(2);
  });

  it("allocates from the same lineage when the numbered chapter becomes ready", async () => {
    const second = await start();
    seedReady(second.chapterId, second.callId);
    expect(await preview(second.chapterId)).toEqual({
      chapterNumber: 2,
      nextChapterNumber: 3,
      ...expectedCopy,
    });
    const continued = fixture.tables.chapters[1];
    fixture.tables.chapters.push({
      ...continued,
      _id: "other-profile",
      profileId: SECOND_PROFILE_ID,
      continuation: { ...(continued.continuation as object), chapterNumber: 100 },
    });
    const third = await start({
      chapterId: second.chapterId,
      requestId: REQUEST_B,
      expectedChapterNumber: 3,
    });
    expect(
      fixture.tables.chapters.find(({ _id }) => _id === third.chapterId)?.continuation,
    ).toEqual({
      ...(continued.continuation as object),
      chapterNumber: 3,
    });
    expect(await preview()).toMatchObject({ chapterNumber: 1, nextChapterNumber: 4 });
  });

  it("does not reuse cancelled or purged numbers, and refuses receipts for quarantined results", async () => {
    const second = await start();
    await run(calls.cancel, fixture.caller, {
      callId: second.callId,
      expectedVersion: 1,
      requestId: REQUEST_C,
    });
    expect(await preview()).toMatchObject({ nextChapterNumber: 3 });
    fixture.tables.chapterDeletionRequests.push({
      _id: "quarantine-result",
      chapterId: second.chapterId,
    });
    await expect(start()).rejects.toMatchObject({ data: { code: "call_chapter_unavailable" } });

    await fixture.db.patch(second.chapterId, { status: "DELETED" });
    await fixture.db.delete(second.callId);
    await fixture.db.delete(fixture.tables.callCreateReceipts[0]._id);
    expect(await preview()).toMatchObject({ nextChapterNumber: 3 });
    await expect(start({ requestId: REQUEST_B, expectedChapterNumber: 3 })).resolves.toMatchObject({
      chapterNumber: 3,
    });
  });

  it("binds a receipt to its command, source, device and expected number", async () => {
    seedReady("another-saved-root", "another-ended-call");
    await start();
    const conflict = { data: { code: "call_request_conflict" } };
    await expect(start({ chapterId: "another-saved-root" })).rejects.toMatchObject(conflict);
    await expect(start({ expectedChapterNumber: 3 })).rejects.toMatchObject(conflict);
    await expect(normalCall()).rejects.toMatchObject(conflict);
    const alternate = fixture.bind(OWNER_ID, "sess_OtherCallerDevice");
    await run(devices.register, alternate, { environment: "test", platform: "web" });
    await expect(
      run(continuation.start, alternate, {
        chapterId: sourceId,
        requestId: REQUEST_A,
        expectedChapterNumber: 2,
      }),
    ).rejects.toMatchObject(conflict);
  });

  it("does not use a normal call receipt to satisfy a continuation request", async () => {
    const ordinary = await normalCall();
    expect(
      fixture.tables.chapters.find(({ _id }) => _id === ordinary.chapterId),
    ).not.toHaveProperty("continuation");
    await expect(start()).rejects.toMatchObject({ data: { code: "call_request_conflict" } });
    expect(await normalCall()).toEqual(ordinary);
    await expect(start({ requestId: REQUEST_B })).rejects.toMatchObject({
      data: { code: "call_conflict" },
    });
  });

  it("restricts continuation to the original caller even for an authorized recipient", async () => {
    await fixture.db.patch(GUARDIAN_ASSIGNMENT_ID, { replayPermitted: true });
    const denied = [
      [fixture.recipient, "call_access_denied"],
      [fixture.bind(OTHER_ID, "sess_Unrelated"), "call_chapter_unavailable"],
      [fixture.asAdult(null), "authentication_required"],
    ] as const;
    for (const [ctx, code] of denied) {
      expect(await continuation.preview._handler(ctx, { chapterId: sourceId })).toBeNull();
      await expect(
        run(continuation.start, ctx, {
          chapterId: sourceId,
          requestId: REQUEST_A,
          expectedChapterNumber: 2,
        }),
      ).rejects.toMatchObject({ data: { code } });
    }
    expect(fixture.tables.callCreateReceipts).toHaveLength(0);
  });

  it("denies the original caller when they can call the family but lack replay permission", async () => {
    await fixture.db.patch(originalCallId, {
      callerAdultId: GUARDIAN_ID,
      callerDeviceId: recipientDeviceId,
      recipientAdultId: OWNER_ID,
      recipientDeviceId: callerDeviceId,
    });
    await fixture.db.patch(`setup-${sourceId}`, {
      lockedByAdultId: GUARDIAN_ID,
      lockedByDeviceId: recipientDeviceId,
    });
    await fixture.db.patch(GUARDIAN_MEMBERSHIP_ID, {
      role: "approved_adult",
      canInviteApprovedAdults: false,
    });
    await fixture.db.patch(GUARDIAN_ASSIGNMENT_ID, { replayPermitted: false });
    expect(await preview(sourceId, fixture.recipient)).toBeNull();
    await expect(
      run(continuation.start, fixture.recipient, {
        chapterId: sourceId,
        requestId: REQUEST_A,
        expectedChapterNumber: 2,
      }),
    ).rejects.toMatchObject({ data: { code: "call_chapter_unavailable" } });
    expect(fixture.tables.callCreateReceipts).toHaveLength(0);
    await expect(
      run(calls.create, fixture.recipient, {
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        recipientAdultId: OWNER_ID,
        requestId: REQUEST_A,
      }),
    ).resolves.toMatchObject({ status: "CREATED" });
  });

  it("blocks an active child session and permits the same device after verified release evidence", async () => {
    const caller = fixture.tables.trustedDevices.find(({ _id }) => _id === callerDeviceId);
    const lockId = await fixture.db.insert("childModeLocks", {
      sessionHash: caller?.sessionBindingHash,
    });
    expect(await preview()).toBeNull();
    await expect(start()).rejects.toMatchObject({ data: { code: "child_mode_locked" } });
    await fixture.db.patch(lockId, { releasedAt: ISSUED_AT });
    expect(await preview()).toMatchObject({ nextChapterNumber: 2 });
  });

  it.each([
    [
      "non-READY chapter",
      (tables: typeof fixture.tables) => {
        tables.chapters[0].status = "COMPOSING";
      },
    ],
    [
      "unverified publication",
      (tables: typeof fixture.tables) => {
        tables.chapterReplayPublications.length = 0;
      },
    ],
    [
      "unlocked seed",
      (tables: typeof fixture.tables) => {
        tables.chapterSetupStates[0].phase = "confirming";
      },
    ],
    [
      "foreign locked seed",
      (tables: typeof fixture.tables) => {
        tables.chapterSetupStates[0].callId = "another-call";
      },
    ],
    [
      "seed differs from selected catalogue labels",
      (tables: typeof fixture.tables) => {
        tables.chapterSetupStates[0].seed = { character: "unapproved" };
      },
    ],
    [
      "revoked replay consent",
      (tables: typeof fixture.tables) => {
        tables.consentGrants[0].scopes = ["child_session"];
      },
    ],
    [
      "quarantined source",
      (tables: typeof fixture.tables) => {
        tables.chapterDeletionRequests.push({ _id: "deletion-request", chapterId: sourceId });
      },
    ],
    [
      "deleted source",
      (tables: typeof fixture.tables) => {
        tables.chapters[0].status = "DELETED";
      },
    ],
  ])("fails closed when a previous preview is followed by %s", async (_label, invalidate) => {
    expect(await preview()).toMatchObject({ nextChapterNumber: 2 });
    invalidate(fixture.tables);
    const before = fixture.snapshot();
    expect(await preview()).toBeNull();
    await expect(start()).rejects.toMatchObject({ data: { code: "call_chapter_unavailable" } });
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([
    [
      "call consent",
      "call_consent_unavailable",
      (tables: typeof fixture.tables) => {
        tables.consentGrants[0].scopes = ["private_replay"];
      },
    ],
    [
      "trusted recipient access",
      "call_access_denied",
      (tables: typeof fixture.tables) => {
        const assignment = tables.familyProfileAssignments.find(
          ({ _id }) => _id === GUARDIAN_ASSIGNMENT_ID,
        );
        if (assignment) assignment.status = "revoked";
      },
    ],
    [
      "recipient device",
      "call_recipient_device_unavailable",
      (tables: typeof fixture.tables) => {
        const device = tables.trustedDevices.find(({ _id }) => _id === recipientDeviceId);
        if (device) device.status = "revoked";
      },
    ],
    [
      "chapter credit",
      "call_entitlement_unavailable",
      (tables: typeof fixture.tables) => {
        tables.entitlements[0].remainingAdventureCredits = 0;
      },
    ],
  ])("rechecks fresh call eligibility when %s is lost", async (_label, code, revoke) => {
    expect(await preview()).toMatchObject({ nextChapterNumber: 2 });
    revoke(fixture.tables);
    expect(await preview()).toBeNull();
    await expect(start()).rejects.toMatchObject({ data: { code } });
    expect(fixture.tables.callCreateReceipts).toHaveLength(0);
  });

  it("rejects retry after source quarantine and validates the confirmation inputs", async () => {
    await expect(start({ requestId: "malformed" })).rejects.toMatchObject({
      data: { code: "call_request_invalid" },
    });
    await expect(start({ expectedChapterNumber: 2.5 })).rejects.toMatchObject({
      data: { code: "call_version_invalid" },
    });
    await expect(start({ expectedChapterNumber: 3 })).rejects.toMatchObject({
      data: { code: "call_version_conflict" },
    });
    await start();
    await fixture.db.insert("chapterDeletionRequests", { chapterId: sourceId });
    await expect(start()).rejects.toMatchObject({ data: { code: "call_chapter_unavailable" } });
    expect(fixture.tables.callCreateReceipts).toHaveLength(1);
  });

  it("keeps the synthetic call gate closed in production", async () => {
    vi.stubEnv("APP_ENV", "production");
    expect(await preview()).toBeNull();
    await expect(start()).rejects.toMatchObject({ data: { code: "calls_unavailable" } });
    expect(fixture.tables.callCreateReceipts).toHaveLength(0);
  });
});
