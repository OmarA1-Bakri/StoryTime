import { createHash } from "node:crypto";
import { issueRecentAuthProof } from "../../../packages/validators/src/recentAuth";
import type {
  ChildModeReturnPayload,
  ChildModeState,
} from "../../../packages/validators/src/childMode";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createInvitationFixture, GUARDIAN_ID, ISSUED_AT, user } from "./fixtures/invitationDb";
import type { Row, TestContext } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Handler<Args, Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type EmptyArgs = Record<string, never>;
const { ensureCurrentAdult, getCurrent, getByEmail, upsertMockAdult } = await vi.importActual<{
  ensureCurrentAdult: Handler<EmptyArgs, string>;
  getCurrent: Handler<EmptyArgs, Row | null>;
  getByEmail: Handler<{ email: string }, Row | null>;
  upsertMockAdult: Handler<{ email: string; displayName?: string }, string>;
}>("../../../convex/users");
const { state, returnToAdult } = await vi.importActual<{
  state: Handler<EmptyArgs, ChildModeState>;
  returnToAdult: Handler<ChildModeReturnPayload & { recentAuthProof: string }, ChildModeState>;
}>("../../../convex/childMode");

const issuer = "https://synthetic.example";
const phoneSession = "sess_SyntheticPhone";
const tabletSession = "sess_SyntheticTablet";
const email = "adult@example.test";
const updatedClaims = { name: "  Updated   Adult  ", email: "  UPDATED@example.test  " };

function fixture() {
  return createInvitationFixture({
    users: [{ ...user(GUARDIAN_ID), email, displayName: "Original Adult" }],
    childModeLocks: [
      {
        _id: "synthetic-child-lock",
        environment: "test",
        userId: GUARDIAN_ID,
        sessionHash: createHash("sha256")
          .update(JSON.stringify([issuer, phoneSession]))
          .digest("hex"),
        callId: "synthetic-call",
        deviceId: "synthetic-device",
        requestId: "00000000-0000-4000-8000-000000000001",
        handedOffAt: ISSUED_AT,
        revision: 1,
      },
    ],
  });
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("hides adult identity and refuses account updates in the handed-off session", async () => {
  const { asAdult, db, snapshot } = fixture();
  const locked = asAdult(GUARDIAN_ID, { issuer, sid: phoneSession, ...updatedClaims });
  const before = snapshot();

  await expect(getCurrent._handler(locked, {})).resolves.toBeNull();
  await expect(ensureCurrentAdult._handler(locked, {})).rejects.toMatchObject({
    code: "child_mode_locked",
  });
  expect(db.calls.patch).toEqual([]);
  expect(db.calls.insert).toEqual([]);
  expect(snapshot()).toEqual(before);
});

it("preserves existing account bootstrap in another session belonging to the same adult", async () => {
  const { asAdult } = fixture();
  const otherSession = asAdult(GUARDIAN_ID, { issuer, sid: tabletSession, ...updatedClaims });

  await expect(getCurrent._handler(otherSession, {})).resolves.toMatchObject({
    _id: GUARDIAN_ID,
    email,
  });
  await expect(ensureCurrentAdult._handler(otherSession, {})).resolves.toBe(GUARDIAN_ID);
  await expect(getCurrent._handler(otherSession, {})).resolves.toMatchObject({
    _id: GUARDIAN_ID,
    email: "updated@example.test",
    displayName: "Updated Adult",
  });
});

it("still creates a new adult for a valid unlocked session", async () => {
  const { asAdult, tables } = fixture();
  const newcomer = asAdult("new-adult", { issuer, sid: "sess_SyntheticNew", ...updatedClaims });

  await expect(getCurrent._handler(newcomer, {})).resolves.toBeNull();
  const id = await ensureCurrentAdult._handler(newcomer, {});
  await expect(ensureCurrentAdult._handler(newcomer, {})).resolves.toBe(id);
  await expect(getCurrent._handler(newcomer, {})).resolves.toMatchObject({
    _id: id,
    authProvider: "clerk",
    role: "adult",
    email: "updated@example.test",
  });
  expect(tables.users).toHaveLength(2);
});

it("fails closed when an adult with an active lock has no usable session claim", async () => {
  const { asAdult, db } = fixture();
  const unresolved = asAdult(GUARDIAN_ID, { issuer });

  await expect(getCurrent._handler(unresolved, {})).rejects.toMatchObject({
    code: "child_mode_session_unavailable",
  });
  await expect(ensureCurrentAdult._handler(unresolved, {})).rejects.toMatchObject({
    code: "child_mode_session_unavailable",
  });
  expect(db.calls.patch).toEqual([]);
  expect(db.calls.insert).toEqual([]);
});

it("preserves the signed-out account bootstrap contract", async () => {
  const { asAdult } = fixture();
  const signedOut = asAdult(null);

  await expect(getCurrent._handler(signedOut, {})).resolves.toBeNull();
  await expect(ensureCurrentAdult._handler(signedOut, {})).rejects.toThrow(
    "authentication_required",
  );
});

it("keeps child state reachable and restores bootstrap only after verified return", async () => {
  const { asAdult, db, runMutation } = fixture();
  const locked = asAdult(GUARDIAN_ID, { issuer, sid: phoneSession });
  const timestamp = ISSUED_AT + 120_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(timestamp);
  const key = "synthetic-bootstrap-return-key-at-least-32-bytes";
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  await expect(state._handler(locked, {})).resolves.toEqual({
    state: "child",
    lockId: "synthetic-child-lock",
    revision: 1,
    callId: "synthetic-call",
    canReturn: false,
  });

  await db.patch("synthetic-child-lock", { terminalAt: timestamp });
  await expect(state._handler(locked, {})).resolves.toMatchObject({ canReturn: true });
  await expect(getCurrent._handler(locked, {})).resolves.toBeNull();
  await expect(ensureCurrentAdult._handler(locked, {})).rejects.toMatchObject({
    code: "child_mode_locked",
  });
  const payload = {
    lockId: "synthetic-child-lock",
    expectedRevision: 1,
    requestId: "00000000-0000-4000-8000-000000000002",
  };
  const iat = timestamp / 1_000;
  const recentAuthProof = await issueRecentAuthProof({
    key,
    identity: { issuer, subject: `${GUARDIAN_ID}-subject`, sid: phoneSession },
    environment: "test",
    action: "childMode:returnToAdult",
    payload,
    claims: { fva: [0, -1], iat, exp: iat + 120 },
    nowMs: timestamp,
  });
  if (!recentAuthProof) throw new Error("Expected a synthetic adult-return proof");

  await expect(
    runMutation(() => returnToAdult._handler(locked, { ...payload, recentAuthProof })),
  ).resolves.toEqual({ state: "adult" });
  await expect(getCurrent._handler(locked, {})).resolves.toMatchObject({ _id: GUARDIAN_ID });
  await expect(ensureCurrentAdult._handler(locked, {})).resolves.toBe(GUARDIAN_ID);
});

it("keeps non-production email tools scoped to synthetic accounts", async () => {
  const { asAdult, db } = fixture();
  const signedOut = asAdult(null);
  const mockEmail = "mock-adult@example.test";

  await expect(getByEmail._handler(signedOut, { email })).resolves.toBeNull();
  await expect(upsertMockAdult._handler(signedOut, { email })).rejects.toThrow("mock_email_in_use");
  expect(db.calls.patch).toEqual([]);
  const id = await upsertMockAdult._handler(signedOut, { email: mockEmail });
  await expect(
    upsertMockAdult._handler(signedOut, { email: mockEmail, displayName: "Fixture Update" }),
  ).resolves.toBe(id);
  await expect(getByEmail._handler(signedOut, { email: mockEmail })).resolves.toMatchObject({
    _id: id,
    authProvider: "mock",
    displayName: "Fixture Update",
  });
  const locked = asAdult(GUARDIAN_ID, { issuer, sid: phoneSession });
  await expect(getByEmail._handler(locked, { email: mockEmail })).rejects.toMatchObject({
    code: "child_mode_locked",
  });
  await expect(upsertMockAdult._handler(locked, { email: mockEmail })).rejects.toMatchObject({
    code: "child_mode_locked",
  });
  expect(db.calls.patch).toEqual([expect.objectContaining({ id })]);
  expect(db.calls.insert).toHaveLength(1);
});

it("refuses ambiguous email matches without patching an account", async () => {
  const { asAdult, db, tables } = fixture();
  tables.users.push({ ...user("synthetic-collision"), email, authProvider: "mock" });
  const signedOut = asAdult(null);

  await expect(getByEmail._handler(signedOut, { email })).rejects.toThrow();
  await expect(upsertMockAdult._handler(signedOut, { email })).rejects.toThrow();
  expect(db.calls.patch).toEqual([]);
  expect(db.calls.insert).toEqual([]);
});

it("treats a mock-provider row with an auth subject as a bound account", async () => {
  const { asAdult, db, tables } = fixture();
  tables.users[0].authProvider = "mock";
  const signedOut = asAdult(null);

  await expect(getByEmail._handler(signedOut, { email })).resolves.toBeNull();
  await expect(upsertMockAdult._handler(signedOut, { email })).rejects.toThrow("mock_email_in_use");
  expect(db.calls.patch).toEqual([]);
  expect(db.calls.insert).toEqual([]);
});

it.each(["production", undefined])(
  "rejects both synthetic account tools with APP_ENV=%s",
  async (environment) => {
    const { asAdult, db } = fixture();
    vi.stubEnv("APP_ENV", environment);
    const signedOut = asAdult(null);

    await expect(getByEmail._handler(signedOut, { email })).rejects.toThrow(
      "email_lookup_disabled",
    );
    await expect(upsertMockAdult._handler(signedOut, { email })).rejects.toThrow(
      "mock_identity_disabled",
    );
    expect(db.calls.patch).toEqual([]);
    expect(db.calls.insert).toEqual([]);
  },
);
