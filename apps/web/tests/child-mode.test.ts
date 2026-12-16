import { issueRecentAuthProof, type ChildModeState } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, identityFor, ISSUED_AT } from "./fixtures/invitationDb";
import { request, setupRecordingTest } from "./fixtures/recordingDb";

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
type Handoff = { callId: string; requestId: string; deviceId: string; handedOffAt: number };
type ReturnPayload = { lockId: string; expectedRevision: number; requestId: string };
type Handler<Args, Result = unknown> = { _handler: (ctx: Context, args: Args) => Promise<Result> };

const childMode = await vi.importActual<{
  state: Handler<Record<string, never>, ChildModeState>;
  call: Handler<{ callId: string }>;
  returnToAdult: Handler<ReturnPayload & { recentAuthProof: string }>;
}>("../../../convex/childMode");
const families = await vi.importActual<{
  listMine: Handler<Record<string, never>>;
  createMine: Handler<{ creationRequestId: string }>;
}>("../../../convex/families");
const { commitChildModeHandoff, requireChapterActingDevice } = await vi.importActual<{
  commitChildModeHandoff: (ctx: Context, args: Handoff) => Promise<unknown>;
  requireChapterActingDevice: (
    ctx: Context,
    environment: "test",
    callId: string,
  ) => Promise<unknown>;
}>("../../../convex/lib/childMode");

const issuer = "https://synthetic.example";
const key = "synthetic-return-auth-key-at-least-32-bytes";
let fixture: Fixture;
let handoff: Handoff;

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  const { callId } = await fixture.claim();
  await fixture.db.db.patch(callId, { status: "HANDOFF_CONFIRMED" });
  handoff = { callId, requestId: request(120), deviceId: fixture.phoneId, handedOffAt: ISSUED_AT };
  await fixture.db.runMutation(() => commitChildModeHandoff(fixture.db.recipient, handoff));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function currentLock() {
  const state = await fixture.invoke(childMode.state, fixture.db.recipient, {});
  if (state.state !== "child") throw new Error("Expected a persisted child mode lock");
  return state;
}

async function proof(payload: ReturnPayload, sid = PHONE_SESSION, firstFactorAge = 0) {
  const iat = Math.floor(Date.now() / 1000);
  const signed = await issueRecentAuthProof({
    key,
    identity: { issuer, subject: identityFor(GUARDIAN_ID).subject, sid },
    environment: "test",
    action: "childMode:returnToAdult",
    payload,
    claims: { fva: [firstFactorAge, -1], iat, exp: iat + 120 },
    nowMs: Date.now(),
  });
  if (!signed) throw new Error("Expected a synthetic adult-return proof");
  return signed;
}

describe("handed-off session authorization", () => {
  it("guards adult reads and writes while other sessions of the same adult and the caller remain adults", async () => {
    const { db, invoke } = fixture;
    const tablet = db.bind(GUARDIAN_ID, TABLET_SESSION);
    await expect(invoke(families.listMine, db.recipient, {})).rejects.toMatchObject({
      code: "child_mode_locked",
    });
    await expect(
      invoke(families.createMine, db.recipient, { creationRequestId: request(121) }),
    ).rejects.toMatchObject({ code: "child_mode_locked" });
    await expect(
      invoke(families.listMine, db.asAdult(GUARDIAN_ID, { issuer }), {}),
    ).rejects.toMatchObject({
      code: "child_mode_session_unavailable",
    });
    await expect(invoke(families.listMine, tablet, {})).resolves.toEqual([]);
    await expect(invoke(families.listMine, db.caller, {})).resolves.toHaveLength(1);
    await expect(invoke(childMode.state, tablet, {})).resolves.toEqual({ state: "adult" });
    await expect(
      invoke(childMode.state, db.bind("unregistered-adult", "sess_New"), {}),
    ).resolves.toEqual({
      state: "adult",
    });
    await expect(currentLock()).resolves.toMatchObject({
      callId: handoff.callId,
      canReturn: false,
    });
  });

  it("provides only the locked call to the handed-off session", async () => {
    const { db, invoke } = fixture;
    const tablet = db.bind(GUARDIAN_ID, TABLET_SESSION);
    await expect(invoke(childMode.call, db.recipient, { callId: handoff.callId })).resolves.toEqual(
      {
        status: "HANDOFF_CONFIRMED",
      },
    );
    await expect(invoke(childMode.call, tablet, { callId: handoff.callId })).rejects.toMatchObject({
      data: { code: "child_mode_unavailable" },
    });
    await expect(
      requireChapterActingDevice(db.recipient, "test", handoff.callId),
    ).resolves.toMatchObject({
      device: { _id: fixture.phoneId },
    });
    await expect(
      requireChapterActingDevice(db.recipient, "test", "other-call"),
    ).rejects.toMatchObject({
      data: { code: "call_device_unavailable" },
    });
  });

  it("retains the lock until verified teardown and an exact, fresh, single-use proof", async () => {
    const { db, invoke } = fixture;
    const tablet = db.bind(GUARDIAN_ID, TABLET_SESSION);
    const { lockId, revision } = await currentLock();
    const payload = { lockId, expectedRevision: revision, requestId: request(122) };
    vi.setSystemTime(handoff.handedOffAt + 120_000);
    const recentAuthProof = await proof(payload);
    const command = { ...payload, recentAuthProof };

    await expect(invoke(childMode.returnToAdult, db.recipient, command)).rejects.toMatchObject({
      data: { code: "child_mode_return_not_ready" },
    });
    await db.db.patch(lockId, { terminalAt: Date.now() });
    await db.db.delete(handoff.callId);
    await expect(currentLock()).resolves.toMatchObject({ canReturn: true });
    await expect(invoke(childMode.returnToAdult, tablet, command)).rejects.toMatchObject({
      data: { code: "child_mode_return_stale" },
    });
    await expect(
      invoke(childMode.returnToAdult, db.recipient, { ...command, expectedRevision: revision + 1 }),
    ).rejects.toMatchObject({ data: { code: "child_mode_return_stale" } });
    const wrongProofs = [
      await proof(payload, TABLET_SESSION),
      await proof(payload, PHONE_SESSION, 1),
      await proof({ ...payload, requestId: request(123) }),
      "",
    ];
    for (const invalidProof of wrongProofs) {
      await expect(
        invoke(childMode.returnToAdult, db.recipient, {
          ...payload,
          recentAuthProof: invalidProof,
        }),
      ).rejects.toMatchObject({ data: { code: "recent_authentication_required" } });
    }
    expect(db.tables.recentAuthReceipts ?? []).toHaveLength(0);

    const failedRelease = vi
      .spyOn(db.db, "patch")
      .mockRejectedValueOnce(new Error("release write failed"));
    await expect(invoke(childMode.returnToAdult, db.recipient, command)).rejects.toThrow(
      "release write failed",
    );
    failedRelease.mockRestore();
    expect(db.tables.recentAuthReceipts ?? []).toHaveLength(0);
    expect(await currentLock()).toMatchObject({ lockId });

    const [first, retry] = await Promise.allSettled([
      invoke(childMode.returnToAdult, db.recipient, command),
      invoke(childMode.returnToAdult, db.recipient, command),
    ]);
    expect(first).toEqual({ status: "fulfilled", value: { state: "adult" } });
    expect(retry).toMatchObject({
      status: "rejected",
      reason: { data: { code: "child_mode_return_stale" } },
    });
    await expect(invoke(childMode.state, db.recipient, {})).resolves.toEqual({ state: "adult" });
    await expect(invoke(families.listMine, db.recipient, {})).resolves.toEqual([]);
    await expect(invoke(childMode.returnToAdult, db.recipient, command)).rejects.toMatchObject({
      data: { code: "child_mode_return_stale" },
    });
    expect(db.tables.recentAuthReceipts).toHaveLength(1);
  });
});
