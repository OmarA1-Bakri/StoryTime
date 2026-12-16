import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/internal/lobby-shutdown/route";
import { GRANT_ID, PHONE_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  callCommand,
  calls,
  lobby,
  lobbyCommand,
  pendingDeletion,
  presenceEvent,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

const provider = vi.hoisted(() => ({
  listRooms: vi.fn<(name: string) => Promise<{ name: string; sid: string }[]>>(),
  deleteRoom: vi.fn<(name: string) => Promise<void>>(),
}));
vi.mock("../app/api/internal/lobby-shutdown/room-service", () => ({
  createLobbyRoomAdmin: () => provider,
}));

type Handler<Args, Output = unknown, Context = TestContext> = {
  _handler: (ctx: Context, args: Args) => Promise<Output>;
  isInternal?: boolean;
  isPublic?: boolean;
  exportArgs?: () => string;
};
type ActionContext = {
  runMutation: (ref: FunctionReference<"mutation">, args: Job | Lease | Result) => Promise<unknown>;
};
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type Result = Lease & { roomAbsent: boolean };
type Room = {
  callId: string;
  status: string;
  version: number;
  authorityRevision: number;
  roomName: string;
  roomSid: string;
  remoteIdentity: string;
  nearbyIdentity: string;
};
type HandoffResult = {
  callId: string;
  chapterId: string;
  recording: "HANDOFF_CONFIRMED";
  version: number;
  authorityRevision: number;
  noticeVersion: string;
  acceptances: { remote: string; nearby: string };
  handoff: { handoffId: string; committedAt: number; consentGrantVersion: number };
};
type PrepareArgs = {
  callId: string;
  handoffId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};
type Prepared = {
  environment: "development" | "test";
  callId: string;
  chapterId: string;
  chapterRoomName: string;
  remoteParticipantId: string;
  childParticipantId: string;
  supervisorParticipantId: string;
  callVersion: number;
  authorityRevision: number;
  consentGrantVersion: number;
  preparedAt: number;
  status: "PREPARED";
  version: 1;
};
type AcceptArgs = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
  noticeVersion: string;
};
type HandoffArgs = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
  callerConfirmed: boolean;
};

const closure = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease>;
  settle: Handler<Result>;
  recoverDue: Handler<Record<string, never>>;
  process: Handler<Job, void, ActionContext>;
}>("../../../convex/handoffClosure");
const recording = await vi.importActual<{
  accept: Handler<AcceptArgs>;
  confirmHandoff: Handler<HandoffArgs, HandoffResult>;
}>("../../../convex/recordingOps");
const media = await vi.importActual<{
  prepare: Handler<PrepareArgs, Prepared>;
}>("../../../convex/chapterMedia");

const origin = "https://storytime.synthetic.example";
const shutdownSecret = "synthetic-lobby-shutdown-secret-0123456789";
const fetchLobby = vi.fn<typeof fetch>();
const error = (code: string) => ({ data: { code } });
const audit = (action: string) =>
  (fixture.db.tables.auditLogs ?? []).filter((row) => row.action === action);
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", shutdownSecret);
  vi.stubEnv("LIVEKIT_URL", "wss://livekit.synthetic.example");
  vi.stubEnv("LIVEKIT_API_KEY", "synthetic-livekit-api-key");
  vi.stubEnv("LIVEKIT_API_SECRET", "synthetic-livekit-api-secret-0123456789");
  provider.listRooms.mockReset();
  provider.deleteRoom.mockReset().mockResolvedValue(undefined);
  fetchLobby.mockReset().mockImplementation((url, options) => POST(new Request(url, options)));
  vi.stubGlobal("fetch", fetchLobby);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mutate<Args, Output>(handler: Handler<Args, Output>, args: Args) {
  return fixture.invoke(handler, fixture.internal, args);
}

const actionContext: ActionContext = {
  runMutation(ref, args) {
    switch (getFunctionName(ref)) {
      case "handoffClosure:claim":
        return mutate(closure.claim, args);
      case "handoffClosure:heartbeat":
        if ("attempt" in args) return mutate(closure.heartbeat, args);
        break;
      case "handoffClosure:settle":
        if ("roomAbsent" in args) return mutate(closure.settle, args);
        break;
    }
    throw new Error("unexpected internal mutation");
  },
};

const processClosure = (job: Job) => closure.process._handler(actionContext, job);
const intent = () => fixture.db.tables.handoffClosureIntents[0];
const preparedRows = () => fixture.db.tables.chapterMedia ?? [];

async function prepareHandoff() {
  const { db, invoke } = fixture;
  const claimed = await fixture.claim();
  const room = await fixture.begin(claimed);
  await mutate(lobby.recordPresence, presenceEvent(room, "remote"));
  const joined = await mutate(lobby.recordPresence, presenceEvent(room, "nearby"));
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const notice = { ...lobbyCommand(verified), noticeVersion: RECORDING_NOTICE_VERSION };
  await invoke(recording.accept, db.caller, { ...notice, requestId: request(201) });
  await invoke(recording.accept, nearby, { ...notice, requestId: request(202) });
  const handoffArgs = verificationArgs(verified, request(203));
  const committed = await invoke(recording.confirmHandoff, nearby, handoffArgs);
  return { claimed, room, committed };
}

async function committedHandoff() {
  const prepared = await prepareHandoff();
  return {
    ...prepared,
    job: { intentId: intent()._id },
  };
}

type Committed = Awaited<ReturnType<typeof committedHandoff>>;

async function closeLobby(job: Job) {
  provider.listRooms.mockResolvedValue([]);
  await processClosure(job);
  expect(intent()).toMatchObject({ status: "COMPLETED" });
}

function prepareArgs(
  call: Committed["committed"],
  overrides: Partial<PrepareArgs> = {},
): PrepareArgs {
  return {
    callId: call.callId,
    handoffId: call.handoff.handoffId,
    expectedCallVersion: call.version,
    expectedAuthorityRevision: call.authorityRevision,
    ...overrides,
  };
}

function prepare(args: PrepareArgs) {
  return fixture.invoke(media.prepare, fixture.internal, args);
}

describe("internal chapter media preparation", () => {
  it("is internal-only and accepts no identity, role, device or room selection", () => {
    expect(Object.keys(media)).toEqual(["prepare"]);
    expect(media.prepare.isInternal).toBe(true);
    expect(media.prepare.isPublic).toBeUndefined();
    const args = JSON.parse(media.prepare.exportArgs!()) as { value: Record<string, unknown> };
    expect(Object.keys(args.value).sort()).toEqual([
      "callId",
      "expectedAuthorityRevision",
      "expectedCallVersion",
      "handoffId",
    ]);
  });

  it("binds distinct chapter participants only after the exact lobby closure", async () => {
    const { db } = fixture;
    const { committed, job, room } = await committedHandoff();
    const args = prepareArgs(committed);
    const beforeClosure = structuredClone({
      calls: db.tables.callSessions,
      chapters: db.tables.chapters,
      handoffs: db.tables.recordingHandoffs,
      receipts: db.tables.recordingCommandReceipts,
    });

    await expect(prepare(args)).rejects.toMatchObject(error("chapter_media_closure_pending"));
    expect(preparedRows()).toHaveLength(0);
    expect({
      calls: db.tables.callSessions,
      chapters: db.tables.chapters,
      handoffs: db.tables.recordingHandoffs,
      receipts: db.tables.recordingCommandReceipts,
    }).toEqual(beforeClosure);

    await closeLobby(job);
    expect(intent()).toMatchObject({
      status: "COMPLETED",
      supervisorIdentity: room.nearbyIdentity,
      roomName: room.roomName,
      roomSid: room.roomSid,
    });
    const prepared = await prepare(args);
    const [row] = preparedRows();
    const closedAt = intent().roomAbsentConfirmedAt as number;

    expect(row).toMatchObject({
      schemaVersion: 1,
      environment: "test",
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      callId: committed.callId,
      chapterId: committed.chapterId,
      handoffId: committed.handoff.handoffId,
      closureIntentId: job.intentId,
      consentGrantId: GRANT_ID,
      consentGrantVersion: committed.handoff.consentGrantVersion,
      callVersion: committed.version,
      authorityRevision: db.tables.recordingHandoffs[0].authorityRevision,
      lobbyRoomName: room.roomName,
      lobbyRoomSid: room.roomSid,
      supervisorIdentity: room.nearbyIdentity,
      supervisorDepartedAt: closedAt,
      status: "PREPARED",
      version: 1,
    });
    expect(prepared).toEqual({
      environment: "test",
      callId: committed.callId,
      chapterId: committed.chapterId,
      chapterRoomName: row.chapterRoomName,
      remoteParticipantId: row.remoteParticipantId,
      childParticipantId: row.childParticipantId,
      supervisorParticipantId: room.nearbyIdentity,
      callVersion: committed.version,
      authorityRevision: db.tables.recordingHandoffs[0].authorityRevision,
      consentGrantVersion: committed.handoff.consentGrantVersion,
      preparedAt: closedAt,
      status: "PREPARED",
      version: 1,
    });

    expect(row.chapterRoomName).toMatch(/^st-chapter-test-[0-9a-f]{40}$/);
    expect(row.chapterRoomName).not.toBe(room.roomName);
    expect(row.remoteParticipantId).toMatch(/^chapter-remote-[0-9a-f]{40}$/);
    expect(row.childParticipantId).toMatch(/^chapter-child-[0-9a-f]{40}$/);
    expect(row.remoteParticipantId).not.toBe(row.childParticipantId);
    expect(row.childParticipantId).not.toBe(room.nearbyIdentity);
    expect(row.remoteParticipantId).not.toBe(room.nearbyIdentity);
    expect(row.childParticipantId).not.toBe(room.remoteIdentity);
    expect(JSON.stringify(row)).not.toContain("Ada");
    expect(JSON.stringify(row)).not.toContain("Bea");
    expect(prepared).not.toHaveProperty("token");
    expect(prepared).not.toHaveProperty("childJoinedAt");
    expect(db.tables.presence ?? []).toHaveLength(0);
    expect(db.tables.recordings ?? []).toHaveLength(0);

    // The preparation step preserves the committed handoff receipt, call authority and draft.
    expect({
      calls: db.tables.callSessions,
      chapters: db.tables.chapters,
      handoffs: db.tables.recordingHandoffs,
      receipts: db.tables.recordingCommandReceipts,
    }).toEqual(beforeClosure);
    expect(db.tables.callSessions[0]).toMatchObject({
      status: "HANDOFF_CONFIRMED",
      open: true,
      version: committed.version,
      authorityRevision: committed.authorityRevision,
    });
    expect(db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
    expect(audit("chapter.media.prepared")).toHaveLength(1);
  });

  it("replays one exact binding for retries and concurrent duplicates", async () => {
    const { db } = fixture;
    const { committed, job } = await committedHandoff();
    await closeLobby(job);
    const args = prepareArgs(committed);
    const before = structuredClone({
      calls: db.tables.callSessions,
      chapters: db.tables.chapters,
      handoffs: db.tables.recordingHandoffs,
      receipts: db.tables.recordingCommandReceipts,
    });

    const [first, second] = await Promise.all([prepare(args), prepare(args)]);
    expect(first).toEqual(second);
    expect(await prepare(args)).toEqual(first);
    expect(preparedRows()).toHaveLength(1);
    expect(audit("chapter.media.prepared")).toHaveLength(1);
    expect({
      calls: db.tables.callSessions,
      chapters: db.tables.chapters,
      handoffs: db.tables.recordingHandoffs,
      receipts: db.tables.recordingCommandReceipts,
    }).toEqual(before);
  });

  it("fails closed while closure is pending or dead-lettered", async () => {
    const { committed, job, room } = await committedHandoff();
    const args = prepareArgs(committed);
    await expect(prepare(args)).rejects.toMatchObject(error("chapter_media_closure_pending"));
    expect(preparedRows()).toHaveLength(0);

    provider.listRooms.mockResolvedValue([{ name: room.roomName, sid: "different-provider-sid" }]);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (attempt > 0) vi.setSystemTime(Number(intent().notBefore));
      await processClosure(job);
    }
    expect(intent()).toMatchObject({ status: "DEAD_LETTER" });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
    await expect(prepare(args)).rejects.toMatchObject(error("chapter_media_closure_pending"));
    expect(preparedRows()).toHaveLength(0);
    expect(fixture.db.tables.callSessions[0]).toMatchObject({ status: "HANDOFF_CONFIRMED" });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
  });

  const evidenceCases: Array<{
    name: string;
    corrupt: (context: Committed) => void;
    args?: (args: PrepareArgs) => PrepareArgs;
    code: string;
  }> = [
    {
      name: "stale call version",
      corrupt: () => undefined,
      args: (args) => ({ ...args, expectedCallVersion: args.expectedCallVersion - 1 }),
      code: "chapter_media_version_conflict",
    },
    {
      name: "stale authority",
      corrupt: () => undefined,
      args: (args) => ({
        ...args,
        expectedAuthorityRevision: args.expectedAuthorityRevision - 1,
      }),
      code: "chapter_media_authority_changed",
    },
    {
      name: "different handoff",
      corrupt: () => undefined,
      args: (args) => ({ ...args, handoffId: "different-handoff" }),
      code: "chapter_media_handoff_invalid",
    },
    {
      name: "mismatched closure room SID",
      corrupt: () => {
        intent().roomSid = "different-room-sid";
      },
      code: "chapter_media_closure_unconfirmed",
    },
    {
      name: "missing supervisor departure evidence",
      corrupt: () => {
        delete intent().roomAbsentConfirmedAt;
      },
      code: "chapter_media_closure_pending",
    },
    {
      name: "uncommitted handoff binding",
      corrupt: () => {
        fixture.db.tables.recordingHandoffs[0].callerConfirmed = false;
      },
      code: "chapter_media_handoff_invalid",
    },
    {
      name: "closed chapter",
      corrupt: () => {
        fixture.db.tables.chapters[0].status = "CANCELLED";
      },
      code: "chapter_media_closed",
    },
  ];

  it.each(evidenceCases)(
    "fails closed on $name without writes",
    async ({ corrupt, args, code }) => {
      const context = await committedHandoff();
      await closeLobby(context.job);
      corrupt(context);
      const before = fixture.db.snapshot();
      await expect(
        prepare(args?.(prepareArgs(context.committed)) ?? prepareArgs(context.committed)),
      ).rejects.toMatchObject(error(code));
      expect(fixture.db.snapshot()).toEqual(before);
      expect(preparedRows()).toHaveLength(0);
    },
  );

  it("preserves a cancelled call and its draft chapter instead of preparing", async () => {
    const { committed, claimed, job } = await committedHandoff();
    await closeLobby(job);
    await fixture.invoke(
      calls.cancel,
      fixture.db.caller,
      callCommand({ ...claimed, ...committed }, 207),
    );
    const before = fixture.db.snapshot();
    await expect(prepare(prepareArgs(committed))).rejects.toMatchObject(
      error("chapter_media_closed"),
    );
    expect(fixture.db.snapshot()).toEqual(before);
    expect(preparedRows()).toHaveLength(0);
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "CANCELLED",
      open: false,
    });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "CANCELLED" });
  });

  const recheckCases: Array<{
    name: string;
    mutate: () => void | Promise<void>;
    code: string;
  }> = [
    {
      name: "consent revoked",
      mutate: () => {
        void fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
      },
      code: "chapter_media_consent_unavailable",
    },
    {
      name: "capture scope removed",
      mutate: () => {
        fixture.db.tables.consentGrants.find((row) => row._id === GRANT_ID)!.scopes = [
          "child_session",
        ];
      },
      code: "chapter_media_consent_unavailable",
    },
    {
      name: "grant version rotated",
      mutate: () => {
        fixture.db.tables.consentGrants.find((row) => row._id === GRANT_ID)!.version = 3;
      },
      code: "chapter_media_authority_changed",
    },
    {
      name: "consent notice rotated",
      mutate: () => {
        vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "rotated-consent-notice");
      },
      code: "chapter_media_consent_unavailable",
    },
    {
      name: "consent expired",
      mutate: () => {
        vi.setSystemTime(ISSUED_AT + 1);
        void fixture.db.db.patch(GRANT_ID, { expiresAt: ISSUED_AT + 1 });
      },
      code: "chapter_media_consent_unavailable",
    },
    {
      name: "nearby membership revoked",
      mutate: () => {
        void fixture.db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
      },
      code: "chapter_media_access_denied",
    },
    {
      name: "nearby assignment revoked",
      mutate: () => {
        void fixture.db.db.patch(GUARDIAN_ASSIGNMENT_ID, { status: "revoked" });
      },
      code: "chapter_media_access_denied",
    },
    {
      name: "caller device revoked",
      mutate: () => {
        void fixture.db.db.patch(fixture.callerDeviceId, { status: "revoked" });
      },
      code: "chapter_media_device_unavailable",
    },
    {
      name: "recipient device revoked",
      mutate: () => {
        void fixture.db.db.patch(fixture.phoneId, { status: "revoked" });
      },
      code: "chapter_media_device_unavailable",
    },
    {
      name: "entitlement inactive",
      mutate: () => {
        const entitlement = fixture.db.tables.entitlements[0];
        entitlement.active = false;
      },
      code: "chapter_media_entitlement_unavailable",
    },
    {
      name: "recording notice rotated",
      mutate: () => {
        vi.stubEnv("STORYTIME_RECORDING_NOTICE_VERSION", "rotated-recording-notice");
      },
      code: "chapter_media_notice_stale",
    },
    {
      name: "profile deletion pending",
      mutate: () => {
        fixture.db.tables.dataRemovalRequests.push(pendingDeletion());
      },
      code: "chapter_media_deletion_pending",
    },
    {
      name: "acceptance missing",
      mutate: () => {
        fixture.db.tables.recordingAcceptances.pop();
      },
      code: "chapter_media_acceptance_required",
    },
    {
      name: "acceptance invalidated",
      mutate: () => {
        const acceptance = fixture.db.tables.recordingAcceptances.find(
          (row) => row.adultId === GUARDIAN_ID,
        )!;
        acceptance.status = "INVALIDATED";
        acceptance.version = 2;
      },
      code: "chapter_media_acceptance_required",
    },
  ];

  it.each(recheckCases)("rechecks $name before preparing", async ({ mutate, code }) => {
    const { committed, job } = await committedHandoff();
    await closeLobby(job);
    await mutate();
    const before = fixture.db.snapshot();
    await expect(prepare(prepareArgs(committed))).rejects.toMatchObject(error(code));
    expect(fixture.db.snapshot()).toEqual(before);
    expect(preparedRows()).toHaveLength(0);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
  });

  it("refuses to rewrite a stale prepared binding and fails closed on duplicates", async () => {
    const { committed, job } = await committedHandoff();
    await closeLobby(job);
    const args = prepareArgs(committed);
    await prepare(args);
    const [row] = preparedRows();
    expect(row).toBeDefined();

    await fixture.db.db.patch(row._id, { handoffId: "other-handoff" });
    const stale = fixture.db.snapshot();
    await expect(prepare(args)).rejects.toMatchObject(error("chapter_media_binding_stale"));
    expect(fixture.db.snapshot()).toEqual(stale);
    expect(preparedRows()).toHaveLength(1);

    await fixture.db.db.patch(row._id, { handoffId: committed.handoff.handoffId });
    fixture.db.tables.chapterMedia.push({
      ...row,
      _id: "chapterMedia-duplicate",
    });
    await expect(prepare(args)).rejects.toMatchObject(error("chapter_media_conflict"));
    expect(preparedRows()).toHaveLength(2);
  });

  it("rolls back the binding and audit when persistence fails, then retries once", async () => {
    const { committed, job } = await committedHandoff();
    await closeLobby(job);
    const args = prepareArgs(committed);
    const before = fixture.db.snapshot();
    fixture.db.failNextAudit();
    await expect(prepare(args)).rejects.toThrow("synthetic audit write failure");
    expect(fixture.db.snapshot()).toEqual(before);
    expect(preparedRows()).toHaveLength(0);
    expect(audit("chapter.media.prepared")).toHaveLength(0);

    const prepared = await prepare(args);
    expect(prepared.status).toBe("PREPARED");
    expect(preparedRows()).toHaveLength(1);
    expect(audit("chapter.media.prepared")).toHaveLength(1);
  });

  it("does not serve a prepared binding after current consent is revoked", async () => {
    const { committed, job } = await committedHandoff();
    await closeLobby(job);
    const args = prepareArgs(committed);
    await prepare(args);
    const [row] = preparedRows();
    const prepared = structuredClone(row);

    await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
    await expect(prepare(args)).rejects.toMatchObject(error("chapter_media_consent_unavailable"));
    expect(preparedRows()).toEqual([prepared]);
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "HANDOFF_CONFIRMED",
      open: true,
    });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
  });

  it("rejects a call that belongs to another environment or does not exist", async () => {
    const { committed, job } = await committedHandoff();
    await closeLobby(job);
    await expect(
      prepare({ ...prepareArgs(committed), callId: "missing-call" }),
    ).rejects.toMatchObject(error("chapter_media_unavailable"));
    vi.stubEnv("APP_ENV", "production");
    await expect(prepare(prepareArgs(committed))).rejects.toMatchObject(
      error("chapter_media_unavailable"),
    );
    expect(preparedRows()).toHaveLength(0);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
  });
});
