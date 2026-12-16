import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  profile as profileRow,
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

const issuer = "https://synthetic.example";
const key = "synthetic-restore-decision-source-key";
const binding = {
  environment: "test",
  originDeployment: "synthetic-origin",
  snapshotId: "synthetic-snapshot",
} as const;
const gate = {
  ...binding,
  isolatedDeployment: "synthetic-candidate",
  snapshotWatermark: 0,
  requiredWatermark: 2,
};
const timestamp = ISSUED_AT + 1_000;
const accountSession = "sess_Removing";
const accountCommand = { requestId: "0ff43540-9fee-4239-a889-d5c976a3728e" };
const chapterCommand = { chapterId: "chapter-removed", requestId: "remove-chapter" };
const profileCommand = {
  profileId: SECOND_PROFILE_ID,
  requestId: "0ff43540-9fee-4239-a889-d5c976a3728f",
};
const callId = "call-removed";
const fetchAttempt = vi.fn(() => {
  throw new Error("Network blocked in restore source test");
});

type Command = { requestId: string; recentAuthProof: string };
type Handler<Args> = { _handler: (ctx: TestContext, args: Args) => Promise<unknown> };
const account = await vi.importActual<{ request: Handler<Command> }>(
  "../../../convex/accountDeletion",
);
const chapter = await vi.importActual<{
  requestChapterDeletion: Handler<Command & { chapterId: string }>;
}>("../../../convex/chapterDeletion");
const profile = await vi.importActual<{
  request: Handler<Command & { profileId: string }>;
}>("../../../convex/profileDeletion");
const { register } = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" }>;
}>("../../../convex/devices");
const { readRestoreDecisionSource } = await vi.importActual<{
  readRestoreDecisionSource: (
    ctx: Pick<TestContext, "db">,
    source: { environment: "test" | "development"; originDeployment: string; snapshotId: string },
  ) => Promise<unknown>;
}>("../../../convex/lib/restoreDecisionSource");
const { reapplyRestoreTombstones } = await vi.importActual<{
  reapplyRestoreTombstones: (
    ctx: TestContext,
    expected: typeof gate,
    ledger: unknown,
  ) => Promise<unknown>;
}>("../../../convex/lib/restoreTombstones");

function fixture(snapshot?: Tables) {
  const result = createCallFixture();
  if (snapshot) Object.assign(result.tables, structuredClone(snapshot));
  Object.assign(result.db, {
    normalizeId: (table: string, id: string) =>
      result.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  return result;
}

async function proof(
  userId: string,
  sid: string,
  command:
    | { action: "accountDeletion:request"; payload: typeof accountCommand }
    | { action: "chapterDeletion:requestChapterDeletion"; payload: typeof chapterCommand }
    | { action: "profileDeletion:request"; payload: typeof profileCommand },
) {
  const issued = await issueRecentAuthProof({
    ...command,
    key,
    identity: { issuer, subject: identityFor(userId).subject, sid },
    environment: binding.environment,
    claims: { fva: [0, -1], iat: timestamp / 1_000 - 1, exp: timestamp / 1_000 + 120 },
    nowMs: timestamp,
  });
  if (!issued) throw new Error("Expected synthetic proof");
  return issued;
}

async function sourceFixture() {
  const source = fixture();
  const scope = { familyId: FAMILY_ID, profileId: PROFILE_ID };
  const { chapterId } = chapterCommand;
  source.tables.chapters.push({
    _id: chapterId,
    schemaVersion: 1,
    ...scope,
    status: "READY",
    version: 6,
    createdAt: ISSUED_AT - 1_000,
    updatedAt: ISSUED_AT,
  });
  source.tables.callSessions.push({
    _id: callId,
    schemaVersion: 1,
    environment: binding.environment,
    ...scope,
    chapterId,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    status: "ENDED",
    open: false,
  });
  await source.runMutation(() =>
    register._handler(source.caller, {
      environment: binding.environment,
      platform: "web",
    }),
  );
  const snapshot = source.snapshot();
  const chapterProof = await proof(OWNER_ID, CALLER_SESSION, {
    action: "chapterDeletion:requestChapterDeletion",
    payload: chapterCommand,
  });
  const accountProof = await proof(INVITED_ID, accountSession, {
    action: "accountDeletion:request",
    payload: accountCommand,
  });
  await source.runMutation(() =>
    chapter.requestChapterDeletion._handler(source.caller, {
      ...chapterCommand,
      recentAuthProof: chapterProof,
    }),
  );
  await source.runMutation(() =>
    account.request._handler(source.bind(INVITED_ID, accountSession), {
      ...accountCommand,
      recentAuthProof: accountProof,
    }),
  );
  return { source, snapshot };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(timestamp);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  fetchAttempt.mockClear();
  vi.stubGlobal("fetch", fetchAttempt);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(fetchAttempt).not.toHaveBeenCalled();
});

const expected = {
  ...binding,
  schemaVersion: 1,
  through: 2,
  decisions: [
    {
      scope: "account",
      sequence: 1,
      userId: INVITED_ID,
      authSubject: identityFor(INVITED_ID).subject,
      requestId: accountCommand.requestId,
      decidedAt: timestamp,
    },
    {
      scope: "chapter",
      sequence: 2,
      ...chapterCommand,
      callId,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      requestedByUserId: OWNER_ID,
      decidedAt: timestamp,
    },
  ],
};

it.each(["pending", "claimed", "retry_wait", "dead_letter", "further_inventory_pending"])(
  "extracts a completed chapter and an account in %s, then reapplies both to the stale snapshot",
  async (status) => {
    const { source, snapshot } = await sourceFixture();
    Object.assign(source.tables.accountDeletionJobs[0], {
      status,
      exportsRemoval: { schemaVersion: 1, verifiedAbsentAt: timestamp + 1 },
    });
    Object.assign(source.tables.chapterDeletionRequests[0], {
      status: "completed",
      version: 4,
      updatedAt: timestamp + 1,
    });
    source.tables.chapters[0].status = "DELETED";
    source.tables.callSessions.length = 0;
    const before = source.snapshot();
    const writes = structuredClone(source.db.calls);

    const ledger = await readRestoreDecisionSource(source, binding);
    expect(ledger).toEqual(expected);
    expect(source.snapshot()).toEqual(before);
    const { insert, patch, replace, delete: deleted } = source.db.calls;
    expect({ insert, patch, replace, delete: deleted }).toEqual({
      insert: writes.insert,
      patch: writes.patch,
      replace: writes.replace,
      delete: writes.delete,
    });

    const candidate = fixture(snapshot);
    await expect(
      candidate.runMutation(() => reapplyRestoreTombstones(candidate.asAdult(null), gate, ledger)),
    ).resolves.toEqual({
      through: 2,
      applied: 2,
      activation: "blocked",
      reconciliation: "required",
    });
    expect(candidate.tables.users.find((row) => row._id === INVITED_ID)?.status).toBe("disabled");
    expect(candidate.tables.chapters[0].status).toBe("DELETING");
    expect(candidate.tables.accountDeletionJobs[0]).not.toHaveProperty("exportsRemoval");
  },
);

it.each([
  ["pending", {}],
  ["further_inventory_pending", {}],
  [
    "further_inventory_pending with invitation progress",
    {
      inventoryCleanupProgress: { target: "pendingInvitations", cursor: "" },
    },
  ],
  [
    "further_inventory_pending with invitation proof",
    {
      pendingInvitationsRemoval: { schemaVersion: 1, verifiedAbsentAt: timestamp + 1_002 },
    },
  ],
] as const)(
  "keeps the original decisions when the requeued source account job is %s",
  async (state, invitationEvidence) => {
    const { source, snapshot } = await sourceFixture();
    const job = source.tables.accountDeletionJobs[0];
    const requeuedAt = timestamp + 1_000;
    Object.assign(job, {
      status: "pending",
      version: 8,
      attempt: 0,
      notBefore: requeuedAt,
    });
    await source.db.insert("auditLogs", {
      targetType: "account_deletion_recovery",
      targetId: job._id,
      action: "account_deletion_requeued",
      createdAt: requeuedAt,
    });
    if (state !== "pending") {
      const receipt = { schemaVersion: 1, verifiedAbsentAt: requeuedAt + 1 };
      Object.assign(job, {
        status: "further_inventory_pending",
        version: 21,
        attempt: 1,
        notBefore: requeuedAt + 2,
        preferencesRemoval: receipt,
        devicesRemoval: { ...receipt, teardownsScheduled: 0 },
        playbackRemoval: receipt,
        exportsRemoval: receipt,
        notificationsRemoval: receipt,
        safetyAlertsRemoval: receipt,
        deviceRegistrationsRemoval: receipt,
        ...invitationEvidence,
      });
    }
    const before = source.snapshot();
    const writes = structuredClone(source.db.calls);

    const ledger = await readRestoreDecisionSource(source, binding);
    expect(ledger).toEqual(expected);
    const { insert, patch, replace, delete: deleted } = source.db.calls;
    expect({ insert, patch, replace, delete: deleted }).toEqual({
      insert: writes.insert,
      patch: writes.patch,
      replace: writes.replace,
      delete: writes.delete,
    });
    const candidate = fixture(snapshot);
    await expect(
      candidate.runMutation(() => reapplyRestoreTombstones(candidate.asAdult(null), gate, ledger)),
    ).resolves.toEqual({
      through: 2,
      applied: 2,
      activation: "blocked",
      reconciliation: "required",
    });
    const [restoredJob] = candidate.tables.accountDeletionJobs;
    expect(restoredJob).toMatchObject({
      status: "pending",
      version: 1,
      attempt: 0,
      notBefore: timestamp,
      quarantinedAt: timestamp,
    });
    for (const proof of [
      "preferencesRemoval",
      "devicesRemoval",
      "playbackRemoval",
      "exportsRemoval",
      "notificationsRemoval",
      "safetyAlertsRemoval",
      "deviceRegistrationsRemoval",
      "pendingInvitationsRemoval",
    ]) {
      expect(restoredJob).not.toHaveProperty(proof);
    }
    expect(restoredJob).not.toHaveProperty("inventoryCleanupProgress");
    expect(candidate.tables.auditLogs.filter((row) => row.targetId === restoredJob._id)).toEqual([
      expect.objectContaining({
        targetType: "account_deletion_job",
        actorUserId: INVITED_ID,
        action: "account_deletion_quarantined",
        createdAt: timestamp,
      }),
    ]);
    expect(
      candidate.tables.auditLogs.some((row) => row.targetType === "account_deletion_recovery"),
    ).toBe(false);
    expect(source.snapshot()).toEqual(before);
  },
);

it("excludes other environments and orders by the original decision time", async () => {
  const { source } = await sourceFixture();
  source.tables.accountDeletionJobs.push({
    ...source.tables.accountDeletionJobs[0],
    _id: "foreign-job",
    environment: "development",
    userId: "foreign-user",
  });
  source.tables.chapterDeletionRequests.push({
    ...source.tables.chapterDeletionRequests[0],
    _id: "foreign-request",
    environment: "development",
    chapterId: "foreign-chapter",
    requestedByUserId: "foreign-requester",
  });
  source.tables.chapterDeletionRequests[0].createdAt = timestamp - 1;
  const audit = source.tables.auditLogs.find(
    (row) => row.action === "chapter.deletion.quarantined",
  );
  if (!audit) throw new Error("Expected chapter audit");
  audit.createdAt = timestamp - 1;
  await expect(readRestoreDecisionSource(source, binding)).resolves.toEqual({
    ...expected,
    decisions: [
      { ...expected.decisions[1], sequence: 1, decidedAt: timestamp - 1 },
      { ...expected.decisions[0], sequence: 2 },
    ],
  });
});

it.each([
  [
    "missing removal",
    (tables) => {
      tables.dataRemovalRequests.length = 0;
    },
  ],
  [
    "missing chapter audit",
    (tables) => {
      tables.auditLogs = tables.auditLogs.filter(
        (row) => row.action !== "chapter.deletion.quarantined",
      );
    },
  ],
  [
    "foreign chapter call",
    (tables) => {
      tables.callSessions[0].environment = "development";
    },
  ],
  [
    "duplicate account",
    (tables) => {
      tables.accountDeletionJobs.push({ ...tables.accountDeletionJobs[0], _id: "duplicate-job" });
    },
  ],
  [
    "reused chapter request",
    (tables) => {
      tables.chapterDeletionRequests.push({
        ...tables.chapterDeletionRequests[0],
        _id: "duplicate-request",
        environment: "development",
        chapterId: "foreign-chapter",
      });
    },
  ],
] satisfies [string, (tables: Tables) => void][])("rejects %s", async (_name, corrupt) => {
  const { source } = await sourceFixture();
  corrupt(source.tables);
  const before = source.snapshot();
  await expect(readRestoreDecisionSource(source, binding)).rejects.toThrow(
    "restore_decision_source_evidence",
  );
  expect(source.snapshot()).toEqual(before);
});

it.each([
  ["accountDeletionJobs", 33],
  ["chapterDeletionRequests", 33],
  ["accountDeletionJobs", 32],
] as const)(
  "rejects overflow with %s at %i rows and both scopes considered",
  async (table, rows) => {
    const { source } = await sourceFixture();
    const first = source.tables[table][0];
    for (let index = 1; index < rows; index++)
      source.tables[table].push({ ...first, _id: `synthetic-${index}` });
    await expect(readRestoreDecisionSource(source, binding)).rejects.toThrow(
      "restore_decision_source_overflow",
    );
  },
);

it("returns zero for an empty bound source and blocks invalid or production bindings", async () => {
  const source = fixture();
  await expect(readRestoreDecisionSource(source, binding)).resolves.toEqual({
    ...binding,
    schemaVersion: 1,
    through: 0,
    decisions: [],
  });
  await expect(readRestoreDecisionSource(source, { ...binding, snapshotId: "" })).rejects.toThrow(
    "restore_decision_source_binding",
  );
  vi.stubEnv("APP_ENV", "production");
  await expect(readRestoreDecisionSource(source, binding)).rejects.toThrow(
    "restore_decision_source_binding",
  );
});

it("orders tied decisions across all scopes and accepts exactly 32 combined decisions", async () => {
  const { source } = await sourceFixture();
  const recentAuthProof = await proof(OWNER_ID, CALLER_SESSION, {
    action: "profileDeletion:request",
    payload: profileCommand,
  });
  await source.runMutation(() =>
    profile.request._handler(source.caller, { ...profileCommand, recentAuthProof }),
  );
  await expect(readRestoreDecisionSource(source, binding)).resolves.toEqual({
    ...expected,
    through: 3,
    decisions: [
      ...expected.decisions,
      {
        scope: "profile",
        sequence: 3,
        ...profileCommand,
        familyId: FAMILY_ID,
        ownerUserId: OWNER_ID,
        requestedByUserId: OWNER_ID,
        deviceId: source.tables.trustedDevices[0]._id,
        profileCreatedAt: ISSUED_AT - 10_000,
        decidedAt: timestamp,
        minimizedAt: null,
      },
    ],
  });

  async function commitAdditionalProfile(index: number) {
    const suffix = String(index).padStart(2, "0");
    const payload = {
      profileId: `extra-profile-${suffix}`,
      requestId: `0ff43540-9fee-4239-a889-d5c976a372${suffix}`,
    };
    source.tables.profiles.push(profileRow(payload.profileId));
    const recentAuthProof = await proof(OWNER_ID, CALLER_SESSION, {
      action: "profileDeletion:request",
      payload,
    });
    await source.runMutation(() =>
      profile.request._handler(source.caller, { ...payload, recentAuthProof }),
    );
    return payload.profileId;
  }

  // Commit the remaining profiles in reverse target order so index order cannot satisfy the test.
  const additionalDecisions = [];
  for (let index = 29; index >= 1; index--) {
    const profileId = await commitAdditionalProfile(index);
    additionalDecisions.unshift({ profileId, sequence: index + 2 });
  }
  await expect(readRestoreDecisionSource(source, binding)).resolves.toMatchObject({
    through: 32,
    decisions: [
      ...expected.decisions,
      ...additionalDecisions,
      { scope: "profile", profileId: SECOND_PROFILE_ID, sequence: 32 },
    ],
  });
  await commitAdditionalProfile(0);
  await expect(readRestoreDecisionSource(source, binding)).rejects.toThrow(
    "restore_decision_source_overflow",
  );
});
