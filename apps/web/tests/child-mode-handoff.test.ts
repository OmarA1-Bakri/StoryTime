import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, identityFor, ISSUED_AT, OWNER_ID } from "./fixtures/invitationDb";
import {
  lobby,
  RECORDING_NOTICE_VERSION,
  RECORDING_REQUEST_IDS,
  setupRecordingTest,
  verificationArgs,
  type CallResult,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
type Context = Parameters<Fixture["invoke"]>[1];
type Handoff = ReturnType<typeof verificationArgs>;
type Notice = Omit<Handoff, "callerConfirmed"> & { noticeVersion: string };
type Handler<Args> = { _handler: (ctx: Context, args: Args) => Promise<unknown> };

const recording = await vi.importActual<{
  accept: Handler<Notice>;
  refuse: Handler<Notice>;
  confirmHandoff: Handler<Handoff & { recentAuthProof?: string }>;
}>("../../../convex/recordingOps");
const childMode = await vi.importActual<{
  reconcileHandoff: Handler<Pick<Handoff, "callId" | "requestId">>;
}>("../../../convex/childMode");
const { requireAuthenticatedUser } = await vi.importActual<{
  requireAuthenticatedUser: (ctx: Context) => Promise<{ _id: string }>;
}>("../../../convex/guards");

const issuer = "https://synthetic.example";
const proofKey = "synthetic-handoff-proof-key-at-least-32-bytes";

let fixture: Fixture;

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", proofKey);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const supervisor = (sid = PHONE_SESSION) =>
  fixture.db.asAdult(GUARDIAN_ID, { issuer, sid, storytime_reauthenticated_at: ISSUED_AT });

async function verifiedCall(): Promise<CallResult> {
  const call = await fixture.join(await fixture.claim());
  const verified = await fixture.invoke(lobby.verify, supervisor(), verificationArgs(call));
  return { ...call, ...verified };
}

async function acceptNotice(call: CallResult, role: "remote" | "nearby") {
  const requestId = RECORDING_REQUEST_IDS[role === "remote" ? "remoteAccept" : "nearbyAccept"];
  await fixture.invoke(recording.accept, role === "remote" ? fixture.db.caller : supervisor(), {
    callId: call.callId,
    expectedCallVersion: call.version,
    expectedAuthorityRevision: call.authorityRevision,
    requestId,
    noticeVersion: RECORDING_NOTICE_VERSION,
  });
}

async function freshProof(payload: Handoff) {
  const issuedAt = Math.floor(ISSUED_AT / 1000);
  const proof = await issueRecentAuthProof({
    key: proofKey,
    identity: { issuer, subject: identityFor(GUARDIAN_ID).subject, sid: PHONE_SESSION },
    environment: "test",
    action: "recordingOps:confirmHandoff",
    payload,
    claims: { fva: [0, -1], iat: issuedAt - 10, exp: issuedAt + 110 },
    nowMs: Date.now(),
  });
  if (proof === null) throw new Error("Synthetic handoff proof issuance failed");
  return proof;
}

function expectNoChildMedia() {
  const { tables } = fixture.db;
  expect(tables.chapters[0]).toMatchObject({ status: "DRAFT" });
  expect(tables.chapters[0]).not.toHaveProperty("childParticipantId");
  expect(tables.chapterMedia ?? []).toHaveLength(0);
  expect(tables.chapterProvisionIntents ?? []).toHaveLength(0);
  expect(tables.recordings ?? []).toHaveLength(0);
}

describe("child lock in the registered handoff mutation", () => {
  it("locks only the verified nearby session after consent and both acceptances", async () => {
    const { db, invoke } = fixture;
    const call = await verifiedCall();
    const args = verificationArgs(call, RECORDING_REQUEST_IDS.handoff);
    await acceptNotice(call, "remote");
    await expect(invoke(recording.confirmHandoff, supervisor(), args)).rejects.toMatchObject({
      data: { code: "recording_acceptance_required" },
    });
    await expect(requireAuthenticatedUser(supervisor())).resolves.toMatchObject({
      _id: GUARDIAN_ID,
    });
    expect(db.tables.childModeLocks ?? []).toHaveLength(0);
    expect(db.tables.recordingHandoffs).toHaveLength(0);
    expectNoChildMedia();

    await acceptNotice(call, "nearby");
    await expect(
      invoke(recording.confirmHandoff, supervisor(TABLET_SESSION), args),
    ).rejects.toMatchObject({ data: { code: "recording_device_unavailable" } });
    const differentIssuer = db.asAdult(GUARDIAN_ID, {
      issuer: "https://other.synthetic.example",
      sid: PHONE_SESSION,
      storytime_reauthenticated_at: ISSUED_AT,
    });
    await expect(invoke(recording.confirmHandoff, differentIssuer, args)).rejects.toMatchObject({
      data: { code: "recording_device_unavailable" },
    });
    const result = await invoke(recording.confirmHandoff, supervisor(), args);

    expect(result).toMatchObject({ recording: "HANDOFF_CONFIRMED" });
    expect(result).not.toHaveProperty("token");
    expect(result).not.toHaveProperty("childParticipantId");
    expect(db.tables.childModeLocks).toEqual([
      expect.objectContaining({
        callId: call.callId,
        requestId: args.requestId,
        userId: GUARDIAN_ID,
        deviceId: fixture.phoneId,
        handedOffAt: ISSUED_AT,
        revision: 1,
        sessionHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    ]);
    expect(db.storedJson()).not.toContain(PHONE_SESSION);
    await expect(requireAuthenticatedUser(supervisor())).rejects.toMatchObject({
      code: "child_mode_locked",
    });
    const refusal = {
      callId: call.callId,
      expectedCallVersion: call.version + 1,
      expectedAuthorityRevision: call.authorityRevision + 1,
      requestId: RECORDING_REQUEST_IDS.nearbyRefuse,
      noticeVersion: RECORDING_NOTICE_VERSION,
    };
    await expect(invoke(recording.refuse, supervisor(), refusal)).rejects.toMatchObject({
      data: { code: "recording_closed" },
    });
    await expect(
      invoke(recording.refuse, supervisor(), { ...refusal, callId: "unrelated-call" }),
    ).rejects.toMatchObject({ data: { code: "recording_device_unavailable" } });
    await expect(requireAuthenticatedUser(supervisor(TABLET_SESSION))).resolves.toMatchObject({
      _id: GUARDIAN_ID,
    });
    await expect(requireAuthenticatedUser(db.caller)).resolves.toMatchObject({ _id: OWNER_ID });
    expectNoChildMedia();
  });

  it("rolls back the child lock and proof when a later write fails", async () => {
    const { db, invoke } = fixture;
    const call = await verifiedCall();
    await acceptNotice(call, "nearby");
    await acceptNotice(call, "remote");
    const args = verificationArgs(call, RECORDING_REQUEST_IDS.handoff);
    const recentAuthProof = await freshProof(args);
    const before = db.snapshot();
    db.failNextAudit();

    await expect(
      invoke(recording.confirmHandoff, supervisor(), { ...args, recentAuthProof }),
    ).rejects.toThrow("synthetic audit write failure");
    expect(db.snapshot()).toEqual(before);
    await expect(requireAuthenticatedUser(supervisor())).resolves.toMatchObject({
      _id: GUARDIAN_ID,
    });
    expectNoChildMedia();

    await expect(
      invoke(recording.confirmHandoff, supervisor(), { ...args, recentAuthProof }),
    ).resolves.toMatchObject({ recording: "HANDOFF_CONFIRMED" });
    expect(db.tables.recordingHandoffs).toHaveLength(1);
    expect(db.tables.recentAuthReceipts).toHaveLength(1);
    await expect(requireAuthenticatedUser(supervisor())).rejects.toMatchObject({
      code: "child_mode_locked",
    });
  });

  it("recovers a lost response with a fresh proof and does not write the handoff twice", async () => {
    const { db, invoke } = fixture;
    const call = await verifiedCall();
    await acceptNotice(call, "remote");
    await acceptNotice(call, "nearby");
    const args = verificationArgs(call, RECORDING_REQUEST_IDS.handoff);
    const originalProof = await freshProof(args);
    const replacementProof = await freshProof(args);

    const intent = { callId: call.callId, requestId: args.requestId };
    const [committed, reconciled, recovered] = await Promise.all([
      invoke(recording.confirmHandoff, supervisor(), { ...args, recentAuthProof: originalProof }),
      invoke(childMode.reconcileHandoff, supervisor(), intent),
      invoke(recording.confirmHandoff, supervisor(), {
        ...args,
        recentAuthProof: replacementProof,
      }),
    ]);
    expect(reconciled).toMatchObject({ state: "child", callId: call.callId, revision: 1 });
    await expect(invoke(childMode.reconcileHandoff, supervisor(), intent)).resolves.toEqual(
      reconciled,
    );
    expect(recovered).toEqual(committed);
    await expect(
      invoke(recording.confirmHandoff, supervisor(), { ...args, recentAuthProof: originalProof }),
    ).rejects.toMatchObject({ data: { code: "recent_authentication_required" } });
    expect(db.tables.recentAuthReceipts).toHaveLength(2);
    expect(db.tables.recordingHandoffs).toHaveLength(1);
    expect(db.tables.childModeLocks).toHaveLength(1);
    expect(db.tables.handoffClosureIntents).toHaveLength(1);
    expect(
      db.tables.recordingCommandReceipts.filter((row) => row.command === "handoff"),
    ).toHaveLength(1);
    expectNoChildMedia();
  });

  it("fences only the reconciled request when reconciliation commits first", async () => {
    const { db, invoke } = fixture;
    const call = await verifiedCall();
    await acceptNotice(call, "remote");
    await acceptNotice(call, "nearby");
    const args = verificationArgs(call, RECORDING_REQUEST_IDS.handoff);
    const intent = { callId: call.callId, requestId: args.requestId };
    const recentAuthProof = await freshProof(args);

    await expect(invoke(childMode.reconcileHandoff, supervisor(), intent)).resolves.toEqual({
      state: "adult",
    });
    const cancelled = db.snapshot();
    await expect(
      invoke(recording.confirmHandoff, supervisor(), { ...args, recentAuthProof }),
    ).rejects.toMatchObject({ data: { code: "child_mode_handoff_cancelled" } });
    expect(db.snapshot()).toEqual(cancelled);
    expect(db.tables.recordingHandoffs).toHaveLength(0);
    await expect(requireAuthenticatedUser(supervisor())).resolves.toMatchObject({
      _id: GUARDIAN_ID,
    });
    expectNoChildMedia();

    await expect(
      invoke(recording.confirmHandoff, supervisor(), {
        ...args,
        requestId: RECORDING_REQUEST_IDS.handoffRetry,
      }),
    ).resolves.toMatchObject({ recording: "HANDOFF_CONFIRMED" });
    await expect(invoke(childMode.reconcileHandoff, supervisor(), intent)).resolves.toMatchObject({
      state: "child",
      callId: call.callId,
    });
    expect(db.tables.recordingHandoffs).toHaveLength(1);
  });
});
