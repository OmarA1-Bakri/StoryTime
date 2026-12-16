import { issueRecentAuthProof, type ChildModeReturnPayload } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConsentFixture } from "./fixtures/consentDb";
import { identityFor, ISSUED_AT, OWNER_ID, type TestContext } from "./fixtures/invitationDb";

const { requireRecentAuthentication } = await vi.importActual<{
  requireRecentAuthentication: (
    ctx: TestContext,
    timestamp: number,
    command: {
      action: "childMode:returnToAdult";
      payload: ChildModeReturnPayload;
      proof: string | undefined;
      factorVerifiedAfterMs?: number;
    },
  ) => Promise<void>;
}>("../../../convex/lib/recentAuth");

const action = "childMode:returnToAdult";
const issuer = "https://synthetic.example";
const key = "synthetic-child-mode-consumption-key";
const sid = "sess_syntheticReturn";
const payload = { lockId: "synthetic-lock", expectedRevision: 3, requestId: "synthetic-return" };
const factorLowerBoundMs = ISSUED_AT - 60_000;
const handoffAt = factorLowerBoundMs - 1;

async function issueProof(tokenIssuedAt = ISSUED_AT) {
  const proof = await issueRecentAuthProof({
    key,
    identity: { issuer, sid, subject: identityFor(OWNER_ID).subject },
    environment: "test",
    action,
    payload,
    nowMs: ISSUED_AT,
    claims: { fva: [0, -1], iat: tokenIssuedAt / 1000, exp: ISSUED_AT / 1000 + 120 },
  });
  if (!proof) throw new Error("Synthetic adult return proof issuance failed");
  return proof;
}

function setup() {
  const db = createConsentFixture({ recentAuthReceipts: [] });
  const ctx = db.asAdult(OWNER_ID, { issuer, sid, storytime_reauthenticated_at: ISSUED_AT });
  const consume = (
    proof: string | undefined,
    overrides: { factorVerifiedAfterMs?: number; payload?: ChildModeReturnPayload } = {
      factorVerifiedAfterMs: handoffAt,
    },
    context = ctx,
  ) => requireRecentAuthentication(context, ISSUED_AT, { action, payload, proof, ...overrides });
  return { ...db, consume };
}

function expectDenied(promise: Promise<unknown>) {
  return expect(promise).rejects.toMatchObject({
    code: "recent_authentication_required",
  });
}

describe("adult return proof consumption", () => {
  beforeEach(() => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
    vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("rejects a trusted recent-auth claim without a return proof", async () => {
    const db = setup();
    await expectDenied(db.runMutation(() => db.consume(undefined)));
    expect(db.tables.recentAuthReceipts).toEqual([]);
  });

  it.each([
    ["missing", {}],
    ["non-integral", { factorVerifiedAfterMs: handoffAt + 0.5 }],
    ["equal to the factor lower bound", { factorVerifiedAfterMs: factorLowerBoundMs }],
    ["within the factor's rounding interval", { factorVerifiedAfterMs: factorLowerBoundMs + 1 }],
  ])("denies when the handoff time is %s", async (_case, handoff) => {
    const db = setup();
    const proof = await issueProof();
    await expectDenied(db.runMutation(() => db.consume(proof, handoff)));
    expect(db.tables.recentAuthReceipts).toEqual([]);
  });

  it("denies a newly issued proof backed by a token issued before handoff", async () => {
    const db = setup();
    const proof = await issueProof(ISSUED_AT - 120_000);
    await expectDenied(db.runMutation(() => db.consume(proof)));
    expect(db.tables.recentAuthReceipts).toEqual([]);
  });

  it("denies a proof for an earlier revision or a different session without consuming it", async () => {
    const db = setup();
    const proof = await issueProof();
    await expectDenied(
      db.runMutation(() =>
        db.consume(proof, {
          factorVerifiedAfterMs: handoffAt,
          payload: { ...payload, expectedRevision: payload.expectedRevision + 1 },
        }),
      ),
    );
    const otherSession = db.asAdult(OWNER_ID, { issuer, sid: "sess_otherReturn" });
    await expectDenied(db.runMutation(() => db.consume(proof, undefined, otherSession)));
    expect(db.tables.recentAuthReceipts).toEqual([]);
    await expect(db.runMutation(() => db.consume(proof))).resolves.toBeUndefined();
  });

  it("rolls back the receipt with a failed transaction and consumes a retry only once", async () => {
    const db = setup();
    const proof = await issueProof();
    const before = db.snapshot();
    await expect(
      db.runMutation(async () => {
        await db.consume(proof);
        throw new Error("synthetic return write failure");
      }),
    ).rejects.toThrow("synthetic return write failure");
    expect(db.snapshot()).toEqual(before);

    await expect(db.runMutation(() => db.consume(proof))).resolves.toBeUndefined();
    const committed = db.snapshot();
    await expectDenied(db.runMutation(() => db.consume(proof)));
    expect(db.snapshot()).toEqual(committed);

    const [receipt] = db.tables.recentAuthReceipts;
    expect(db.tables.recentAuthReceipts).toHaveLength(1);
    expect(receipt.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(db.storedJson()).not.toContain(proof);
  });
});
