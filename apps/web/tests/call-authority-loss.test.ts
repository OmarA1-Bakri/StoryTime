import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GRANT_ID, PHONE_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  baseCreate,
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
  type CallResult,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Handler<Args, Output = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Output>;
};
const predecessor = { grantId: GRANT_ID, expectedVersion: 2 };
const target = { familyId: FAMILY_ID, profileId: PROFILE_ID };
const withdrawArgs = { ...predecessor, ...target, requestId: "withdraw-call" };
const renewArgs = {
  ...predecessor,
  ...target,
  requestId: "renew-call",
  noticeVersion: "notice-call",
  termsVersion: "terms-call",
  privacyPolicyVersion: "privacy-call",
  scopes: ["child_session", "chapter_capture", "private_replay"],
  confirmSupersession: true,
};
const expiryArgs = { ...predecessor, requestId: "expire-call" };

const consent = await vi.importActual<{
  withdraw: Handler<typeof withdrawArgs>;
  renew: Handler<typeof renewArgs, { grantId: string; status: string }>;
  reconcile: Handler<typeof expiryArgs>;
}>("../../../convex/consentOps");
const recording = await vi.importActual<{
  accept: Handler<
    Omit<ReturnType<typeof verificationArgs>, "callerConfirmed"> & {
      noticeVersion: string;
    }
  >;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>, CallResult>;
}>("../../../convex/recordingOps");

let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;

beforeEach(async () => {
  fixture = await setupRecordingTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function recent(adultId = OWNER_ID) {
  return fixture.db.asAdult(adultId, { storytime_reauthenticated_at: Date.now() });
}

async function commitHandoff() {
  const { db, invoke } = fixture;
  const connected = await fixture.join(await fixture.claim());
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(connected));
  const acceptance = { ...lobbyCommand(verified), noticeVersion: RECORDING_NOTICE_VERSION };
  await invoke(recording.accept, db.caller, { ...acceptance, requestId: request(201) });
  await invoke(recording.accept, nearby, { ...acceptance, requestId: request(202) });
  const args = verificationArgs(verified, request(203));
  const call = await invoke(recording.confirmHandoff, nearby, args);
  return { call, retry: () => invoke(recording.confirmHandoff, nearby, args) };
}

describe("profile consent loss and call shutdown", () => {
  it("cancels a ringing call and clears delivery without touching other bindings", async () => {
    const { db, invoke, internal, phoneId } = fixture;
    const created = await invoke(calls.create, db.caller, baseCreate);
    const notifying = await invoke(calls.beginNotification, internal, callCommand(created, 2));
    const [intent] = db.tables.callNotificationIntents;
    const ringing = await invoke(calls.recordDelivery, internal, {
      ...callCommand(notifying, 3),
      intentId: intent._id,
      deviceIds: [phoneId],
    });
    const [call] = db.tables.callSessions;
    const unrelated = [
      { ...call, _id: "other-family", familyId: "other-family" },
      { ...call, _id: "other-profile", profileId: SECOND_PROFILE_ID },
      { ...call, _id: "other-grant", consentGrantId: "different-grant" },
      { ...call, _id: "other-version", consentGrantVersion: 3 },
      { ...call, _id: "already-closed", status: "DECLINED", open: false },
    ];
    db.tables.callSessions.push(...structuredClone(unrelated));
    const before = db.snapshot();
    await expect(invoke(consent.withdraw, recent(OTHER_ID), withdrawArgs)).rejects.toThrow();
    expect(db.snapshot()).toEqual(before);

    const withdrawn = await invoke(consent.withdraw, recent(), withdrawArgs);
    expect(await invoke(consent.withdraw, recent(), withdrawArgs)).toEqual(withdrawn);
    expect(db.tables.callSessions.slice(1)).toEqual(unrelated);
    expect(db.tables.callSessions[0]).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: ringing.version + 1,
      authorityRevision: ringing.authorityRevision + 1,
    });
    expect(db.tables.chapters[0]).toMatchObject({ status: "CANCELLED", version: 2 });
    expect(db.tables.callNotificationIntents[0]).toMatchObject({
      status: "CLOSED",
      deliveredDeviceIds: [],
    });
    expect(db.tables.callShutdownIntents ?? []).toHaveLength(0);
    expect(db.tables.consentAuthorityLosses).toHaveLength(1);
    await expect(invoke(calls.accept, db.recipient, callCommand(ringing, 4))).rejects.toThrow();
  });

  it("ends the adult lobby without capture and rejects stale and newly bound presence events", async () => {
    const { db, invoke, internal } = fixture;
    const room = await fixture.begin(await fixture.claim());
    const remote = presenceEvent(room, "remote");
    const withRemote = await invoke(lobby.recordPresence, internal, remote);
    vi.setSystemTime(ISSUED_AT + 1);
    await invoke(consent.withdraw, recent(), withdrawArgs);
    expect(db.tables.callSessions[0]).toMatchObject({
      status: "ENDING",
      open: true,
      version: withRemote.version + 1,
      authorityRevision: room.authorityRevision + 1,
    });
    expect(db.tables.callSessions[0]).not.toHaveProperty("adultLobby");
    expect(db.tables.chapters[0]).toMatchObject({ status: "CANCELLED" });
    expect(db.tables.callShutdownIntents).toEqual([
      expect.objectContaining({
        status: "PENDING",
        stopRecording: false,
        lobbyRoom: { roomName: room.roomName, roomSid: room.roomSid },
        attempt: 0,
        notBefore: ISSUED_AT + 1,
      }),
    ]);
    expect(
      db.tables.scheduledCallJobs.filter((job) => job.functionName === "callShutdown:process"),
    ).toEqual([
      expect.objectContaining({
        timestamp: ISSUED_AT + 1,
        args: { intentId: db.tables.callShutdownIntents[0]._id },
      }),
    ]);
    const before = db.snapshot();
    await expect(invoke(lobby.recordPresence, internal, remote)).rejects.toMatchObject({
      data: { code: "call_authority_changed" },
    });
    await expect(
      invoke(
        lobby.recordPresence,
        internal,
        presenceEvent(room, "nearby", { expectedAuthorityRevision: room.authorityRevision + 1 }),
      ),
    ).rejects.toMatchObject({ data: { code: "call_lobby_closed" } });
    expect(db.snapshot()).toEqual(before);
  });

  it("finalizes an active chapter on renewal and queues one provider shutdown across duplicates", async () => {
    const { db, invoke } = fixture;
    const { call, retry } = await commitHandoff();
    const [chapter] = db.tables.chapters;
    Object.assign(db.tables.callSessions[0], { status: "ACTIVE", version: call.version + 1 });
    Object.assign(chapter, { status: "STORY_ACTIVE", version: 5 });
    const [successor, duplicate] = await Promise.all([
      invoke(consent.renew, recent(), renewArgs),
      invoke(consent.renew, recent(), renewArgs),
    ]);
    expect(successor).toEqual(duplicate);
    expect(successor).toMatchObject({ status: "PENDING" });
    expect(successor.grantId).not.toBe(GRANT_ID);
    expect(db.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({ grantId: GRANT_ID, grantVersion: 3, reason: "SUPERSEDED" }),
    ]);
    expect(db.tables.callSessions[0]).toMatchObject({
      status: "ENDING",
      version: call.version + 2,
      authorityRevision: call.authorityRevision + 1,
    });
    expect(chapter).toMatchObject({ status: "FINALIZING", version: 6 });
    expect(db.tables.recordingAcceptances).toHaveLength(2);
    for (const acceptance of db.tables.recordingAcceptances) {
      expect(acceptance).toMatchObject({ status: "INVALIDATED", version: 2 });
    }
    expect(db.tables.callShutdownIntents).toEqual([
      expect.objectContaining({
        callId: call.callId,
        chapterId: chapter._id,
        consentAuthorityLossId: db.tables.consentAuthorityLosses[0]._id,
        status: "PENDING",
        stopRecording: true,
        authorityRevision: call.authorityRevision + 1,
      }),
    ]);
    await expect(retry()).rejects.toThrow();
  });

  it("denies lobby joins at exact consent expiry and closes on reconciliation once", async () => {
    const { db, invoke, internal } = fixture;
    const room = await fixture.begin(await fixture.claim());
    const expiresAt = ISSUED_AT + 120_000;
    vi.setSystemTime(expiresAt - 1);
    await invoke(lobby.recordPresence, internal, presenceEvent(room, "remote"));
    vi.setSystemTime(expiresAt);
    await expect(
      invoke(lobby.recordPresence, internal, presenceEvent(room, "nearby")),
    ).rejects.toThrow();
    const reconciled = await invoke(consent.reconcile, internal, expiryArgs);
    expect(await invoke(consent.reconcile, internal, expiryArgs)).toEqual(reconciled);
    expect(db.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({ reason: "EXPIRED", createdAt: expiresAt }),
    ]);
    expect(db.tables.callSessions[0]).toMatchObject({ status: "ENDING", updatedAt: expiresAt });
    expect(db.tables.callShutdownIntents).toHaveLength(1);
  });

  it("rolls back grants, permissions, call, chapter, and pending provider work on audit failure", async () => {
    const { db, invoke } = fixture;
    const { call } = await commitHandoff();
    const before = db.snapshot();
    db.failNextAudit();
    await expect(invoke(consent.withdraw, recent(), withdrawArgs)).rejects.toThrow(
      "synthetic audit write failure",
    );
    expect(db.snapshot()).toEqual(before);

    await invoke(consent.withdraw, recent(), withdrawArgs);
    expect(db.tables.callShutdownIntents).toEqual([
      expect.objectContaining({ callId: call.callId, status: "PENDING", stopRecording: false }),
    ]);
    expect(db.tables.chapters[0]).toMatchObject({ status: "CANCELLED" });
  });

  it("preserves deletion and still queues a stop for a reconnecting call", async () => {
    const { db, invoke } = fixture;
    const { call } = await commitHandoff();
    Object.assign(db.tables.callSessions[0], { status: "RECONNECTING" });
    Object.assign(db.tables.chapters[0], { status: "DELETING", version: 5 });
    db.tables.dataRemovalRequests.push(pendingDeletion());
    const before = db.snapshot();
    await invoke(consent.withdraw, recent(), withdrawArgs);
    expect(db.tables.chapters).toEqual(before.chapters);
    expect(db.tables.dataRemovalRequests).toEqual(before.dataRemovalRequests);
    expect(db.tables.callSessions[0]).toMatchObject({ status: "ENDING" });
    expect(db.tables.callShutdownIntents).toEqual([
      expect.objectContaining({ callId: call.callId, status: "PENDING", stopRecording: true }),
    ]);
  });
});
