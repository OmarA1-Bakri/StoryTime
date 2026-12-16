import { describe, expect, it } from "vitest";
import {
  DEFAULT_INVITATION_TTL_MS,
  INVITATION_POLICY_VERSION,
  INVITATION_ROLE,
  INVITATION_SCHEMA_VERSION,
  INVITATION_STATUSES,
  INVITATION_TERMINAL_STATUSES,
  createInvitationExpiry,
  decideAcceptedInvitationMembershipRevocation,
  decideInvitationAction,
  invitationRoleSchema,
  isInvitationExpired,
  isTerminalInvitationStatus,
  planInvitationAcceptanceMembership,
  type ExistingInvitationMembership,
  type InvitationAction,
  type InvitationTransitionDecision,
  type InvitationTransitionInput,
} from "./index";

const ISSUED_AT = Date.UTC(2026, 0, 1);
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const EXPIRES_AT = ISSUED_AT + SEVEN_DAYS_MS;
const INVITED_USER_ID = "user_invited";
const OTHER_USER_ID = "user_other";

const ACTIONS = ["accept", "decline", "revoke", "resend", "expire"] as const;

type PendingOverrides = Partial<Omit<InvitationTransitionInput, "action">>;

function pendingInput(
  action: InvitationAction,
  overrides: PendingOverrides = {},
): InvitationTransitionInput {
  return {
    status: "pending",
    expiresAt: EXPIRES_AT,
    now: ISSUED_AT,
    action,
    invitedUserId: INVITED_USER_ID,
    authenticatedUserId: INVITED_USER_ID,
    ...overrides,
  };
}

function allowed(decision: InvitationTransitionDecision) {
  if (!decision.ok) throw new Error(`expected allowed transition, got ${decision.reason}`);
  return decision;
}

describe("invitation policy constants", () => {
  it("starts at schema and policy version 1", () => {
    expect(INVITATION_SCHEMA_VERSION).toBe(1);
    expect(INVITATION_POLICY_VERSION).toBe(1);
  });

  it("defaults to a seven day lifetime", () => {
    expect(DEFAULT_INVITATION_TTL_MS).toBe(SEVEN_DAYS_MS);
    expect(DEFAULT_INVITATION_TTL_MS).toBe(604_800_000);
  });

  it("declares only the canonical invitation states and terminal set", () => {
    expect(INVITATION_STATUSES).toEqual([
      "pending",
      "accepted",
      "declined",
      "revoked",
      "expired",
      "superseded",
    ]);
    expect(INVITATION_TERMINAL_STATUSES).toEqual([
      "accepted",
      "declined",
      "revoked",
      "expired",
      "superseded",
    ]);
    for (const status of INVITATION_STATUSES) {
      expect(isTerminalInvitationStatus(status)).toBe(status !== "pending");
    }
  });

  it("scopes invitations to the approved-adult role only", () => {
    expect(INVITATION_ROLE).toBe("approved_adult");
    expect(invitationRoleSchema.parse("approved_adult")).toBe("approved_adult");
    for (const role of ["owner", "guardian", "co_parent", "grandparent", "", null, 1]) {
      expect(invitationRoleSchema.safeParse(role).success).toBe(false);
    }
  });
});

describe("invitation expiry", () => {
  it("adds the default seven day lifetime to the issue time", () => {
    expect(createInvitationExpiry(ISSUED_AT)).toBe(EXPIRES_AT);
  });

  it("allows a configurable code-level lifetime", () => {
    expect(createInvitationExpiry(ISSUED_AT, 60 * 60 * 1000)).toBe(ISSUED_AT + 3_600_000);
  });

  it("rejects invalid issue times", () => {
    for (const issuedAt of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createInvitationExpiry(issuedAt)).toThrow("issuedAt");
    }
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid ttl %j", (ttlMs) => {
    expect(() => createInvitationExpiry(ISSUED_AT, ttlMs)).toThrow("ttlMs");
  });

  it("rejects an expiry beyond the safe integer range", () => {
    expect(() =>
      createInvitationExpiry(Number.MAX_SAFE_INTEGER - 10, DEFAULT_INVITATION_TTL_MS),
    ).toThrow("invitation_expiry_overflow");
  });

  it("treats the exact deadline as expired and the previous millisecond as live", () => {
    expect(isInvitationExpired(EXPIRES_AT, EXPIRES_AT - 1)).toBe(false);
    expect(isInvitationExpired(EXPIRES_AT, EXPIRES_AT)).toBe(true);
    expect(isInvitationExpired(EXPIRES_AT, EXPIRES_AT + 1)).toBe(true);
  });

  it("fails closed on invalid expiry comparison inputs", () => {
    expect(() => isInvitationExpired(Number.NaN, ISSUED_AT)).toThrow("expiresAt");
    expect(() => isInvitationExpired(EXPIRES_AT, -1)).toThrow("now");
    expect(() => isInvitationExpired(EXPIRES_AT, Number.POSITIVE_INFINITY)).toThrow("now");
  });
});

describe("invitation actions", () => {
  it.each([
    ["accept", "accepted", false],
    ["decline", "declined", false],
    ["revoke", "revoked", false],
    ["resend", "superseded", true],
  ] as const)("allows pending %s by the recipient", (action, to, createReplacement) => {
    const decision = allowed(decideInvitationAction(pendingInput(action)));
    expect(decision).toEqual({
      ok: true,
      action,
      from: "pending",
      to,
      createReplacement,
    });
  });

  it("allows the recipient to accept one millisecond before the deadline", () => {
    const decision = allowed(
      decideInvitationAction(pendingInput("accept", { now: EXPIRES_AT - 1 })),
    );
    expect(decision.to).toBe("accepted");
  });

  it("expires only at or after the deadline", () => {
    expect(decideInvitationAction(pendingInput("expire", { now: EXPIRES_AT - 1 }))).toEqual({
      ok: false,
      action: "expire",
      reason: "invitation_not_expired",
    });
    expect(decideInvitationAction(pendingInput("expire", { now: EXPIRES_AT }))).toEqual({
      ok: true,
      action: "expire",
      from: "pending",
      to: "expired",
      createReplacement: false,
    });
  });

  it.each(["accept", "decline", "revoke", "resend"] as const)(
    "denies %s at the exact deadline and requests expiry reconciliation",
    (action) => {
      expect(decideInvitationAction(pendingInput(action, { now: EXPIRES_AT }))).toEqual({
        ok: false,
        action,
        reason: "invitation_expired",
        reconcileTo: "expired",
      });
    },
  );

  it("denies all invitation actions after acceptance", () => {
    const accepted = allowed(decideInvitationAction(pendingInput("accept")));
    for (const action of ACTIONS) {
      expect(decideInvitationAction(pendingInput(action, { status: accepted.to }))).toEqual({
        ok: false,
        action,
        reason: "invitation_terminal",
      });
    }
  });

  it.each(INVITATION_TERMINAL_STATUSES)(
    "treats stored terminal status %s as terminal for every action",
    (status) => {
      for (const action of ACTIONS) {
        expect(decideInvitationAction(pendingInput(action, { status }))).toEqual({
          ok: false,
          action,
          reason: "invitation_terminal",
        });
      }
    },
  );

  it("rejects a duplicate redemption instead of granting twice", () => {
    const first = allowed(decideInvitationAction(pendingInput("accept")));
    const second = decideInvitationAction(pendingInput("accept", { status: first.to }));
    expect(second).toEqual({ ok: false, action: "accept", reason: "invitation_terminal" });
  });

  it("rejects out-of-order actions after resend, decline, revoke, or expiry", () => {
    const superseded = allowed(decideInvitationAction(pendingInput("resend")));
    expect(decideInvitationAction(pendingInput("accept", { status: superseded.to }))).toMatchObject(
      { ok: false, reason: "invitation_terminal" },
    );

    const declined = allowed(decideInvitationAction(pendingInput("decline")));
    expect(decideInvitationAction(pendingInput("resend", { status: declined.to }))).toMatchObject({
      ok: false,
      reason: "invitation_terminal",
    });

    const revoked = allowed(decideInvitationAction(pendingInput("revoke")));
    expect(decideInvitationAction(pendingInput("accept", { status: revoked.to }))).toMatchObject({
      ok: false,
      reason: "invitation_terminal",
    });

    const expired = allowed(decideInvitationAction(pendingInput("expire", { now: EXPIRES_AT })));
    expect(
      decideInvitationAction(pendingInput("expire", { status: expired.to, now: EXPIRES_AT + 1 })),
    ).toMatchObject({ ok: false, reason: "invitation_terminal" });
  });

  it("does not let a late accept grant access after a pending invite expired", () => {
    const late = decideInvitationAction(pendingInput("accept", { now: EXPIRES_AT + 1 }));
    expect(late).toEqual({
      ok: false,
      action: "accept",
      reason: "invitation_expired",
      reconcileTo: "expired",
    });
  });

  it("binds accept and decline to the server-derived invited adult", () => {
    for (const action of ["accept", "decline"] as const) {
      expect(
        decideInvitationAction(pendingInput(action, { authenticatedUserId: OTHER_USER_ID })),
      ).toEqual({ ok: false, action, reason: "recipient_mismatch" });
      expect(
        decideInvitationAction(pendingInput(action, { authenticatedUserId: undefined })),
      ).toEqual({ ok: false, action, reason: "recipient_required" });
      expect(decideInvitationAction(pendingInput(action, { authenticatedUserId: "" }))).toEqual({
        ok: false,
        action,
        reason: "recipient_required",
      });
      expect(decideInvitationAction(pendingInput(action, { authenticatedUserId: "   " }))).toEqual({
        ok: false,
        action,
        reason: "recipient_required",
      });
      expect(decideInvitationAction(pendingInput(action, { invitedUserId: "" }))).toEqual({
        ok: false,
        action,
        reason: "recipient_required",
      });
    }
  });

  it("leaves revoke, resend, and expiry authorization to the caller", () => {
    for (const action of ["revoke", "resend"] as const) {
      const decision = allowed(
        decideInvitationAction(
          pendingInput(action, { authenticatedUserId: OTHER_USER_ID, invitedUserId: "" }),
        ),
      );
      expect(decision.ok).toBe(true);
    }
    expect(
      decideInvitationAction(
        pendingInput("expire", { now: EXPIRES_AT, authenticatedUserId: undefined }),
      ),
    ).toEqual({
      ok: true,
      action: "expire",
      from: "pending",
      to: "expired",
      createReplacement: false,
    });
  });

  it.each([
    ["now NaN", { now: Number.NaN }],
    ["now Infinity", { now: Number.POSITIVE_INFINITY }],
    ["now negative", { now: -1 }],
    ["now fractional", { now: ISSUED_AT + 0.5 }],
    ["expiresAt NaN", { expiresAt: Number.NaN }],
    ["expiresAt Infinity", { expiresAt: Number.POSITIVE_INFINITY }],
    ["expiresAt negative", { expiresAt: -1 }],
    ["expiresAt fractional", { expiresAt: EXPIRES_AT + 0.5 }],
  ])("fails closed on %s", (_label, overrides) => {
    expect(decideInvitationAction(pendingInput("accept", overrides))).toEqual({
      ok: false,
      action: "accept",
      reason: "invalid_time",
    });
  });

  it("rejects an unknown runtime status instead of treating it as pending", () => {
    const decision = decideInvitationAction({
      ...pendingInput("accept"),
      status: "future_state" as InvitationTransitionInput["status"],
    });
    expect(decision).toEqual({
      ok: false,
      action: "accept",
      reason: "invalid_status",
    });
  });

  it("rejects an unknown runtime action instead of guessing", () => {
    const decision = decideInvitationAction({
      ...pendingInput("accept"),
      action: "transfer" as InvitationAction,
    });
    expect(decision).toEqual({
      ok: false,
      action: "transfer",
      reason: "invalid_action",
    });
  });

  it("returns no token or token-hash fields in decisions", () => {
    expect(Object.keys(allowed(decideInvitationAction(pendingInput("accept")))).sort()).toEqual([
      "action",
      "createReplacement",
      "from",
      "ok",
      "to",
    ]);
    expect(Object.keys(allowed(decideInvitationAction(pendingInput("resend")))).sort()).toEqual([
      "action",
      "createReplacement",
      "from",
      "ok",
      "to",
    ]);
    expect(
      Object.keys(decideInvitationAction(pendingInput("accept", { now: EXPIRES_AT }))).sort(),
    ).toEqual(["action", "ok", "reason", "reconcileTo"]);
  });
});

describe("invitation acceptance membership", () => {
  it("creates a least-privilege approved adult when no membership exists", () => {
    const expected = {
      action: "create",
      role: "approved_adult",
      canInviteApprovedAdults: false,
      replayPermitted: false,
    };
    expect(planInvitationAcceptanceMembership(null)).toEqual(expected);
    expect(planInvitationAcceptanceMembership(undefined)).toEqual(expected);
  });

  it.each(["owner", "guardian", "approved_adult"] as const)(
    "preserves an existing active %s role without changing authorization",
    (role) => {
      expect(planInvitationAcceptanceMembership({ role, status: "active" })).toEqual({
        action: "preserve",
        role,
      });
    },
  );

  it("does not reactivate a revoked membership", () => {
    expect(
      planInvitationAcceptanceMembership({ role: "approved_adult", status: "revoked" }),
    ).toEqual({ action: "deny", reason: "membership_revoked" });
    expect(planInvitationAcceptanceMembership({ role: "owner", status: "revoked" })).toEqual({
      action: "deny",
      reason: "membership_revoked",
    });
  });

  it("ignores unrelated stored membership fields", () => {
    const storedMembership = {
      _id: "membership-1",
      familyId: "family-1",
      adultUserId: "user-1",
      role: "guardian",
      status: "active",
      canInviteApprovedAdults: true,
      schemaVersion: 1,
      policyVersion: 1,
      migrationVersion: 1,
    } as unknown as ExistingInvitationMembership;
    expect(planInvitationAcceptanceMembership(storedMembership)).toEqual({
      action: "preserve",
      role: "guardian",
    });
  });

  it("fails closed on unrecognized membership records", () => {
    const wrongRole = {
      role: "co_parent",
      status: "active",
    } as unknown as ExistingInvitationMembership;
    const wrongStatus = {
      role: "approved_adult",
      status: "invited",
    } as unknown as ExistingInvitationMembership;
    expect(planInvitationAcceptanceMembership(wrongRole)).toEqual({
      action: "deny",
      reason: "membership_unrecognized",
    });
    expect(planInvitationAcceptanceMembership(wrongStatus)).toEqual({
      action: "deny",
      reason: "membership_unrecognized",
    });
  });
});

describe("accepted invitation membership revocation", () => {
  it("revokes an accepted invitation only through the membership cascade", () => {
    expect(
      decideAcceptedInvitationMembershipRevocation({
        status: "accepted",
        membershipRevoked: true,
      }),
    ).toEqual({
      ok: true,
      from: "accepted",
      to: "revoked",
      cascade: "membership_revocation",
    });
  });

  it("does not revoke an accepted invitation without an actual membership revocation", () => {
    expect(
      decideAcceptedInvitationMembershipRevocation({
        status: "accepted",
        membershipRevoked: false,
      }),
    ).toEqual({ ok: false, reason: "membership_not_revoked" });
  });

  it.each(["pending", "declined", "revoked", "expired", "superseded"] as const)(
    "rejects the membership cascade from %s",
    (status) => {
      expect(
        decideAcceptedInvitationMembershipRevocation({ status, membershipRevoked: true }),
      ).toEqual({ ok: false, reason: "invitation_not_accepted" });
    },
  );
});
