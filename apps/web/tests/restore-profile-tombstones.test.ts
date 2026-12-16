import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";

const gate = {
  environment: "test" as const,
  originDeployment: "synthetic-origin",
  isolatedDeployment: "synthetic-candidate",
  snapshotId: "pre-removal",
  snapshotWatermark: 0,
  requiredWatermark: 1,
};
const decision = {
  scope: "profile",
  sequence: 1,
  requestId: "b8b1f16b-54ec-49d2-916b-ad159ec053e1",
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  ownerUserId: OWNER_ID,
  requestedByUserId: GUARDIAN_ID,
  deviceId: "synthetic-device",
  profileCreatedAt: ISSUED_AT - 10_000,
  decidedAt: ISSUED_AT,
  minimizedAt: ISSUED_AT + 1_000,
};

const { reapplyRestoreTombstones } = await vi.importActual<{
  reapplyRestoreTombstones: (
    ctx: TestContext,
    expected: typeof gate,
    source: unknown,
  ) => Promise<unknown>;
}>("../../../convex/lib/restoreTombstones");

type Claim = { jobId: string; version: number };
type CleanupContext = TestContext & {
  scheduler: {
    runAfter: (
      delay: number,
      ref: Parameters<typeof getFunctionName>[0],
      claim: Claim,
    ) => Promise<void>;
  };
};
const cleanup = await vi.importActual<{
  recoverDueProfileDeletionJobs: (ctx: CleanupContext, now: number) => Promise<void>;
  reconcileProfileChapters: (ctx: CleanupContext, claim: Claim, now: number) => Promise<void>;
  reconcileProfileInvitations: (ctx: CleanupContext, claim: Claim, now: number) => Promise<void>;
  minimizeArchivedProfile: (ctx: CleanupContext, claim: Claim, now: number) => Promise<void>;
}>("../../../convex/lib/profileDeletionJobs");

function candidate() {
  const fixture = createInvitationFixture({
    trustedDevices: [
      {
        _id: decision.deviceId,
        schemaVersion: 1,
        environment: "test",
        adultUserId: GUARDIAN_ID,
        createdAt: decision.profileCreatedAt,
      },
    ],
    callSessions: [],
    chapterCreditLedger: [{ _id: "synthetic-credit", profileId: PROFILE_ID }],
    childModeLocks: [{ _id: "synthetic-lock", profileId: PROFILE_ID }],
    recentAuthReceipts: [{ _id: "synthetic-receipt" }],
    consentGrants: [{ _id: "synthetic-consent", profileId: PROFILE_ID }],
  });
  const [profile] = fixture.tables.profiles;
  profile.avatarKey = "synthetic-avatar";
  Object.assign(fixture.db, {
    normalizeId: (table: string, id: string) =>
      fixture.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  return fixture;
}

type Fixture = ReturnType<typeof candidate>;

function recoveryAudit(targetId: string) {
  return {
    _id: `recovery-${targetId}`,
    action: "profile.deletion.requeued",
    targetType: "profile_deletion_recovery",
    targetId,
    createdAt: decision.minimizedAt + 1,
  };
}

function restore(fixture: Fixture, decisions: unknown[] = [decision]) {
  const { environment, originDeployment, snapshotId } = gate;
  return fixture.runMutation(() =>
    reapplyRestoreTombstones(
      fixture.asAdult(null),
      { ...gate, requiredWatermark: decisions.length },
      {
        environment,
        originDeployment,
        snapshotId,
        schemaVersion: 1,
        through: decisions.length,
        decisions,
      },
    ),
  );
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Network blocked in restore rehearsal");
    }),
  );
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([null, decision.minimizedAt])(
  "replays profile deletion with minimizedAt=%s and retries without writes",
  async (minimizedAt) => {
    const fixture = candidate();
    const before = fixture.snapshot();
    const capsule = [{ ...decision, minimizedAt }];
    await expect(restore(fixture, capsule)).resolves.toStrictEqual({
      through: 1,
      applied: 1,
      activation: "blocked",
      reconciliation: "required",
    });
    const [profile] = fixture.tables.profiles;
    const { avatarKey: _avatar, ...original } = before.profiles[0];
    expect(profile).toStrictEqual({
      ...(minimizedAt === null
        ? before.profiles[0]
        : { ...original, displayName: "", ageBand: null, replayAllowedForProfile: false }),
      status: "archived",
      updatedAt: decision.decidedAt,
    });
    const [removal] = fixture.tables.dataRemovalRequests;
    const [job] = fixture.tables.profileDeletionJobs;
    expect(removal).toStrictEqual({
      _id: removal._id,
      _creationTime: expect.any(Number),
      scope: "profile",
      profileId: PROFILE_ID,
      requestedByUserId: GUARDIAN_ID,
      status: "requested",
      requestedAt: decision.decidedAt,
    });
    expect(job).toStrictEqual({
      _id: job._id,
      _creationTime: expect.any(Number),
      schemaVersion: 1,
      version: 1,
      environment: "test",
      profileId: PROFILE_ID,
      familyId: FAMILY_ID,
      requestedByUserId: GUARDIAN_ID,
      deviceId: decision.deviceId,
      requestId: decision.requestId,
      removalRequestId: removal._id,
      createdAt: decision.decidedAt,
      updatedAt: decision.decidedAt,
      notBefore: decision.decidedAt,
      status: "queued",
      attempt: 0,
    });
    expect(
      fixture.tables.auditLogs
        .slice(before.auditLogs.length)
        .map(({ action, actorUserId, targetId, createdAt }) => ({
          action,
          actorUserId,
          targetId,
          createdAt,
        })),
    ).toStrictEqual([
      {
        action: "profile.deletion.quarantined",
        actorUserId: GUARDIAN_ID,
        targetId: PROFILE_ID,
        createdAt: decision.decidedAt,
      },
      ...(minimizedAt === null
        ? []
        : [
            {
              action: "profile.deletion.restore_minimized",
              actorUserId: GUARDIAN_ID,
              targetId: PROFILE_ID,
              createdAt: minimizedAt,
            },
          ]),
    ]);
    expect(fixture.tables.profiles[1]).toEqual(before.profiles[1]);
    for (const [table, rows] of Object.entries(before)) {
      if (
        !["profiles", "profileDeletionJobs", "dataRemovalRequests", "auditLogs"].includes(table)
      ) {
        expect(fixture.tables[table], table).toEqual(rows);
      }
    }

    const committed = fixture.snapshot();
    const calls = fixture.db.calls;
    const writes = () => [
      calls.patch.length,
      calls.replace.length,
      calls.insert.length,
      calls.delete.length,
    ];
    const committedWrites = writes();
    await expect(restore(fixture, capsule)).resolves.toMatchObject({
      applied: 0,
      activation: "blocked",
    });
    expect(fixture.snapshot()).toEqual(committed);
    expect(writes()).toEqual(committedWrites);
  },
);

it.each([
  { requestId: "opaque-id" },
  { profileCreatedAt: 0 },
  { profileCreatedAt: ISSUED_AT + 1 },
  { minimizedAt: ISSUED_AT - 1 },
  { minimizedAt: Number.MAX_SAFE_INTEGER + 1 },
  { displayName: "synthetic-name" },
  { chaptersVerifiedAt: ISSUED_AT },
])("rejects malformed decision %o", async (override) => {
  const fixture = candidate();
  const before = fixture.snapshot();
  await expect(restore(fixture, [{ ...decision, ...override }])).rejects.toThrow(
    "restore_tombstones_manifest",
  );
  expect(fixture.snapshot()).toEqual(before);
});

it.each([
  { familyId: "other-family" },
  { ownerUserId: GUARDIAN_ID },
  { requestedByUserId: OWNER_ID },
  { deviceId: "unbound-device" },
  { profileCreatedAt: ISSUED_AT - 11_000 },
])("rejects mismatched profile binding %o", async (override) => {
  const fixture = candidate();
  const before = fixture.snapshot();
  await expect(restore(fixture, [{ ...decision, ...override }])).rejects.toThrow(
    "restore_tombstones_scope",
  );
  expect(fixture.snapshot()).toEqual(before);
});

it("rolls back an earlier profile if a later profile still has an open call", async () => {
  const fixture = candidate();
  fixture.tables.callSessions.push({
    _id: "open-call",
    familyId: FAMILY_ID,
    profileId: SECOND_PROFILE_ID,
    open: true,
  });
  const before = fixture.snapshot();
  await expect(
    restore(fixture, [
      decision,
      {
        ...decision,
        sequence: 2,
        profileId: SECOND_PROFILE_ID,
        requestId: "b8b1f16b-54ec-49d2-916b-ad159ec053e2",
      },
    ]),
  ).rejects.toThrow("restore_tombstones_baseline");
  expect(fixture.snapshot()).toEqual(before);
});

it("rejects duplicate targets before writing", async () => {
  const fixture = candidate();
  await expect(restore(fixture, [decision, { ...decision, sequence: 2 }])).rejects.toThrow(
    "restore_tombstones_ambiguous",
  );
  expect(fixture.db.calls.insert).toHaveLength(0);
});

it("rejects an advanced local job and an inconsistent saved minimization", async () => {
  const fixture = candidate();
  await restore(fixture);
  const [job] = fixture.tables.profileDeletionJobs;
  job.chaptersVerifiedAt = decision.minimizedAt;
  await expect(restore(fixture)).rejects.toThrow("restore_tombstones_baseline");
  delete job.chaptersVerifiedAt;
  fixture.tables.profiles[0].avatarKey = "restored-avatar";
  await expect(restore(fixture)).rejects.toThrow("restore_tombstones_baseline");
});

it.each([null, decision.minimizedAt])(
  "rejects recovery evidence on an otherwise pristine local job with minimizedAt=%s",
  async (minimizedAt) => {
    const fixture = candidate();
    const capsule = [{ ...decision, minimizedAt }];
    await restore(fixture, capsule);
    const [job] = fixture.tables.profileDeletionJobs;
    fixture.tables.auditLogs.push(recoveryAudit(job._id));
    const before = fixture.snapshot();
    await expect(restore(fixture, capsule)).rejects.toThrow("restore_tombstones_baseline");
    await expect(restore(fixture)).rejects.toThrow("restore_tombstones_baseline");
    expect(fixture.snapshot()).toStrictEqual(before);
  },
);

it("preserves unrelated audit evidence without copying it into a restored job", async () => {
  const fixture = candidate();
  const unrelated = recoveryAudit("unrelated-job");
  fixture.tables.auditLogs.push(unrelated);
  await expect(restore(fixture)).resolves.toMatchObject({ applied: 1 });
  expect(fixture.tables.auditLogs.map(({ action }) => action)).toStrictEqual([
    unrelated.action,
    "profile.deletion.quarantined",
    "profile.deletion.restore_minimized",
  ]);
  const [job] = fixture.tables.profileDeletionJobs;
  fixture.tables.auditLogs.push({ ...recoveryAudit(job._id), action: "unrelated-action" });
  const before = fixture.snapshot();
  await expect(restore(fixture)).resolves.toMatchObject({ applied: 0 });
  expect(fixture.snapshot()).toStrictEqual(before);
});

it("rolls back a new quarantine if a later decision encounters local recovery evidence", async () => {
  const fixture = candidate();
  const second = {
    ...decision,
    profileId: SECOND_PROFILE_ID,
    requestId: "b8b1f16b-54ec-49d2-916b-ad159ec053e2",
  };
  await restore(fixture, [second]);
  fixture.tables.auditLogs.push(recoveryAudit(fixture.tables.profileDeletionJobs[0]._id));
  const before = fixture.snapshot();
  const attemptedInserts = fixture.db.calls.insert.length;
  await expect(restore(fixture, [decision, { ...second, sequence: 2 }])).rejects.toThrow(
    "restore_tombstones_baseline",
  );
  expect(fixture.db.calls.insert.slice(attemptedInserts).map(({ table }) => table)).toEqual([
    "dataRemovalRequests",
    "profileDeletionJobs",
    "auditLogs",
    "auditLogs",
  ]);
  expect(fixture.snapshot()).toStrictEqual(before);
});

it("can reapply later authenticated minimization to an untouched initial quarantine", async () => {
  const fixture = candidate();
  await restore(fixture, [{ ...decision, minimizedAt: null }]);
  const before = fixture.snapshot();
  await expect(restore(fixture)).resolves.toMatchObject({ applied: 1, activation: "blocked" });
  expect(fixture.tables.profileDeletionJobs).toStrictEqual(before.profileDeletionJobs);
  expect(fixture.tables.dataRemovalRequests).toStrictEqual(before.dataRemovalRequests);
  expect(fixture.tables.profiles[0]).not.toHaveProperty("avatarKey");
  await expect(restore(fixture)).resolves.toMatchObject({ applied: 0 });
  await expect(restore(fixture, [{ ...decision, minimizedAt: null }])).rejects.toThrow(
    "restore_tombstones_baseline",
  );
});

it.each(["chapter", "profile"])("reapplies a mixed ledger with %s first", async (first) => {
  const fixture = candidate();
  fixture.tables.chapters = [
    {
      _id: "target-chapter",
      schemaVersion: 1,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      status: "READY",
      version: 3,
      updatedAt: ISSUED_AT - 1,
    },
  ];
  fixture.tables.callSessions.push({
    _id: "closed-call",
    schemaVersion: 1,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    chapterId: "target-chapter",
    open: false,
    status: "ENDED",
  });
  const chapter = {
    scope: "chapter",
    chapterId: "target-chapter",
    callId: "closed-call",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    requestedByUserId: GUARDIAN_ID,
    decidedAt: decision.decidedAt,
    requestId: "chapter-removal",
  };
  const decisions = (first === "chapter" ? [chapter, decision] : [decision, chapter]).map(
    (entry, index) => ({ ...entry, sequence: index + 1 }),
  );
  await expect(restore(fixture, decisions)).resolves.toMatchObject({
    through: 2,
    applied: 2,
    activation: "blocked",
  });
  expect(fixture.tables.chapters[0]).toMatchObject({ status: "DELETING", version: 4 });
  expect(fixture.tables.profiles[0]).toMatchObject({ status: "archived", ageBand: null });
  expect(fixture.tables.auditLogs.map(({ targetType }) => targetType)).toEqual(
    first === "chapter" ? ["chapter", "profile", "profile"] : ["profile", "profile", "chapter"],
  );
  await expect(restore(fixture, decisions)).resolves.toMatchObject({ applied: 0 });
});

it("allows ordinary cleanup to establish fresh local stage evidence for an already minimized profile", async () => {
  const fixture = candidate();
  await restore(fixture);
  const scheduled: Array<{ functionName: string; claim: Claim }> = [];
  const context: CleanupContext = {
    ...fixture.asAdult(null),
    scheduler: {
      async runAfter(_delay, ref, claim) {
        scheduled.push({ functionName: getFunctionName(ref), claim });
      },
    },
  };
  const now = decision.minimizedAt + 1_000;
  const stages = [
    ["reconcileChapters", cleanup.reconcileProfileChapters],
    ["reconcileInvitations", cleanup.reconcileProfileInvitations],
    ["minimizeProfile", cleanup.minimizeArchivedProfile],
  ] as const;
  for (const [name, run] of stages) {
    await fixture.runMutation(() => cleanup.recoverDueProfileDeletionJobs(context, now));
    expect(scheduled).toHaveLength(1);
    const [{ functionName, claim }] = scheduled.splice(0);
    expect(functionName).toBe(`profileDeletionJobs:${name}`);
    await fixture.runMutation(() => run(context, claim, now));
  }
  expect(fixture.tables.profileDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    chaptersVerifiedAt: now,
    invitationsVerifiedAt: now,
    profileMinimizedAt: now,
  });
  expect(fixture.tables.dataRemovalRequests[0]).toMatchObject({ status: "requested" });
  expect(fixture.tables.auditLogs.map(({ action, createdAt }) => [action, createdAt])).toEqual([
    ["profile.deletion.quarantined", decision.decidedAt],
    ["profile.deletion.restore_minimized", decision.minimizedAt],
    ["profile.deletion.minimized", now],
  ]);
  await expect(restore(fixture)).rejects.toThrow("restore_tombstones_baseline");
});
