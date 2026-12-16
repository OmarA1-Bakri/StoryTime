import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import {
  createRenewalCommand,
  profilePermissions,
  proposeRenewalScopes,
  renewalAvailability,
  renewalCommand,
  renewalErrorMessage,
  renewalFailureMessage,
  renewalFingerprint,
  renewalIntent,
  renewalNoticeKey,
  renewalStatus,
  selectedMediaScopes,
  togglePermission,
  type RenewalIntent,
} from "./profileRenewal";
import type { Consent, FamilyId, ProfileId } from "./profileSetup";

const familyId = "family_fixture" as FamilyId;
const profileId = "profile_fixture" as ProfileId;
const grantId = "grant_fixture" as NonNullable<Consent["grantId"]>;
const successorId = "successor_fixture" as NonNullable<Consent["grantId"]>;
const notices = {
  noticeVersion: "2026-07-10",
  termsVersion: "2026-07-10",
  privacyPolicyVersion: "2026-07-10",
};
const verified: Consent = {
  grantId,
  version: 2,
  status: "VERIFIED",
  scopes: ["child_session"],
  expiresAt: 2_000,
  authority: { allowed: true, grantId, grantVersion: 2 },
};
const pending: Consent = {
  ...verified,
  grantId: successorId,
  version: 1,
  status: "PENDING",
  scopes: ["child_session", "chapter_capture", "private_replay"],
  expiresAt: null,
  attemptExpiresAt: 1_500,
  authority: { allowed: false },
};
const input = {
  familyId,
  profileId,
  notices,
  consent: verified,
  selected: ["chapter_capture", "private_replay"],
  noticesAccepted: true,
  confirmed: true,
  now: 1_000,
};

describe("explicit profile renewal purposes", () => {
  it("always includes child_session and canonicalizes only explicit purposes", () => {
    expect(proposeRenewalScopes([])).toEqual(["child_session"]);
    expect(proposeRenewalScopes(["child_session"])).toEqual(["child_session"]);
    expect(
      proposeRenewalScopes(["private_replay", "chapter_capture", "submitted_turn_processing"]),
    ).toEqual(["child_session", "chapter_capture", "submitted_turn_processing", "private_replay"]);
  });

  it.each([
    ["private_replay"],
    ["submitted_turn_processing"],
    ["child_session", "private_replay"],
    ["chapter_capture", "synthetic_scope"],
  ])("rejects an incomplete or unknown purpose set: %j", (...selected) => {
    expect(proposeRenewalScopes(selected)).toBeNull();
  });

  it("clears dependent purposes when recording is removed and ignores them without recording", () => {
    expect(togglePermission([], "chapter_capture")).toEqual(["chapter_capture"]);
    expect(togglePermission(["chapter_capture"], "private_replay")).toEqual([
      "chapter_capture",
      "private_replay",
    ]);
    expect(togglePermission(["chapter_capture", "private_replay"], "chapter_capture")).toEqual([]);
    expect(togglePermission([], "private_replay")).toEqual([]);
    expect(togglePermission(["chapter_capture", "private_replay"], "private_replay")).toEqual([
      "chapter_capture",
    ]);
    expect(
      selectedMediaScopes({
        ...verified,
        scopes: ["child_session", "private_replay", "submitted_turn_processing"],
      }),
    ).toEqual(["submitted_turn_processing", "private_replay"]);
  });
});

describe("explicit profile renewal payloads", () => {
  it("requires confirmation for a changed verified grant and sends only the proposal", () => {
    expect(renewalIntent({ ...input, confirmed: false })).toEqual({
      ok: false,
      reason: "confirm_supersession",
    });

    const result = renewalIntent(input);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected a renewal intent");
    expect(result.intent).toEqual({
      operation: "renew",
      familyId,
      profileId,
      notices,
      scopes: ["child_session", "chapter_capture", "private_replay"],
      grantId,
      expectedVersion: 2,
      confirmSupersession: true,
    });
    expect(renewalCommand(result.intent, "attempt")).toEqual({
      operation: "renew",
      args: {
        familyId,
        profileId,
        ...notices,
        scopes: ["child_session", "chapter_capture", "private_replay"],
        requestId: "attempt",
        grantId,
        expectedVersion: 2,
        confirmSupersession: true,
      },
    });
  });

  it("treats reordered identical scopes as unchanged and refuses a live unchanged grant", () => {
    const reordered: Consent = {
      ...verified,
      scopes: ["private_replay", "chapter_capture", "child_session"],
    };
    expect(
      renewalIntent({
        ...input,
        consent: reordered,
        selected: ["chapter_capture", "private_replay"],
      }),
    ).toEqual({ ok: false, reason: "stale" });
    expect(renewalIntent({ ...input, selected: [], confirmed: false })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(
      renewalIntent({
        ...input,
        consent: pending,
        selected: ["chapter_capture", "private_replay"],
      }),
    ).toEqual({ ok: false, reason: "stale" });
  });

  it("retries a pending or verified grant only at its exact expiry boundary", () => {
    expect(renewalIntent({ ...input, selected: [], confirmed: false, now: 1_999 })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(renewalIntent({ ...input, selected: [], confirmed: false, now: 2_000 })).toMatchObject({
      ok: true,
      intent: {
        operation: "renew",
        grantId,
        expectedVersion: 2,
        scopes: ["child_session"],
        confirmSupersession: false,
      },
    });

    const pendingProposal = ["chapter_capture", "private_replay"];
    expect(
      renewalIntent({
        ...input,
        consent: pending,
        selected: pendingProposal,
        confirmed: false,
        now: 1_499,
      }),
    ).toEqual({ ok: false, reason: "stale" });
    expect(
      renewalIntent({
        ...input,
        consent: pending,
        selected: pendingProposal,
        confirmed: false,
        now: 1_500,
      }),
    ).toMatchObject({
      ok: true,
      intent: {
        operation: "renew",
        grantId: successorId,
        expectedVersion: 1,
        scopes: ["child_session", "chapter_capture", "private_replay"],
        confirmSupersession: false,
      },
    });
  });

  it("uses begin only for a profile with no predecessor and renew for terminal grants", () => {
    const notStarted: Consent = {
      ...verified,
      grantId: null,
      version: null,
      status: "NOT_STARTED",
      scopes: [],
      expiresAt: null,
      authority: { allowed: false },
    };
    const begin = renewalIntent({
      ...input,
      consent: notStarted,
      selected: ["chapter_capture"],
      confirmed: false,
    });
    expect(begin).toEqual({
      ok: true,
      intent: {
        operation: "begin",
        familyId,
        profileId,
        notices,
        scopes: ["child_session", "chapter_capture"],
      },
    });
    if (!begin.ok) throw new Error("Expected a begin intent");
    expect(renewalCommand(begin.intent, "attempt")).toEqual({
      operation: "begin",
      args: {
        familyId,
        profileId,
        ...notices,
        scopes: ["child_session", "chapter_capture"],
        requestId: "attempt",
      },
    });

    expect(
      renewalIntent({
        ...input,
        consent: { ...notStarted, grantId, version: null },
        selected: [],
        confirmed: false,
      }),
    ).toEqual({ ok: false, reason: "stale" });

    for (const status of ["REJECTED", "EXPIRED", "REVOKED", "SUPERSEDED"] as const) {
      const terminal = renewalIntent({
        ...input,
        consent: { ...verified, status },
        selected: [],
        confirmed: false,
      });
      expect(terminal).toMatchObject({
        ok: true,
        intent: {
          operation: "renew",
          grantId,
          expectedVersion: 2,
          confirmSupersession: false,
        },
      });
    }
  });

  it("requires the displayed notice versions and an accepted receipt", () => {
    expect(
      renewalIntent({ ...input, notices: { ...notices, termsVersion: "2026-07-11" } }),
    ).toEqual({ ok: false, reason: "update_required" });
    expect(renewalIntent({ ...input, noticesAccepted: false })).toEqual({
      ok: false,
      reason: "notices_required",
    });

    expect(renewalAvailability(undefined, { acceptedAt: 1 })).toBe("loading");
    expect(renewalAvailability({ ...notices, termsVersion: "other" }, { acceptedAt: 1 })).toBe(
      "update_required",
    );
    expect(renewalAvailability(notices, undefined)).toBe("loading");
    expect(renewalAvailability(notices, null)).toBe("notices_required");
    expect(renewalAvailability(notices, { acceptedAt: 1 })).toBe("ready");
    expect(renewalNoticeKey(notices)).toBe(
      JSON.stringify(["2026-07-10", "2026-07-10", "2026-07-10"]),
    );
    expect(renewalNoticeKey({ ...notices, termsVersion: "2026-07-11" })).toBeNull();
  });
});

describe("profile renewal status and expiry", () => {
  it("maps each consent status and authority denial", () => {
    const statuses = [
      ["NOT_STARTED", "not_started"],
      ["PENDING", "pending"],
      ["VERIFIED", "verified"],
      ["REJECTED", "rejected"],
      ["SUPERSEDED", "superseded"],
      ["EXPIRED", "expired"],
      ["REVOKED", "withdrawn"],
    ] as const;
    for (const [status, expected] of statuses) {
      const consent = { ...verified, status } as Consent;
      expect(renewalStatus(consent, 1_000)).toBe(expected);
    }
    expect(renewalStatus({ ...verified, authority: { allowed: false } }, 1_000)).toBe(
      "unavailable",
    );
    expect(renewalStatus(verified, 2_000)).toBe("expired");
    expect(renewalStatus(pending, 1_500)).toBe("expired");
  });

  it("keeps live verified grants closed until the scope set actually changes", () => {
    expect(profilePermissions(verified, ["child_session"], 1_000)).toMatchObject({
      canEdit: true,
      changed: false,
      canSubmit: false,
      confirm: false,
    });
    expect(profilePermissions(verified, ["child_session", "chapter_capture"], 1_000)).toMatchObject(
      {
        canEdit: true,
        changed: true,
        canSubmit: true,
        confirm: true,
      },
    );
    expect(profilePermissions(pending, ["child_session"], 1_000)).toMatchObject({
      status: "pending",
      canEdit: false,
      canSubmit: false,
    });
    expect(profilePermissions(verified, ["child_session"], 2_000)).toMatchObject({
      status: "expired",
      canEdit: true,
      canSubmit: true,
      confirm: false,
    });
  });

  it("allows an unchanged policy renewal and keeps unrelated denials read-only", () => {
    const policyChanged: Consent = {
      ...verified,
      authority: { allowed: false, reason: "policy_changed" } as Consent["authority"],
    };
    expect(profilePermissions(policyChanged, ["child_session"], 1_000)).toMatchObject({
      policyChanged: true,
      canEdit: true,
      canSubmit: true,
      confirm: false,
    });
    const unavailable: Consent = {
      ...verified,
      authority: { allowed: false, reason: "subject_unavailable" } as Consent["authority"],
    };
    expect(
      profilePermissions(unavailable, ["child_session", "chapter_capture"], 1_000),
    ).toMatchObject({
      status: "unavailable",
      canEdit: false,
      canSubmit: false,
    });
  });
});

describe("stable renewal request IDs", () => {
  it("deduplicates a duplicate tap and reuses a failed intent's request ID", () => {
    const newId = vi.fn().mockReturnValueOnce("first").mockReturnValueOnce("second");
    const command = createRenewalCommand(newId);
    const initial = command.start("payload-a")!;
    expect(initial.requestId).toBe("first");
    expect(command.start("payload-a")).toBeUndefined();
    expect(command.finish(initial, false)).toBe(true);

    const retry = command.start("payload-a")!;
    expect(retry.requestId).toBe("first");
    expect(command.finish(retry, true)).toBe(true);

    expect(command.start("payload-a")?.requestId).toBe("second");
    expect(newId).toHaveBeenCalledTimes(2);
  });

  it("rotates the request ID when the intent changes and ignores a late response", () => {
    const newId = vi.fn().mockReturnValueOnce("first").mockReturnValueOnce("second");
    const command = createRenewalCommand(newId);
    const first = command.start("payload-a")!;
    command.cancel();
    const replacement = command.start("payload-b")!;
    expect(replacement.requestId).toBe("second");
    expect(command.finish(first, true)).toBe(false);
    expect(command.finish(first, false)).toBe(false);
    expect(command.finish(replacement, false)).toBe(true);
    expect(command.start("payload-b")?.requestId).toBe("second");
  });

  it("keeps the same request ID when the form is cancelled and the same intent reopens", () => {
    const newId = vi.fn().mockReturnValueOnce("first");
    const command = createRenewalCommand(newId);
    const first = command.start("payload-a")!;
    command.cancel();
    expect(command.start("payload-a")?.requestId).toBe(first.requestId);
    expect(newId).toHaveBeenCalledTimes(1);
  });

  it("keys the ID to the complete intent, not the request ID or a partial payload", () => {
    const result = renewalIntent(input);
    if (!result.ok || result.intent.operation !== "renew") {
      throw new Error("Expected a renewal intent");
    }
    const same: RenewalIntent = { ...result.intent };
    const changedScopes: RenewalIntent = { ...result.intent, scopes: ["child_session"] };
    const changedConfirmation: RenewalIntent = {
      ...result.intent,
      confirmSupersession: false,
    };
    expect(renewalFingerprint(result.intent)).toBe(renewalFingerprint(same));
    expect(renewalFingerprint(result.intent)).not.toBe(renewalFingerprint(changedScopes));
    expect(renewalFingerprint(result.intent)).not.toBe(renewalFingerprint(changedConfirmation));
  });
});

describe("profile renewal recovery messages", () => {
  it("explains supersession, recent authentication, provider, notice, and stale failures", () => {
    expect(
      renewalErrorMessage(new ConvexError({ code: "consent_supersession_confirmation_required" })),
    ).toContain("Confirm");
    expect(
      renewalErrorMessage(new ConvexError({ code: "recent_authentication_required" })),
    ).toContain("Fresh adult verification");
    expect(
      renewalErrorMessage(new ConvexError({ code: "consent_provider_unavailable" })),
    ).toContain("unavailable");
    expect(renewalErrorMessage(new ConvexError({ code: "consent_notice_stale" }))).toContain(
      "notices have changed",
    );
    expect(renewalErrorMessage(new ConvexError({ code: "consent_grant_stale" }))).toContain(
      "consent has changed",
    );
    expect(renewalFailureMessage("invalid_scopes")).toContain("recording permission");
  });

  it("redacts unknown error details and arbitrary provider output", () => {
    const fallback = "StoryTime could not finish this step. Try again.";
    expect(renewalErrorMessage(new Error("synthetic private details"))).toBe(fallback);
    expect(
      renewalErrorMessage(new ConvexError({ code: "synthetic_unknown", details: "private" })),
    ).toBe(fallback);
  });
});
