import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterRecordingView } from "../app/app/calls/recording";
import { betaContext, GRANT_END, loadBetaHandlers } from "./fixtures/betaGrants";
import { createCallFixture } from "./fixtures/callDb";
import { FAMILY_ID, GUARDIAN_ID, ISSUED_AT, OWNER_ID, PROFILE_ID } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

// This suite isolates the storage decision after the signed room and recording boundary checks.
// The recording suite separately exercises how that evidence is obtained and verified.
const evidence = vi.hoisted(() => ({ room: vi.fn(), recordedRoom: vi.fn() }));
vi.mock("../../../convex/lib/chapterPresence", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveCompletedChapterRoom: evidence.room,
  resolveRecordedChapterRoom: evidence.recordedRoom,
}));
vi.mock("../../../convex/lib/chapterBoundary", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasFreshRecordingAuthority: async () => true,
  readChapterConnections: async () => ({ remote: "PA_remote", child: "PA_child" }),
  readLatestBoundaryRound: async () => ({
    invalid: false,
    round: { phase: "ACKNOWLEDGED", boundaryVersion: 1, callVersion: 4, authorityRevision: 2 },
  }),
  boundaryRoundBindsRoom: () => true,
  boundaryRoundIsLive: () => true,
}));

type Fixture = ReturnType<typeof createCallFixture>;
type Context = Fixture["caller"];
const chapterId = "chapter-start";
const command = {
  callId: "call-start",
  command: "start",
  participantSid: "PA_remote",
  requestId: "0ca91023-a10c-4567-9876-651234567890",
  expectedCallVersion: 4,
  expectedAuthorityRevision: 2,
  expectedBoundaryVersion: 1,
};
const { command: record } = await vi.importActual<{
  command: {
    _handler: (ctx: Context, args: typeof command) => Promise<ChapterRecordingView | null>;
  };
}>("../../../convex/chapterRecording");
const { register } = await vi.importActual<{
  register: {
    _handler: (
      ctx: Context,
      args: { environment: "test"; platform: "web" },
    ) => Promise<{ deviceId: string }>;
  };
}>("../../../convex/devices");
const beta = await loadBetaHandlers();
const betaScope = { familyId: FAMILY_ID, ownerUserId: OWNER_ID, environment: "test" };

async function issueStorageGrant(storageLimitBytes: number) {
  const result = await fixture.runMutation(() =>
    beta.issue._handler(betaContext(fixture.db), {
      ...betaScope,
      operationId: "recording-grant-issue",
      credits: 1,
      expiresAt: GRANT_END,
      storageLimitBytes,
    }),
  );
  expect(result).toMatchObject({ status: "active" });
  return result!.grantId;
}

const suffix = "a".repeat(40);
const binding = {
  environment: "test",
  callId: command.callId,
  chapterId,
  authorityRevision: 2,
  chapterRoomName: `st-chapter-test-${suffix}`,
  roomSid: "RM_synthetic",
  remoteParticipantId: `chapter-remote-${suffix}`,
  childParticipantId: `chapter-child-${suffix}`,
  supervisorParticipantId: "nearby-synthetic",
};
const publication = {
  _id: "older-replay",
  schemaVersion: 1,
  chapterId: "older-chapter",
  callId: "older-call",
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  environment: "test",
  chapterVersion: 5,
  durationMs: 1000,
  captionCueCount: 1,
  video: {
    objectKey: "replays/older.mp4",
    objectVersion: "version-a",
    sizeBytes: 900,
    sha256: "a".repeat(64),
  },
  captions: {
    objectKey: "replays/older.vtt",
    objectVersion: "version-b",
    sizeBytes: 100,
    sha256: "b".repeat(64),
  },
};

let fixture: Fixture;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  fixture = createCallFixture();
  const registerDevice = (ctx: Context) =>
    register._handler(ctx, { environment: "test", platform: "web" });
  const caller = await registerDevice(fixture.caller);
  const recipient = await registerDevice(fixture.recipient);
  fixture.tables.callSessions.push({
    _id: command.callId,
    schemaVersion: 1,
    chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    environment: "test",
    version: 4,
    authorityRevision: 2,
    open: true,
    status: "HANDOFF_CONFIRMED",
    callerDeviceId: caller.deviceId,
    recipientDeviceId: recipient.deviceId,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
  });
  fixture.tables.chapters.push({
    _id: chapterId,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "DRAFT",
    version: 1,
  });
  fixture.tables.entitlements[0].storageLimitBytes = 1000;
  fixture.tables.chapterReplayPublications = [publication];
  const room = () => ({
    call: fixture.tables.callSessions[0],
    chapter: fixture.tables.chapters[0],
    environment: "test",
    handoff: { authorityRevision: 2 },
    media: { ...binding, supervisorIdentity: binding.supervisorParticipantId },
    provision: { ...binding, _id: "provision-start", handoffRevision: 2 },
    binding,
  });
  evidence.room.mockImplementation(room);
  evidence.recordedRoom.mockImplementation(room);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function start(ctx = fixture.caller) {
  return fixture.runMutation(() => record._handler(ctx, command));
}

async function expectNoWrites(ctx = fixture.caller) {
  const before = structuredClone(fixture.tables);
  expect(await start(ctx)).toBeNull();
  expect(fixture.tables).toEqual(before);
}

const largeUsage = 251 * 1000;

function seedLargeInventory() {
  fixture.tables.chapterReplayPublications = Array.from({ length: 251 }, (_, index) => ({
    ...publication,
    _id: `older-replay-${index}`,
    chapterId: `older-chapter-${index}`,
  }));
  fixture.tables.vaultInventories = [
    {
      _id: "vault-inventory",
      schemaVersion: 1,
      familyId: FAMILY_ID,
      environment: "test",
      generation: 7,
      snapshot: { generation: 7, usedBytes: largeUsage, calculatedAt: ISSUED_AT - 1000 },
    },
  ];
}

function seedRemotePresence() {
  fixture.tables.chapterPresence = [
    {
      _id: "remote-presence",
      schemaVersion: 1,
      environment: "test",
      callId: command.callId,
      chapterId,
      provisionIntentId: "provision-start",
      roomName: binding.chapterRoomName,
      roomSid: binding.roomSid,
      callVersion: 4,
      authorityRevision: 2,
      role: "remote",
      identity: binding.remoteParticipantId,
      connectionId: "PA_remote",
      occurredAt: ISSUED_AT,
      kind: "joined",
    },
  ];
}

describe("recording admission against committed Vault usage", () => {
  it.each([1000, 999, 0, undefined])("refuses capacity %s without writes", async (limit) => {
    fixture.tables.entitlements[0].storageLimitBytes = limit;
    await expectNoWrites();
  });

  it("fails closed on ambiguous or malformed publication inventory", async () => {
    fixture.tables.entitlements[0].storageLimitBytes = 5000;
    fixture.tables.chapterReplayPublications.push({ ...publication, _id: "duplicate" });
    await expectNoWrites();
    fixture.tables.chapterReplayPublications = [
      { ...publication, video: { ...publication.video, sizeBytes: -1 } },
    ];
    await expectNoWrites();
  });

  it("admits a start on an active household grant without a legacy plan", async () => {
    fixture.tables.entitlements = [];
    const grantId = await issueStorageGrant(1001);
    await expectNoWrites(fixture.recipient);
    expect(await start()).toMatchObject({ phase: "starting" });
    expect(fixture.tables.chapterCreditLedger).toMatchObject([{ kind: "RESERVE", grantId }]);
    expect(fixture.tables.chapterRecordingReceipts).toHaveLength(1);
  });

  it("refuses a full household grant even with room in the legacy plan", async () => {
    fixture.tables.entitlements[0].storageLimitBytes = 5000;
    await issueStorageGrant(1000);
    await expectNoWrites();
  });

  it.each(["expired", "revoked"])("refuses a fresh start after the grant is %s", async (status) => {
    fixture.tables.entitlements[0].storageLimitBytes = 5000;
    const grantId = await issueStorageGrant(1001);
    if (status === "expired") {
      vi.setSystemTime(GRANT_END);
    } else {
      const revoked = await fixture.runMutation(() =>
        beta.revoke._handler(betaContext(fixture.db), {
          ...betaScope,
          operationId: "recording-grant-revoke",
          grantId,
          expectedVersion: 1,
        }),
      );
      expect(revoked).toMatchObject({ status: "revoked" });
    }
    await expectNoWrites();
  });

  it("admits under-limit usage and scopes out other families and environments", async () => {
    fixture.tables.entitlements[0].storageLimitBytes = 1001;
    fixture.tables.chapterReplayPublications.push(
      { ...publication, _id: "foreign-family", familyId: "other-family" },
      { ...publication, _id: "foreign-environment", environment: "development" },
    );
    await expectNoWrites(fixture.recipient);
    expect(await start()).toMatchObject({ phase: "starting" });
    expect(fixture.tables.chapterCreditLedger).toHaveLength(1);
    expect(fixture.tables.chapterRecordingReceipts).toHaveLength(1);
  });

  it.each([largeUsage, largeUsage - 1])(
    "denies verified large inventory at or above replacement limit %s without writes",
    async (storageLimitBytes) => {
      seedLargeInventory();
      fixture.tables.entitlements = [
        { ...fixture.tables.entitlements[0], _id: "replacement-plan", storageLimitBytes },
      ];
      await expectNoWrites();
    },
  );

  it("denies stale large inventory before writes and replays an accepted start after capacity changes", async () => {
    seedLargeInventory();
    const plan = { ...fixture.tables.entitlements[0], storageLimitBytes: largeUsage + 1 };
    fixture.tables.entitlements = [plan];
    await fixture.db.patch("vault-inventory", { generation: 8 });
    await expectNoWrites();
    seedLargeInventory();
    fixture.tables.entitlements = [{ ...plan, _id: "replacement-under-limit" }];
    await expectNoWrites(fixture.recipient);
    const accepted = await start();
    expect(accepted).toMatchObject({ phase: "starting" });
    expect(fixture.tables.chapterCreditLedger).toHaveLength(1);
    expect(fixture.tables.chapterRecordingReceipts).toHaveLength(1);
    fixture.tables.entitlements = [
      { ...plan, _id: "replacement-at-limit", storageLimitBytes: largeUsage },
    ];
    seedRemotePresence();
    const before = structuredClone(fixture.tables);
    expect(await start()).toEqual(accepted);
    expect(fixture.tables).toEqual(before);
  });

  it("counts quarantine, recovers after removal, and replays an accepted start at capacity", async () => {
    fixture.tables.chapters.push({ _id: publication.chapterId, status: "DELETING" });
    await expectNoWrites();
    await fixture.db.delete(publication._id);
    const accepted = await start();
    expect(accepted).toMatchObject({ phase: "starting" });
    fixture.tables.chapterReplayPublications.push(publication);
    seedRemotePresence();
    const before = structuredClone(fixture.tables);
    expect(await start()).toEqual(accepted);
    expect(fixture.tables).toEqual(before);
  });
});
