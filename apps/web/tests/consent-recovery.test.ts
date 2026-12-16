import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "../../../convex/lib/errors";
import { createConsentFixture } from "./fixtures/consentDb";
import {
  FAMILY_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};

type Subject = { familyId: string; profileId?: string };
type BeginArgs = Subject & {
  noticeVersion: string;
  privacyPolicyVersion: string;
  termsVersion: string;
  scopes: string[];
  requestId: string;
};
type Transition = { grantId: string; expectedVersion: number; requestId: string };
type Outcome = Transition & {
  attemptId: string;
  providerId: string;
  outcome: { status: "verified"; evidenceRef: string; expiresAt: number } | { status: "rejected" };
};
type Projection = { grantId: string; status: string; version: number };

const consent = await vi.importActual<{
  begin: Handler<BeginArgs, Projection>;
  withdraw: Handler<Subject & Transition, Projection>;
  applyProviderOutcome: Handler<Outcome, Projection>;
}>("../../../convex/consentOps");

const subject = { familyId: FAMILY_ID, profileId: PROFILE_ID };
const notices = {
  noticeVersion: "notice-1",
  privacyPolicyVersion: "privacy-1",
  termsVersion: "terms-1",
};
const scopes = ["child_session", "chapter_capture", "submitted_turn_processing", "private_replay"];

/** Contract copy the hosted clients render for allowlisted recovery codes. */
const recoveryMessages = {
  recent_authentication_required: "Recent adult verification is required.",
  consent_provider_unavailable: "Parental verification is unavailable right now.",
  consent_notice_stale: "The consent notices have changed. Review and accept the current notices.",
} as const;
type RecoveryCode = keyof typeof recoveryMessages;

function setup() {
  const fixture = createConsentFixture({
    consentGrants: [],
    consentCommandReceipts: [],
    consentAuthorityLosses: [],
    noticeAcceptances: [],
  });

  const recentAdult = () => fixture.asAdult(OWNER_ID, { storytime_reauthenticated_at: Date.now() });
  const beginArgs = (requestId: string) => ({ ...subject, ...notices, scopes, requestId });
  const begin = (requestId: string) =>
    fixture.runMutation(() => consent.begin._handler(recentAdult(), beginArgs(requestId)));
  const withdraw = (command: Transition) =>
    fixture.runMutation(() => consent.withdraw._handler(recentAdult(), { ...subject, ...command }));
  const grant = (grantId: string) => {
    const row = fixture.tables.consentGrants.find((item) => item._id === grantId);
    if (!row) throw new Error(`Missing persisted consent grant ${grantId}`);
    return row;
  };

  return { ...fixture, recentAdult, beginArgs, begin, withdraw, grant };
}

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the consent command to fail");
}

function expectSafeRecoveryFailure(error: unknown, code: RecoveryCode) {
  expect(error).toBeInstanceOf(ConvexError);
  expect(error).not.toBeInstanceOf(DomainError);
  const failure = error as ConvexError<{ code: string }> & { code?: string };

  expect(failure.name).toBe("ConvexError");
  expect(failure.data).toStrictEqual({ code });
  expect(Object.keys(failure.data)).toStrictEqual(["code"]);
  expect(JSON.parse(JSON.stringify(failure.data))).toStrictEqual({ code });
  // The hosted serialization carries only the allowlisted code, never the raw domain message.
  expect(JSON.parse(JSON.stringify(failure))).toStrictEqual({
    name: "ConvexError",
    data: { code },
  });
  expect(failure.message).toBe(recoveryMessages[code]);
  // Direct handler callers retain the stable decision code for their existing assertions.
  expect(failure.code).toBe(code);

  const serialized = JSON.stringify(failure);
  expect(serialized).not.toContain(OWNER_ID);
  expect(serialized).not.toContain("subject");
  return failure;
}

describe("public consent recovery boundary", () => {
  beforeEach(() => {
    vi.setSystemTime(ISSUED_AT);
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("VPC_PROVIDER", "mock");
    vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", notices.noticeVersion);
    vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", notices.termsVersion);
    vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", notices.privacyPolicyVersion);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    "recent_authentication_required",
    "consent_provider_unavailable",
    "consent_notice_stale",
  ] as const)("exposes only safe recovery data for a begin denial: %s", async (code) => {
    const db = setup();
    if (code === "consent_notice_stale") {
      vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-2");
    }
    if (code === "consent_provider_unavailable") vi.stubEnv("APP_ENV", "production");
    const actor =
      code === "recent_authentication_required" ? db.asAdult(OWNER_ID) : db.recentAdult();
    const before = db.snapshot();

    const failure = await rejection(() =>
      db.runMutation(() => consent.begin._handler(actor, db.beginArgs(`begin-${code}`))),
    );

    expectSafeRecoveryFailure(failure, code);
    expect(db.snapshot()).toEqual(before);
    expect(db.db.calls.insert).toStrictEqual([]);
  });

  it("translates a withdraw authentication denial without writing", async () => {
    const db = setup();
    const before = db.snapshot();

    const failure = await rejection(() =>
      db.runMutation(() =>
        consent.withdraw._handler(db.asAdult(OWNER_ID), {
          ...subject,
          grantId: "missing-grant",
          expectedVersion: 1,
          requestId: "withdraw-no-reauth",
        }),
      ),
    );

    expectSafeRecoveryFailure(failure, "recent_authentication_required");
    expect(db.snapshot()).toEqual(before);
    expect(db.db.calls.insert).toStrictEqual([]);
  });

  it("keeps internal provider handlers on their existing domain error contract", async () => {
    const db = setup();
    const pending = await db.begin("begin-internal-provider");
    const attemptId = db.grant(pending.grantId).attemptId;
    expect(typeof attemptId).toBe("string");
    const before = db.snapshot();
    vi.stubEnv("APP_ENV", "production");

    const failure = await rejection(() =>
      db.runMutation(() =>
        consent.applyProviderOutcome._handler(db.asAdult(null), {
          grantId: pending.grantId,
          expectedVersion: pending.version,
          requestId: "provider-internal-unavailable",
          attemptId: attemptId as string,
          providerId: "mock",
          outcome: { status: "rejected" },
        }),
      ),
    );

    expect(failure).toBeInstanceOf(DomainError);
    expect(failure).not.toBeInstanceOf(ConvexError);
    expect(failure).toMatchObject({ code: "consent_provider_unavailable" });
    expect((failure as { data?: unknown }).data).toBeUndefined();
    expect(db.snapshot()).toEqual(before);
  });

  it("leaves unknown domain and infrastructure failures unchanged and rolls back", async () => {
    const db = setup();
    const before = db.snapshot();

    const invalid = await rejection(() =>
      db.runMutation(() =>
        consent.begin._handler(db.recentAdult(), db.beginArgs("bad request id")),
      ),
    );

    expect(invalid).toBeInstanceOf(DomainError);
    expect(invalid).not.toBeInstanceOf(ConvexError);
    expect(invalid).toMatchObject({ code: "consent_request_invalid" });
    expect((invalid as { data?: unknown }).data).toBeUndefined();
    expect(db.snapshot()).toEqual(before);

    db.failNextAudit();
    const infrastructure = await rejection(() =>
      db.runMutation(() => consent.begin._handler(db.recentAdult(), db.beginArgs("begin-audit"))),
    );

    expect(infrastructure).toBeInstanceOf(Error);
    expect(infrastructure).not.toBeInstanceOf(DomainError);
    expect(infrastructure).not.toBeInstanceOf(ConvexError);
    expect((infrastructure as Error).message).toBe("synthetic audit write failure");
    expect(db.snapshot()).toEqual(before);
  });

  it("keeps a non-allowlisted withdraw decision on the domain error contract", async () => {
    const db = setup();
    const pending = await db.begin("begin-withdraw-stale");
    const before = db.snapshot();

    const failure = await rejection(() =>
      db.withdraw({
        grantId: pending.grantId,
        expectedVersion: pending.version - 1,
        requestId: "withdraw-stale",
      }),
    );

    expect(failure).toBeInstanceOf(DomainError);
    expect(failure).not.toBeInstanceOf(ConvexError);
    expect(failure).toMatchObject({ code: "stale" });
    expect((failure as { data?: unknown }).data).toBeUndefined();
    expect(db.snapshot()).toEqual(before);
  });

  it("returns unchanged projections for successful begin and withdraw", async () => {
    const db = setup();
    const pending = await db.begin("begin-success");
    expect(pending).toMatchObject({ status: "PENDING", authority: { allowed: false } });
    const attemptId = db.grant(pending.grantId).attemptId;
    expect(typeof attemptId).toBe("string");

    const verified = await db.runMutation(() =>
      consent.applyProviderOutcome._handler(db.asAdult(null), {
        grantId: pending.grantId,
        expectedVersion: pending.version,
        requestId: "provider-success",
        attemptId: attemptId as string,
        providerId: "mock",
        outcome: {
          status: "verified",
          evidenceRef: "synthetic-private-provider-evidence",
          expiresAt: ISSUED_AT + 60_000,
        },
      }),
    );
    expect(verified).toMatchObject({ status: "VERIFIED", authority: { allowed: true } });

    const withdrawn = await db.withdraw({
      grantId: pending.grantId,
      expectedVersion: verified.version,
      requestId: "withdraw-success",
    });

    expect(withdrawn).toMatchObject({ status: "REVOKED", authority: { allowed: false } });
    expect(db.grant(pending.grantId)).toMatchObject({
      status: "REVOKED",
      version: verified.version + 1,
    });
  });
});
