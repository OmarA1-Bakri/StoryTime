import { afterEach, expect, it, vi } from "vitest";
import { PHONE_SESSION } from "./fixtures/callDb";
import {
  createInvitationFixture,
  DISABLED_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  lobby,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    action: convex.actionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

type Removal = { state: "pending"; cursor: "" } | { state: "verified" } | { state: "blocked" };
type Scope = { userId: string; environment: "test" };
const { removeAccountSafetyAlertPage } = await vi.importActual<{
  removeAccountSafetyAlertPage: (
    ctx: TestContext,
    job: Scope,
    timestamp: number,
    cursor: string | null,
  ) => Promise<Removal>;
}>("../../../convex/lib/accountSafetyAlertCleanup");

const scope: Scope = { userId: DISABLED_ID, environment: "test" };
const pending = { state: "pending", cursor: "" };
const verified = { state: "verified" };
const blocked = { state: "blocked" };

function call(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    schemaVersion: 1,
    chapterId: "shared-chapter",
    callerAdultId: DISABLED_ID,
    recipientAdultId: OTHER_ID,
    environment: "test",
    open: false,
    status: "ENDED",
    version: 7,
    authorityRevision: 4,
    childSafetyRequested: true,
    callerSafetyAlertPending: true,
    recipientSafetyAlertPending: true,
    ...overrides,
  };
}

function incoming(id: string, overrides: Partial<Row> = {}) {
  return call(id, { callerAdultId: OTHER_ID, recipientAdultId: DISABLED_ID, ...overrides });
}

function setup(calls: Row[]) {
  const fixture = createInvitationFixture({
    callSessions: calls,
    chapters: [{ _id: "shared-chapter" }],
    auditLogs: [{ _id: "shared-audit" }],
    callCommandReceipts: [{ _id: "shared-receipt", callId: calls[0]?._id }],
  });
  const ctx = fixture.asAdult(null);
  return {
    ...fixture,
    remove: (cursor: string | null = null) =>
      fixture.runMutation(() => removeAccountSafetyAlertPage(ctx, scope, ISSUED_AT, cursor)),
  };
}

it("clears only the flags owned by the departing adult and patches a dual-role row once", async () => {
  const outgoing = call("outgoing");
  const received = incoming("received", { status: "CANCELLED" });
  const dual = call("dual", { recipientAdultId: DISABLED_ID });
  const otherEnvironment = call("development", { environment: "development" });
  const unrelated = call("unrelated", { callerAdultId: OTHER_ID });
  const alreadyCleared = call("cleared", { callerSafetyAlertPending: undefined });
  const fixture = setup([outgoing, received, dual, otherEnvironment, unrelated, alreadyCleared]);
  const expected = fixture.snapshot();
  delete expected.callSessions[0].callerSafetyAlertPending;
  delete expected.callSessions[1].recipientSafetyAlertPending;
  delete expected.callSessions[2].callerSafetyAlertPending;
  delete expected.callSessions[2].recipientSafetyAlertPending;

  expect(await fixture.remove()).toEqual(verified);
  expect(fixture.snapshot()).toStrictEqual(expected);
  expect(fixture.db.calls.patch).toHaveLength(3);
  expect(fixture.db.calls.patch).toEqual(
    expect.arrayContaining([
      { id: outgoing._id, value: { callerSafetyAlertPending: undefined } },
      { id: received._id, value: { recipientSafetyAlertPending: undefined } },
      {
        id: dual._id,
        value: { callerSafetyAlertPending: undefined, recipientSafetyAlertPending: undefined },
      },
    ]),
  );
  expect(fixture.db.calls.insert).toEqual([]);
  expect(fixture.db.calls.delete).toEqual([]);
  expect(fixture.db.calls.replace).toEqual([]);
  expect(await fixture.remove("")).toEqual(verified);
  expect(fixture.db.calls.patch).toHaveLength(3);
});

it("drains both bounded heads and restarts after a committed page loses its continuation", async () => {
  const quantity = 37;
  const fixture = setup([
    ...Array.from({ length: quantity }, (_, index) => call(`outgoing-${index}`)),
    ...Array.from({ length: quantity }, (_, index) => incoming(`incoming-${index}`)),
  ]);
  const expected = fixture.snapshot();
  for (const row of expected.callSessions) {
    if (row.callerAdultId === scope.userId) delete row.callerSafetyAlertPending;
    if (row.recipientAdultId === scope.userId) delete row.recipientSafetyAlertPending;
  }
  expect(await fixture.remove()).toEqual(pending);
  expect(fixture.db.calls.patch.length).toBeGreaterThan(0);
  expect(fixture.db.calls.patch.length).toBeLessThan(quantity * 2);
  const firstPage = new Set(fixture.db.calls.patch.map(({ id }) => id));

  // Reload only persisted rows, as a fresh worker would after losing the response.
  const restarted = setup(fixture.snapshot().callSessions);
  let result = await restarted.remove();
  for (let attempt = 0; attempt < quantity * 2 && result.state === "pending"; attempt++) {
    expect(result).toEqual(pending);
    result = await restarted.remove(result.cursor);
  }
  expect(result).toEqual(verified);
  expect(restarted.tables.callSessions).toStrictEqual(expected.callSessions);
  expect(restarted.db.calls.patch).toHaveLength(quantity * 2 - firstPage.size);
  expect(restarted.db.calls.patch.every(({ id }) => !firstPage.has(id))).toBe(true);
  expect(await restarted.remove("")).toEqual(verified);
  expect(restarted.db.calls.patch).toHaveLength(quantity * 2 - firstPage.size);
});

it.each([
  ["open terminal call", { open: true }],
  ["closed active call", { status: "ACTIVE" }],
  ["closed ending call", { status: "ENDING" }],
  ["unknown call status", { status: "unexpected" }],
  ["missing safety evidence", { childSafetyRequested: undefined }],
  ["invalid safety evidence", { childSafetyRequested: "true" }],
  ["unsupported call schema", { schemaVersion: 2 }],
] as const)("blocks a batch containing an %s before writing either role", async (_, overrides) => {
  const fixture = setup([
    call("valid-caller"),
    incoming("valid-recipient"),
    incoming("bad", overrides),
  ]);
  const before = fixture.snapshot();
  expect(await fixture.remove()).toEqual(blocked);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
});

it.each([
  { recipientAdultId: OTHER_ID },
  { environment: "development" },
  { recipientSafetyAlertPending: undefined },
] as const)(
  "fails closed if an index returns an incorrectly scoped row (%j)",
  async (overrides) => {
    const unexpected = incoming("unexpected", overrides);
    const fixture = setup([call("valid-caller"), unexpected]);
    const query = fixture.db.query;
    // Fault injection simulates a row returned under an incorrect role index binding.
    const spy = vi.spyOn(fixture.db, "query").mockImplementation((table) => {
      const result = query(table);
      return {
        ...result,
        withIndex(index, build) {
          const indexed = result.withIndex(index, build) as ReturnType<typeof query>;
          return index === "by_recipient_safety_alert"
            ? { ...indexed, take: async () => [unexpected] }
            : indexed;
        },
      };
    });
    try {
      const before = fixture.snapshot();
      expect(await fixture.remove()).toEqual(blocked);
      expect(fixture.snapshot()).toStrictEqual(before);
      expect(fixture.db.calls.patch).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  },
);

it("verifies empty heads and rejects an opaque cursor without making changes", async () => {
  const fixture = setup([call("valid")]);
  const before = fixture.snapshot();
  expect(await fixture.remove("opaque-cursor")).toEqual(blocked);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
  const empty = setup([]);
  expect(await empty.remove(null)).toEqual(verified);
  expect(await empty.remove("")).toEqual(verified);
  expect(empty.db.calls.patch).toEqual([]);
});

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type Verification = ReturnType<typeof verificationArgs>;
type Safety = {
  callId: string;
  lockId: string;
  expectedRevision: number;
  requestId: string;
  action: "help" | "stop";
};
const handoff = await vi.importActual<{
  accept: Handler<Omit<Verification, "callerConfirmed"> & { noticeVersion: string }>;
  confirmHandoff: Handler<Verification, { callId: string; version: number }>;
}>("../../../convex/recordingOps");
const childMode = await vi.importActual<{
  requestSafetyStop: Handler<Safety>;
  stop: Handler<{ callId: string }>;
}>("../../../convex/childMode");
const recording = await vi.importActual<{
  command: Handler<
    Omit<Verification, "callerConfirmed"> & {
      command: "help" | "stop";
      expectedBoundaryVersion: number;
      participantSid: string;
    }
  >;
}>("../../../convex/chapterRecording");
const inbox = await vi.importActual<{
  pendingSafetyAlerts: Handler<Record<string, never>>;
}>("../../../convex/callInbox");

it("preserves the other adult's alert when delayed safety and recording commands reach a closed call", async () => {
  const issuer = "https://synthetic.example";
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Synthetic suite has no network")));
  const { db, internal, invoke, claim, join } = await setupRecordingTest();
  const joined = await join(await claim());
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer,
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const verifiedLobby = await invoke(lobby.verify, nearby, verificationArgs(joined, request(701)));
  const verify = verificationArgs(verifiedLobby, request(702));
  const notice = {
    callId: verify.callId,
    expectedCallVersion: verify.expectedCallVersion,
    expectedAuthorityRevision: verify.expectedAuthorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await invoke(handoff.accept, db.caller, { ...notice, requestId: request(703) });
  await invoke(handoff.accept, nearby, { ...notice, requestId: request(704) });
  const { callId, version } = await invoke(handoff.confirmHandoff, nearby, verify);
  const activeCall = await db.db.get(callId);
  const safety: Safety = {
    callId,
    lockId: db.tables.childModeLocks[0]._id,
    expectedRevision: 1,
    requestId: request(705),
    action: "help",
  };

  await expect(invoke(childMode.requestSafetyStop, db.recipient, safety)).resolves.toEqual({
    ok: true,
  });
  expect(await db.db.get(callId)).toMatchObject({
    open: false,
    status: "CANCELLED",
    callerSafetyAlertPending: true,
    recipientSafetyAlertPending: true,
  });
  await expect(
    db.runMutation(() =>
      removeAccountSafetyAlertPage(internal, { ...scope, userId: GUARDIAN_ID }, ISSUED_AT, null),
    ),
  ).resolves.toEqual(verified);
  const afterCleanup = db.snapshot();
  expect(await db.db.get(callId)).not.toHaveProperty("recipientSafetyAlertPending");

  vi.setSystemTime(ISSUED_AT + 1_000);
  for (const args of [safety, { ...safety, requestId: request(706), action: "stop" } as const]) {
    await expect(invoke(childMode.requestSafetyStop, db.recipient, args)).resolves.toEqual({
      ok: true,
    });
  }
  await expect(invoke(childMode.stop, db.recipient, { callId })).resolves.toEqual({ ok: true });
  await expect(
    invoke(recording.command, db.recipient, {
      callId,
      command: "help",
      expectedCallVersion: version,
      expectedAuthorityRevision: Number(activeCall?.authorityRevision),
      expectedBoundaryVersion: 1,
      participantSid: "PA_synthetic_child",
      requestId: request(707),
    }),
  ).resolves.toBeNull();
  expect(db.snapshot()).toStrictEqual(afterCleanup);
  await expect(invoke(inbox.pendingSafetyAlerts, db.caller, {})).resolves.toEqual([
    { callId, childSafetyRequested: true },
  ]);
});
