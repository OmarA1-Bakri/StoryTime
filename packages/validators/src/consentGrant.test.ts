import { describe, expect, it } from "vitest";
import {
  decideConsentGrantTransition,
  evaluateConsentAuthority,
  validateConsentGrantSuccessor,
  type ConsentGrant,
  type ConsentGrantTransitionInput,
} from "./consentGrant";

const subject = { familyId: "family-1", childProfileId: "child-1" };
const configuration = {
  noticeVersion: "notice-1",
  termsVersion: "terms-1",
  jurisdictionConfigVersion: "jurisdiction-1",
  scopeVersion: "scope-1",
  provider: { mode: "live" as const, providerId: "provider-1", method: "method-1" },
};
const scopes = ["child_session", "chapter_capture"] as const;
const policy = { ...configuration, environment: "production" as const, allowedScopes: [...scopes] };
const context = { ...subject, policy, requiredScopes: [...scopes], now: 40 };
const initial = {
  ...subject,
  schemaVersion: 1,
  grantId: "grant-1",
  guardianAdultId: "guardian-1",
  status: "NOT_STARTED",
  version: 1,
  updatedAt: 10,
} as const satisfies ConsentGrant;
const pending = {
  ...initial,
  status: "PENDING",
  version: 2,
  updatedAt: 20,
  configuration,
  scopes: [...scopes],
  attemptId: "attempt-1",
  attemptExpiresAt: 50,
} as const satisfies ConsentGrant;
const verified = {
  ...pending,
  status: "VERIFIED",
  version: 3,
  updatedAt: 30,
  evidenceRef: "evidence-1",
  verifiedAt: 30,
  expiresAt: 60,
} as const satisfies ConsentGrant;

function transition(
  current: ConsentGrant,
  command: ConsentGrantTransitionInput["command"],
  overrides: Partial<ConsentGrantTransitionInput> = {},
) {
  return decideConsentGrantTransition(current, {
    commandVersion: 1,
    grantId: current.grantId,
    expectedVersion: current.version,
    expectedStatus: current.status,
    requestId: "req-1",
    requestPreviouslyApplied: false,
    now: 40,
    policy,
    command,
    ...overrides,
  });
}

describe("consent authority", () => {
  it("allows the current scoped evidence until its deadline", () => {
    expect(evaluateConsentAuthority(verified, { ...context, now: 59 })).toEqual({
      allowed: true,
      grantId: "grant-1",
      grantVersion: 3,
      verifiedAt: 30,
    });
    expect(evaluateConsentAuthority(verified, { ...context, now: 60 })).toEqual({
      allowed: false,
      reason: "expired",
    });
    expect(
      evaluateConsentAuthority({ ...verified, expiresAt: null }, { ...context, now: 100 }),
    ).toMatchObject({ allowed: true });
  });

  it.each([
    initial,
    pending,
    { ...pending, status: "REJECTED", reason: "provider_rejected" },
    { ...verified, status: "EXPIRED" },
    { ...verified, status: "SUPERSEDED" },
    { ...verified, status: "REVOKED", withdrawnAt: 35 },
  ])("denies a $status grant", (grant) => {
    expect(evaluateConsentAuthority(grant, context)).toEqual({
      allowed: false,
      reason: "not_verified",
    });
  });

  it.each([
    [undefined, context, "missing_grant"],
    [{ ...verified, evidenceRef: " " }, context, "invalid_input"],
    [{ ...verified, verifiedAt: 50, updatedAt: 50 }, context, "invalid_evidence_time"],
    [verified, { ...context, now: Number.NaN }, "invalid_input"],
    [verified, { ...context, now: 29 }, "invalid_evidence_time"],
    [verified, { ...context, familyId: "other" }, "subject_mismatch"],
    [verified, { ...context, childProfileId: "other" }, "subject_mismatch"],
    [verified, { ...context, requiredScopes: ["private_replay"] }, "scope_missing"],
    [verified, { ...context, requiredScopes: [] }, "invalid_input"],
    [
      verified,
      { ...context, policy: { ...policy, allowedScopes: ["child_session"] } },
      "policy_changed",
    ],
  ])("denies invalid or mismatched evidence %#", (grant, authority, reason) => {
    expect(evaluateConsentAuthority(grant, authority)).toEqual({ allowed: false, reason });
  });

  it.each(["noticeVersion", "termsVersion", "jurisdictionConfigVersion", "scopeVersion"] as const)(
    "denies obsolete %s and permits supersession",
    (key) => {
      const replacementPolicy = { ...policy, [key]: "replacement" };
      expect(
        evaluateConsentAuthority(verified, { ...context, policy: replacementPolicy }),
      ).toMatchObject({ reason: "policy_changed" });
      expect(
        transition(verified, { action: "supersede" }, { policy: replacementPolicy }),
      ).toMatchObject({
        ok: true,
        authorityLost: true,
        grant: { status: "SUPERSEDED", version: 4, updatedAt: 40 },
      });
    },
  );

  it("denies production mock evidence even with matching policy", () => {
    const mock = {
      ...configuration,
      provider: { ...configuration.provider, mode: "mock" as const },
    };
    const mockPolicy = { ...policy, ...mock };
    expect(
      evaluateConsentAuthority(
        { ...verified, configuration: mock },
        { ...context, policy: mockPolicy },
      ),
    ).toMatchObject({ reason: "mock_in_production" });
    expect(
      evaluateConsentAuthority(
        { ...verified, configuration: mock },
        { ...context, policy: { ...mockPolicy, environment: "preview" } },
      ),
    ).toMatchObject({ allowed: true });
    expect(
      transition(
        { ...pending, configuration: mock },
        { action: "verify", attemptId: "attempt-1", evidenceRef: "evidence-1", expiresAt: 60 },
        { policy: mockPolicy },
      ),
    ).toMatchObject({ reason: "evidence_denied" });
  });

  it("supersedes confirmed material scope changes without modifying prior evidence or scopes", () => {
    expect(
      transition(verified, {
        action: "supersede",
        scopeChange: { scopes: ["child_session"], confirmed: true },
      }),
    ).toMatchObject({
      ok: true,
      authorityLost: true,
      grant: { status: "SUPERSEDED", scopes: [...scopes], evidenceRef: verified.evidenceRef },
    });
  });

  it.each([
    { scopes: ["chapter_capture", "child_session"], confirmed: true },
    { scopes: ["private_replay"], confirmed: true },
  ] as const)(
    "rejects unchanged scope sets and scopes outside policy",
    ({ scopes: replacement }) => {
      expect(
        transition(verified, {
          action: "supersede",
          scopeChange: { scopes: [...replacement], confirmed: true },
        }),
      ).toEqual({ ok: false, reason: "invalid_transition" });
    },
  );

  it("rejects unconfirmed and expired scope replacements", () => {
    const command = {
      action: "supersede",
      scopeChange: { scopes: ["child_session"], confirmed: true },
    } as const;
    expect(
      transition(
        verified,
        {
          ...command,
          scopeChange: { ...command.scopeChange, scopes: ["child_session"] },
        },
        { now: verified.expiresAt },
      ),
    ).toEqual({ ok: false, reason: "invalid_transition" });
    expect(transition(verified, { action: "supersede" })).toEqual({
      ok: false,
      reason: "invalid_transition",
    });
    expect(
      decideConsentGrantTransition(verified, {
        commandVersion: 1,
        grantId: verified.grantId,
        expectedVersion: verified.version,
        expectedStatus: verified.status,
        requestId: "request-unconfirmed",
        requestPreviouslyApplied: false,
        now: 40,
        policy,
        command: { ...command, scopeChange: { ...command.scopeChange, confirmed: false } },
      }),
    ).toEqual({ ok: false, reason: "invalid_input" });
  });
});

describe("consent grant transitions", () => {
  const begin = {
    action: "begin",
    configuration,
    scopes: [...scopes],
    attemptId: "attempt-1",
    attemptExpiresAt: 50,
  } satisfies ConsentGrantTransitionInput["command"];
  const verify = {
    action: "verify",
    attemptId: "attempt-1",
    evidenceRef: "evidence-1",
    expiresAt: 60,
  } as const;

  it("begins, verifies or rejects with server version increments", () => {
    expect(transition(initial, begin, { now: 20 })).toEqual({
      ok: true,
      authorityLost: false,
      grant: pending,
      requestId: "req-1",
    });
    expect(transition(pending, verify, { now: 30 })).toEqual({
      ok: true,
      authorityLost: false,
      grant: verified,
      requestId: "req-1",
    });
    expect(transition(pending, { action: "reject", attemptId: "attempt-1" })).toMatchObject({
      ok: true,
      authorityLost: false,
      grant: { status: "REJECTED", reason: "provider_rejected" },
    });
  });

  it.each([
    [{ expectedVersion: 1 }, "stale"],
    [{ expectedStatus: "NOT_STARTED" }, "stale"],
    [{ grantId: "other" }, "stale"],
    [{ now: 19 }, "stale"],
    [{ requestPreviouslyApplied: true }, "duplicate"],
    [{ now: 50 }, "attempt_expired"],
    [{ command: { ...verify, attemptId: "other" } }, "attempt_mismatch"],
    [{ command: { ...verify, expiresAt: 40 } }, "evidence_denied"],
    [{ command: { ...verify, evidenceRef: " " } }, "invalid_input"],
    [
      { policy: { ...policy, provider: { ...policy.provider, providerId: "other" } } },
      "evidence_denied",
    ],
  ] as const)("denies invalid or stale callbacks %#", (overrides, reason) => {
    expect(transition(pending, verify, overrides)).toEqual({ ok: false, reason });
  });

  it("expires attempts and grants exactly once at their deadline", () => {
    expect(transition(pending, { action: "expire" }, { now: 49 })).toMatchObject({
      reason: "invalid_transition",
    });
    expect(transition(pending, { action: "expire" }, { now: 50 })).toMatchObject({
      ok: true,
      authorityLost: false,
      grant: { status: "REJECTED", reason: "attempt_expired" },
    });
    expect(transition(verified, { action: "expire" }, { now: 60 })).toMatchObject({
      ok: true,
      authorityLost: true,
      grant: { status: "EXPIRED", version: 4 },
    });
  });

  it("withdraws only for the bound guardian and requires a distinct linked successor", () => {
    expect(transition(verified, { action: "withdraw", guardianAdultId: "other" })).toMatchObject({
      reason: "guardian_mismatch",
    });
    const revoked = transition(verified, { action: "withdraw", guardianAdultId: "guardian-1" });
    expect(revoked).toMatchObject({
      ok: true,
      authorityLost: true,
      grant: { status: "REVOKED", version: 4, withdrawnAt: 40 },
    });
    if (!revoked.ok) throw new Error("Expected a revoked grant");
    expect(transition(revoked.grant, begin)).toMatchObject({ reason: "invalid_transition" });
    const successor = { ...initial, grantId: "grant-2", previousGrantId: "grant-1", updatedAt: 40 };
    expect(validateConsentGrantSuccessor(revoked.grant, successor)).toBe(true);
    expect(validateConsentGrantSuccessor(verified, successor)).toBe(false);
    expect(validateConsentGrantSuccessor(revoked.grant, { ...successor, familyId: "other" })).toBe(
      false,
    );
  });
});
