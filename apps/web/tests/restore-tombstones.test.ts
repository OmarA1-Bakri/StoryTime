import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ChapterPlaybackGrant,
  ChapterPlaybackObject,
  ChapterPlaybackRequest,
  ChapterVaultEntry,
} from "../../../packages/validators/src/chapterVault";
import { CALLER_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  INVITED_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  identityFor,
  type Row,
  type Tables,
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
type NoArgs = Record<string, never>;
type Chapter = { chapterId: string };
type Command = { requestId: string; recentAuthProof: string };
type TestEnv = { environment: "test" };
type Fixture = ReturnType<typeof createCallFixture>;

const { readRestoreDecisionSource } = await vi.importActual<{
  readRestoreDecisionSource: (
    ctx: Pick<TestContext, "db">,
    binding: Pick<typeof gate, "environment" | "originDeployment" | "snapshotId">,
  ) => Promise<unknown>;
}>("../../../convex/lib/restoreDecisionSource");
const account = await vi.importActual<{
  request: Handler<Command>;
  status: Handler<NoArgs>;
}>("../../../convex/accountDeletion");
const chapter = await vi.importActual<{
  requestChapterDeletion: Handler<Chapter & Command>;
  getChapterDeletionStatus: Handler<Chapter>;
}>("../../../convex/chapterDeletion");
const profileDeletion = await vi.importActual<{
  request: Handler<{ profileId: string } & Command>;
  status: Handler<{ profileId: string }>;
}>("../../../convex/profileDeletion");
const profileOptions = await vi.importActual<{
  list: Handler<NoArgs>;
}>("../../../convex/profileDeletionOptions");
const users = await vi.importActual<{
  getCurrent: Handler<NoArgs, Row | null>;
  ensureCurrentAdult: Handler<NoArgs, string>;
  applyClerkIdentityEvent: Handler<
    {
      eventId: string;
      eventType: "user.updated";
      subject: string;
      accountStatus: "active";
      occurredAt: number;
    },
    string
  >;
}>("../../../convex/users");
const { notifications } = await vi.importActual<{ notifications: Handler<TestEnv> }>(
  "../../../convex/accountSettings",
);
const { register } = await vi.importActual<{
  register: Handler<TestEnv & { platform: "web" }>;
}>("../../../convex/devices");
const vault = await vi.importActual<{
  detail: Handler<Chapter, ChapterVaultEntry | null>;
  issuePlaybackGrant: Handler<Chapter, ChapterPlaybackGrant | null>;
  authorizePlayback: Handler<ChapterPlaybackRequest, ChapterPlaybackObject | null>;
}>("../../../convex/chapterVault");
const { reapplyRestoreTombstones } = await vi.importActual<{
  reapplyRestoreTombstones: (
    ctx: TestContext,
    expected: typeof gate,
    source: unknown,
  ) => Promise<{
    through: number;
    applied: number;
    activation: "blocked";
    reconciliation: "required";
  }>;
}>("../../../convex/lib/restoreTombstones");

const issuer = "https://synthetic.example";
const secret = "synthetic-restore-rehearsal-proof-key";
const deletedAccount = identityFor(INVITED_ID).subject;
const accountSession = "sess_Removing";
const accountRequestId = "0ff43540-9fee-4239-a889-d5c976a3728e";
const deletionTime = ISSUED_AT + 1_000;
const target = { chapterId: "chapter-removed" };
const sibling = { chapterId: "chapter-retained" };
const gate = {
  environment: "test" as const,
  originDeployment: "synthetic-origin",
  isolatedDeployment: "synthetic-candidate",
  snapshotId: "synthetic-pre-removal",
  snapshotWatermark: 0,
  requiredWatermark: 2,
};

function candidate(snapshot?: Tables) {
  const fixture = createCallFixture();
  if (snapshot) {
    for (const table of Object.keys(fixture.tables)) delete fixture.tables[table];
    Object.assign(fixture.tables, structuredClone(snapshot));
  }
  Object.assign(fixture.db, {
    normalizeId: (table: string, id: string) =>
      fixture.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  return fixture;
}

function seedReplay(fixture: Fixture, { chapterId }: Chapter) {
  const callId = `call-${chapterId}`;
  const scope = { familyId: FAMILY_ID, profileId: PROFILE_ID };
  fixture.tables.chapters.push({
    _id: chapterId,
    schemaVersion: 1,
    ...scope,
    status: "READY",
    version: 6,
    createdAt: ISSUED_AT - 5_000,
    updatedAt: ISSUED_AT - 1_000,
  });
  fixture.tables.callSessions.push({
    _id: callId,
    schemaVersion: 1,
    environment: "test",
    chapterId,
    ...scope,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    status: "ENDED",
    open: false,
  });
  fixture.tables.chapterReplayPublications.push({
    _id: `publication-${chapterId}`,
    schemaVersion: 1,
    chapterId,
    callId,
    ...scope,
    chapterVersion: 6,
    environment: "test",
    video: {
      objectKey: `private/test/${chapterId}.mp4`,
      objectVersion: "synthetic-video",
      sizeBytes: 8_192,
      sha256: "a".repeat(64),
    },
    captions: {
      objectKey: `private/test/${chapterId}.vtt`,
      objectVersion: "synthetic-captions",
      sizeBytes: 256,
      sha256: "b".repeat(64),
    },
    durationMs: 45_000,
    captionCueCount: 3,
  });
}

function recentProof(
  userId: string,
  sid: string,
  command:
    | { action: "accountDeletion:request"; payload: { requestId: string } }
    | { action: "profileDeletion:request"; payload: { profileId: string; requestId: string } }
    | {
        action: "chapterDeletion:requestChapterDeletion";
        payload: Chapter & { requestId: string };
      },
) {
  return issueRecentAuthProof({
    ...command,
    key: secret,
    identity: { issuer, subject: identityFor(userId).subject, sid },
    environment: "test",
    claims: { fva: [0, -1], iat: deletionTime / 1_000 - 1, exp: deletionTime / 1_000 + 120 },
    nowMs: deletionTime,
  });
}

function ledgerFromCommittedDecisions(source: Tables) {
  const [job] = source.accountDeletionJobs;
  const [removal] = source.dataRemovalRequests;
  const [request] = source.chapterDeletionRequests;
  const user = source.users.find((row) => row._id === job.userId);
  expect(removal).toMatchObject({
    _id: job.removalRequestId,
    requestedByUserId: job.userId,
    scope: "account",
    requestedAt: job.quarantinedAt,
  });
  expect(user).toMatchObject({ status: "disabled", authSubject: deletedAccount });
  expect(job.environment).toBe(gate.environment);
  expect(request.environment).toBe(gate.environment);
  return {
    schemaVersion: 1,
    environment: gate.environment,
    originDeployment: gate.originDeployment,
    snapshotId: gate.snapshotId,
    through: gate.requiredWatermark,
    decisions: [
      {
        scope: "account",
        sequence: 1,
        decidedAt: job.quarantinedAt,
        userId: job.userId,
        authSubject: user?.authSubject,
        requestId: job.requestId,
      },
      {
        scope: "chapter",
        sequence: 2,
        decidedAt: request.createdAt,
        chapterId: request.chapterId,
        profileId: request.profileId,
        familyId: request.familyId,
        callId: request.callId,
        requestedByUserId: request.requestedByUserId,
        requestId: request.requestId,
      },
    ] as const,
  };
}

function apply(fixture: Fixture, source: unknown, expected = gate) {
  return fixture.runMutation(() =>
    reapplyRestoreTombstones(fixture.asAdult(null), expected, source),
  );
}

async function grant(fixture: Fixture, resource: Chapter) {
  const grant = await fixture.runMutation(() =>
    vault.issuePlaybackGrant._handler(fixture.caller, resource),
  );
  if (!grant) throw new Error("Expected a playback grant in the pre-removal snapshot");
  return { ...resource, grantId: grant.grantId, resource: "video" } as const;
}

async function arrange() {
  const origin = candidate();
  seedReplay(origin, target);
  seedReplay(origin, sibling);
  for (const consent of origin.tables.consentGrants) {
    consent.scopes = ["child_session", "private_replay"];
  }
  origin.tables.accountNotificationPreferences = [
    {
      _id: "preferences-before-removal",
      adultUserId: INVITED_ID,
      environment: "test",
      schemaVersion: 1,
      version: 2,
      storyReminders: true,
    },
  ];
  await origin.runMutation(() =>
    register._handler(origin.caller, { environment: "test", platform: "web" }),
  );
  const oldGrant = await grant(origin, target);
  const siblingGrant = await grant(origin, sibling);
  const snapshot = origin.snapshot();
  const restored = candidate(snapshot);

  vi.setSystemTime(deletionTime);
  const accountPayload = { requestId: accountRequestId };
  const chapterPayload = { ...target, requestId: "remove-restored-chapter" };
  const accountProof = await recentProof(INVITED_ID, accountSession, {
    action: "accountDeletion:request",
    payload: accountPayload,
  });
  const chapterProof = await recentProof(OWNER_ID, CALLER_SESSION, {
    action: "chapterDeletion:requestChapterDeletion",
    payload: chapterPayload,
  });
  if (!accountProof || !chapterProof) throw new Error("Expected synthetic adult proofs");
  await origin.runMutation(() =>
    account.request._handler(origin.bind(INVITED_ID, accountSession), {
      ...accountPayload,
      recentAuthProof: accountProof,
    }),
  );
  await origin.runMutation(() =>
    chapter.requestChapterDeletion._handler(origin.caller, {
      ...chapterPayload,
      recentAuthProof: chapterProof,
    }),
  );
  return {
    origin,
    snapshot,
    restored,
    oldGrant,
    siblingGrant,
    ledger: ledgerFromCommittedDecisions(origin.snapshot()),
  };
}

const fetchAttempt = vi.fn(() => {
  throw new Error("Network blocked in restore rehearsal");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  fetchAttempt.mockClear();
  vi.stubGlobal("fetch", fetchAttempt);
  for (const [key, value] of Object.entries({
    APP_ENV: "test",
    CLERK_JWT_ISSUER_DOMAIN: issuer,
    STORYTIME_REAUTH_SECRET: secret,
    VPC_PROVIDER: "mock",
    STORYTIME_CONSENT_NOTICE_VERSION: "notice-call",
    STORYTIME_CONSENT_TERMS_VERSION: "terms-call",
    STORYTIME_CONSENT_PRIVACY_VERSION: "privacy-call",
  }))
    vi.stubEnv(key, value);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(fetchAttempt).not.toHaveBeenCalled();
});

it("reapplies committed decisions before exposing protected reads and leaves the shared family intact", async () => {
  const { restored, snapshot, origin, ledger, oldGrant, siblingGrant } = await arrange();
  const originAfter = origin.snapshot();
  const adult = restored.bind(INVITED_ID, "sess_Restored");
  const readPreferences = () => notifications._handler(adult, { environment: "test" });
  const lookup = (request: ChapterPlaybackRequest) =>
    vault.authorizePlayback._handler(restored.caller, request);

  await expect(users.getCurrent._handler(adult, {})).resolves.toMatchObject({ status: "active" });
  await expect(readPreferences()).resolves.toEqual({ version: 2, storyReminders: true });
  await expect(vault.detail._handler(restored.caller, target)).resolves.toMatchObject({
    status: "READY",
  });
  await expect(lookup(oldGrant)).resolves.toMatchObject({ version: "synthetic-video" });
  await expect(lookup({ ...oldGrant, resource: "captions" })).resolves.toMatchObject({
    version: "synthetic-captions",
  });
  const siblingObject = await lookup(siblingGrant);
  expect(siblingObject).toMatchObject({ key: "private/test/chapter-retained.mp4" });

  await expect(apply(restored, ledger)).resolves.toEqual({
    through: 2,
    applied: 2,
    activation: "blocked",
    reconciliation: "required",
  });
  await expect(account.status._handler(adult, {})).resolves.toEqual({
    state: "quarantined",
    version: 1,
  });
  await expect(users.getCurrent._handler(adult, {})).resolves.toBeNull();
  await expect(readPreferences()).rejects.toMatchObject({ code: "adult_not_registered" });
  await expect(chapter.getChapterDeletionStatus._handler(restored.caller, target)).resolves.toEqual(
    {
      status: "quarantined",
      updatedAt: deletionTime,
    },
  );
  await expect(vault.detail._handler(restored.caller, target)).resolves.toMatchObject({
    status: "DELETING",
    replay: null,
  });
  await expect(
    restored.runMutation(() => vault.issuePlaybackGrant._handler(restored.caller, target)),
  ).resolves.toBeNull();
  await expect(lookup(oldGrant)).resolves.toBeNull();
  await expect(lookup({ ...oldGrant, resource: "captions" })).resolves.toBeNull();
  await expect(lookup(siblingGrant)).resolves.toEqual(siblingObject);

  const after = restored.snapshot();
  expect(after).toEqual({
    ...snapshot,
    users: snapshot.users.map((row) =>
      row._id === INVITED_ID ? { ...row, status: "disabled", updatedAt: deletionTime } : row,
    ),
    chapters: snapshot.chapters.map((row) =>
      row._id === target.chapterId
        ? { ...row, status: "DELETING", version: 7, updatedAt: deletionTime }
        : row,
    ),
    accountDeletionJobs: after.accountDeletionJobs,
    dataRemovalRequests: after.dataRemovalRequests,
    chapterDeletionRequests: after.chapterDeletionRequests,
    auditLogs: [...snapshot.auditLogs, ...after.auditLogs.slice(snapshot.auditLogs.length)],
  });
  expect(after.accountDeletionJobs).toMatchObject([{ version: 1, status: "pending", attempt: 0 }]);
  expect(after.dataRemovalRequests).toMatchObject([
    { _id: after.accountDeletionJobs[0].removalRequestId, scope: "account", status: "requested" },
  ]);
  expect(after.chapterDeletionRequests).toMatchObject([
    { ...target, status: "quarantined", version: 1 },
  ]);
  expect(after.auditLogs.slice(snapshot.auditLogs.length).map((row) => row.action)).toEqual([
    "account_deletion_quarantined",
    "chapter.deletion.quarantined",
  ]);
  expect(origin.snapshot()).toEqual(originAfter);
});

it("replays a committed profile removal from the current source ledger into a pre-removal snapshot", async () => {
  const { origin, restored, oldGrant, siblingGrant } = await arrange();
  const profileCommand = {
    profileId: PROFILE_ID,
    requestId: "b8b1f16b-54ec-49d2-916b-ad159ec053e1",
  };
  const proof = await recentProof(OWNER_ID, CALLER_SESSION, {
    action: "profileDeletion:request",
    payload: profileCommand,
  });
  if (!proof) throw new Error("Expected synthetic profile removal proof");
  const options = () => profileOptions.list._handler(restored.caller, {});
  const lookup = (request: ChapterPlaybackRequest) =>
    vault.authorizePlayback._handler(restored.caller, request);
  await expect(options()).resolves.toMatchObject({
    profiles: expect.arrayContaining([
      { profileId: PROFILE_ID, familyId: FAMILY_ID, displayName: "Ada", role: "owner" },
    ]),
    receipts: [],
  });
  await expect(lookup(oldGrant)).resolves.toMatchObject({ version: "synthetic-video" });
  await expect(lookup(siblingGrant)).resolves.toMatchObject({ version: "synthetic-video" });
  await expect(
    origin.runMutation(() =>
      profileDeletion.request._handler(origin.caller, {
        ...profileCommand,
        recentAuthProof: proof,
      }),
    ),
  ).resolves.toEqual({ status: "quarantined", updatedAt: deletionTime });

  const originAfter = origin.snapshot();
  const current = await readRestoreDecisionSource(origin, gate);
  await expect(apply(restored, current, { ...gate, requiredWatermark: 3 })).resolves.toEqual({
    through: 3,
    applied: 3,
    activation: "blocked",
    reconciliation: "required",
  });
  const receipt = { status: "quarantined", updatedAt: deletionTime };
  await expect(
    profileDeletion.status._handler(restored.caller, { profileId: PROFILE_ID }),
  ).resolves.toEqual(receipt);
  await expect(options()).resolves.toEqual({
    profiles: [
      { profileId: SECOND_PROFILE_ID, familyId: FAMILY_ID, displayName: "Bea", role: "owner" },
    ],
    receipts: [{ profileId: PROFILE_ID, familyId: FAMILY_ID, ...receipt }],
  });
  await expect(lookup(oldGrant)).resolves.toBeNull();
  await expect(lookup(siblingGrant)).resolves.toBeNull();
  expect(origin.snapshot()).toEqual(originAfter);
});

it("keeps the local access fence through a late Clerk sync and rejects adult resync", async () => {
  const { restored, ledger } = await arrange();
  await apply(restored, ledger);
  vi.setSystemTime(deletionTime + 1_000);
  await expect(
    restored.runMutation(() =>
      users.applyClerkIdentityEvent._handler(restored.asAdult(null), {
        eventId: "synthetic-late-update",
        eventType: "user.updated",
        subject: deletedAccount,
        accountStatus: "active",
        occurredAt: Date.now(),
      }),
    ),
  ).resolves.toBe(INVITED_ID);
  const adult = restored.bind(INVITED_ID, "sess_Late");
  const before = restored.snapshot();
  await expect(
    restored.runMutation(() => users.ensureCurrentAdult._handler(adult, {})),
  ).rejects.toThrow("adult_identity_inactive");
  await expect(users.getCurrent._handler(adult, {})).resolves.toBeNull();
  expect(restored.snapshot()).toEqual(before);
  expect(before.users.filter((row) => row.authSubject === deletedAccount)).toMatchObject([
    { _id: INVITED_ID, status: "disabled", identityStatus: "active" },
  ]);
});

it("restarts with no writes after a committed result is lost", async () => {
  const { restored, ledger } = await arrange();
  await apply(restored, ledger);
  const committed = restored.snapshot();
  const restarted = candidate(committed);
  await expect(apply(restarted, ledger)).resolves.toEqual({
    through: 2,
    applied: 0,
    activation: "blocked",
    reconciliation: "required",
  });
  expect(restarted.snapshot()).toEqual(committed);
  const { patch, insert, replace, delete: deletes } = restarted.db.calls;
  expect([patch, insert, replace, deletes].every((calls) => calls.length === 0)).toBe(true);
});

it("rolls back partial fences if the transaction is interrupted and needs the complete ledger on restart", async () => {
  const { restored, ledger, snapshot } = await arrange();
  const insert = restored.db.insert;
  restored.db.insert = async (table, value) => {
    const id = await insert(table, value);
    if (table === "chapterDeletionRequests") throw new Error("synthetic restore interruption");
    return id;
  };
  await expect(apply(restored, ledger)).rejects.toThrow("synthetic restore interruption");
  expect(restored.db.calls.insert.map(({ table }) => table)).toContain("accountDeletionJobs");
  expect(restored.snapshot()).toEqual(snapshot);
  const restarted = candidate(restored.snapshot());
  await expect(apply(restarted, { ...ledger, decisions: [ledger.decisions[0]] })).rejects.toThrow(
    "restore_tombstones_coverage",
  );
  expect(restarted.snapshot()).toEqual(snapshot);
  await expect(apply(restarted, ledger)).resolves.toMatchObject({
    applied: 2,
    activation: "blocked",
  });
});

it("starts a fresh quarantine even when the later source has purge receipts", async () => {
  const { origin, restored, snapshot, ledger } = await arrange();
  // Simulate later cleanup evidence solely in the source. No purge worker or provider runs here.
  const receipt = { schemaVersion: 1, verifiedAbsentAt: deletionTime + 1 };
  Object.assign(origin.tables.accountDeletionJobs[0], {
    version: 11,
    status: "further_inventory_pending",
    notBefore: deletionTime + 2,
    preferencesRemoval: receipt,
    devicesRemoval: { ...receipt, teardownsScheduled: 0 },
    playbackRemoval: receipt,
    exportsRemoval: receipt,
    notificationsRemoval: receipt,
  });
  origin.tables.chapterDeletionRequests[0].status = "completed";
  origin.tables.chapterDeletionRequests[0].version = 4;
  await origin.db.patch(target.chapterId, { status: "DELETED" });
  origin.tables.callSessions = origin.tables.callSessions.filter(
    (row) => row.chapterId !== target.chapterId,
  );
  const { environment, originDeployment, snapshotId } = gate;
  const source = await readRestoreDecisionSource(origin.asAdult(null), {
    environment,
    originDeployment,
    snapshotId,
  });
  expect(source).toEqual(ledger);
  await expect(apply(restored, source)).resolves.toMatchObject({
    applied: 2,
    activation: "blocked",
    reconciliation: "required",
  });
  const after = restored.snapshot();
  expect(after.accountDeletionJobs[0]).toMatchObject({ version: 1, status: "pending", attempt: 0 });
  expect(after.accountDeletionJobs[0]).not.toHaveProperty("exportsRemoval");
  expect(after.accountDeletionJobs[0]).not.toHaveProperty("notificationsRemoval");
  expect(after.chapterDeletionRequests[0]).toMatchObject({ status: "quarantined", version: 1 });
  expect(after.chapterReplayPublications).toEqual(snapshot.chapterReplayPublications);
  expect(after.accountNotificationPreferences).toEqual(snapshot.accountNotificationPreferences);
});

it.each(["account cleanup receipt", "chapter purge progress"] as const)(
  "blocks retry if the candidate already has %s",
  async (incompatibleState) => {
    const { restored, ledger } = await arrange();
    await apply(restored, ledger);
    if (incompatibleState === "account cleanup receipt") {
      restored.tables.accountDeletionJobs[0].exportsRemoval = {
        schemaVersion: 1,
        verifiedAbsentAt: deletionTime,
      };
    } else {
      restored.tables.chapterPurgeProgress = [
        {
          _id: "synthetic-prior-progress",
          deletionId: restored.tables.chapterDeletionRequests[0]._id,
          step: "content",
          cursor: null,
        },
      ];
    }
    const before = restored.snapshot();
    await expect(apply(restored, ledger)).rejects.toThrow("restore_tombstones_baseline");
    expect(restored.snapshot()).toEqual(before);
  },
);

it.each([
  "notification removal",
  "safety alert removal",
  "device registration removal",
  "device registration cursor",
  "pending invitation removal",
  "pending invitation restart",
  "manual recovery",
  "duplicate quarantine audit",
] as const)(
  "rolls back earlier fences if a pristine account job has %s evidence",
  async (evidence) => {
    const { restored, ledger } = await arrange();
    const [accountDecision, chapterDecision] = ledger.decisions;
    await apply(
      restored,
      { ...ledger, through: 1, decisions: [accountDecision] },
      { ...gate, requiredWatermark: 1 },
    );
    const job = restored.tables.accountDeletionJobs[0];
    switch (evidence) {
      case "notification removal":
        job.notificationsRemoval = { schemaVersion: 1, verifiedAbsentAt: deletionTime };
        break;
      case "safety alert removal":
        job.safetyAlertsRemoval = { schemaVersion: 1, verifiedAbsentAt: deletionTime };
        break;
      case "device registration removal":
        job.deviceRegistrationsRemoval = { schemaVersion: 1, verifiedAbsentAt: deletionTime };
        break;
      case "device registration cursor":
        job.inventoryCleanupProgress = {
          target: "deviceRegistrations",
          cursor: "synthetic-device-registration-cursor",
        };
        break;
      case "pending invitation removal":
        job.pendingInvitationsRemoval = { schemaVersion: 1, verifiedAbsentAt: deletionTime };
        break;
      case "pending invitation restart":
        job.inventoryCleanupProgress = { target: "pendingInvitations", cursor: "" };
        break;
      case "manual recovery":
        await restored.db.insert("auditLogs", {
          targetType: "account_deletion_recovery",
          targetId: job._id,
          action: "account_deletion_requeued",
          createdAt: deletionTime + 1,
        });
        break;
      case "duplicate quarantine audit":
        await restored.db.insert("auditLogs", {
          targetType: "account_deletion_job",
          targetId: job._id,
          actorUserId: INVITED_ID,
          action: "account_deletion_quarantined",
          createdAt: deletionTime,
        });
        break;
    }
    const before = restored.snapshot();
    const { insert, patch, replace, delete: deleted } = restored.db.calls;
    const writeCounts = [insert.length, patch.length, replace.length, deleted.length];
    await expect(apply(restored, ledger)).rejects.toThrow("restore_tombstones_baseline");
    expect([insert.length, patch.length, replace.length, deleted.length]).toEqual(writeCounts);
    expect(restored.snapshot()).toEqual(before);

    const previousInserts = insert.length;
    await expect(
      apply(restored, {
        ...ledger,
        decisions: [
          { ...chapterDecision, sequence: 1 },
          { ...accountDecision, sequence: 2 },
        ],
      }),
    ).rejects.toThrow("restore_tombstones_baseline");
    expect(restored.db.calls.insert.slice(previousInserts).map(({ table }) => table)).toContain(
      "chapterDeletionRequests",
    );
    expect(restored.snapshot()).toEqual(before);
  },
);

it("accepts a pristine account job when recovery evidence belongs to another job", async () => {
  const { restored, ledger } = await arrange();
  await apply(restored, ledger);
  const otherRemovalId = await restored.db.insert("dataRemovalRequests", {
    scope: "account",
    requestedByUserId: OWNER_ID,
    status: "requested",
    requestedAt: deletionTime,
  });
  const otherJobId = await restored.db.insert("accountDeletionJobs", {
    schemaVersion: 1,
    version: 5,
    environment: gate.environment,
    userId: OWNER_ID,
    removalRequestId: otherRemovalId,
    requestId: "f1bbfee6-c15f-48cd-8495-68633c4d3770",
    status: "pending",
    attempt: 0,
    notBefore: deletionTime + 1,
    quarantinedAt: deletionTime,
  });
  await restored.db.insert("auditLogs", {
    targetType: "account_deletion_recovery",
    targetId: otherJobId,
    action: "account_deletion_requeued",
    createdAt: deletionTime + 1,
  });
  const before = restored.snapshot();
  await expect(apply(restored, ledger)).resolves.toEqual({
    through: 2,
    applied: 0,
    activation: "blocked",
    reconciliation: "required",
  });
  expect(restored.snapshot()).toEqual(before);
});

it("rejects the rehearsal outside its named runtime environment", async () => {
  const { restored, ledger, snapshot } = await arrange();
  vi.stubEnv("APP_ENV", "production");
  await expect(apply(restored, ledger)).rejects.toThrow("restore_tombstones_binding");
  expect(restored.snapshot()).toEqual(snapshot);
});

type Ledger = ReturnType<typeof ledgerFromCommittedDecisions>;
it.each([
  ["missing source", () => undefined, "manifest"],
  [
    "stale watermark",
    (ledger) => ({ ...ledger, through: 1, decisions: [ledger.decisions[0]] }),
    "coverage",
  ],
  ["missing decision", (ledger) => ({ ...ledger, decisions: [ledger.decisions[1]] }), "coverage"],
  [
    "out of order",
    (ledger) => ({ ...ledger, decisions: [...ledger.decisions].reverse() }),
    "coverage",
  ],
  [
    "duplicate sequence",
    (ledger) => ({
      ...ledger,
      decisions: [ledger.decisions[0], { ...ledger.decisions[1], sequence: 1 }],
    }),
    "coverage",
  ],
  [
    "duplicate target",
    (ledger) => ({
      ...ledger,
      decisions: [ledger.decisions[0], { ...ledger.decisions[0], sequence: 2 }],
    }),
    "ambiguous",
  ],
  ["wrong environment", (ledger) => ({ ...ledger, environment: "development" }), "binding"],
  ["wrong origin", (ledger) => ({ ...ledger, originDeployment: "different-origin" }), "binding"],
  ["wrong snapshot", (ledger) => ({ ...ledger, snapshotId: "different-snapshot" }), "binding"],
  [
    "foreign family",
    (ledger) => ({
      ...ledger,
      decisions: [ledger.decisions[0], { ...ledger.decisions[1], familyId: "other-family" }],
    }),
    "scope",
  ],
  [
    "foreign identity",
    (ledger) => ({
      ...ledger,
      decisions: [
        { ...ledger.decisions[0], authSubject: identityFor(OWNER_ID).subject },
        ledger.decisions[1],
      ],
    }),
    "scope",
  ],
  [
    "embedded purge receipt",
    (ledger) => ({
      ...ledger,
      decisions: [ledger.decisions[0], { ...ledger.decisions[1], status: "completed" }],
    }),
    "manifest",
  ],
] satisfies [string, (ledger: Ledger) => unknown, string][])(
  "keeps the candidate isolated for %s",
  async (_name, change, code) => {
    const { restored, ledger, snapshot } = await arrange();
    await expect(apply(restored, change(ledger))).rejects.toThrow(`restore_tombstones_${code}`);
    expect(restored.snapshot()).toEqual(snapshot);
  },
);

it.each([
  [
    "absent target",
    (tables) => {
      tables.chapters.shift();
    },
    "scope",
  ],
  [
    "duplicate identity",
    (tables) => {
      tables.users.push({ _id: "duplicate-adult", authSubject: deletedAccount });
    },
    "ambiguous",
  ],
  [
    "duplicate chapter call",
    (tables) => {
      tables.callSessions.push({ ...tables.callSessions[0], _id: "duplicate-call" });
    },
    "ambiguous",
  ],
  [
    "open restored call",
    (tables) => {
      tables.callSessions[0].open = true;
    },
    "baseline",
  ],
  [
    "legacy account request",
    (tables) => {
      tables.dataRemovalRequests = [
        {
          _id: "unbound-removal",
          requestedByUserId: INVITED_ID,
          scope: "account",
        },
      ];
    },
    "baseline",
  ],
] satisfies [string, (tables: Tables) => void, string][])(
  "rejects a restored %s without saving partial state",
  async (_name, change, code) => {
    const { restored, ledger } = await arrange();
    change(restored.tables);
    const before = restored.snapshot();
    await expect(apply(restored, ledger)).rejects.toThrow(`restore_tombstones_${code}`);
    expect(restored.snapshot()).toEqual(before);
  },
);
