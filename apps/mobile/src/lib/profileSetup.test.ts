import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import { AdultReverificationError } from "./adultReverification";
import {
  consentScopes,
  createSetupCommand,
  firstProfileScopes,
  isCurrentSetupAdult,
  normalizeDisplayName,
  setupErrorMessage,
  setupStep,
  slotWithdrawal,
  verificationKey,
  withdrawalKey,
  type Consent,
  type FamilyId,
} from "./profileSetup";

const now = 100;
const notices = {
  noticeVersion: "2026-07-10",
  termsVersion: "2026-07-10",
  privacyPolicyVersion: "2026-07-10",
};
const receipt = { acceptedAt: 10 };
const slot = { expiresAt: 200 };
const grantId = "synthetic_grant" as NonNullable<Consent["grantId"]>;
const authority = { allowed: true, grantId, grantVersion: 3 } as const;
const verified: Consent = {
  grantId,
  version: 3,
  status: "VERIFIED",
  scopes: [...consentScopes],
  expiresAt: 190,
  authority,
};
const input = { notices, receipt, slot, consent: verified, now };

describe("the first profile setup boundary", () => {
  it("requests only child_session and resumes a minimal web grant or a wider grant", () => {
    expect(firstProfileScopes).toEqual(["child_session"]);
    const grants: Consent["scopes"][] = [
      ["child_session"],
      ["chapter_capture", "child_session"],
      [...consentScopes],
    ];
    for (const scopes of grants) {
      expect(setupStep({ ...input, consent: { ...verified, scopes } })).toEqual({
        kind: "activate",
        grant: { grantId, expectedVersion: 3 },
      });
    }
  });

  it("keeps name collection behind a current, scoped, versioned and verified server grant", () => {
    const denied: Consent[] = [
      { ...verified, authority: { allowed: false } },
      { ...verified, authority: { ...authority, grantId: "other" as typeof grantId } },
      { ...verified, authority: { ...authority, grantVersion: 2 } },
      { ...verified, scopes: ["chapter_capture", "submitted_turn_processing", "private_replay"] },
      { ...verified, scopes: [] },
      { ...verified, grantId: null },
      { ...verified, version: null },
      { ...verified, version: 0 },
    ];
    for (const consent of denied) {
      expect(setupStep({ ...input, consent }).kind).toBe("start_verification");
    }
  });

  it("waits for each subscription and treats the adult notice receipt separately", () => {
    for (const partial of [
      { notices: undefined },
      { receipt: undefined },
      { slot: undefined },
      { consent: undefined },
    ]) {
      expect(setupStep({ ...input, ...partial })).toEqual({ kind: "loading" });
    }
    expect(setupStep({ ...input, receipt: null })).toEqual({ kind: "notices_required" });
    expect(setupStep({ ...input, slot: null })).toEqual({ kind: "eligibility", expired: false });
  });

  it.each(Object.keys(notices) as (keyof typeof notices)[])(
    "blocks setup when %s no longer matches the displayed preview",
    (version) => {
      const revised = { ...notices, [version]: "2026-07-11" };
      expect(setupStep({ ...input, notices: revised })).toEqual({ kind: "update_required" });
    },
  );

  it("waits on pending verification and gives an expired attempt a distinct retry", () => {
    const consent: Consent = { ...verified, status: "PENDING", attemptExpiresAt: 125 };
    expect(setupStep({ ...input, consent })).toEqual({ kind: "pending" });
    expect(setupStep({ ...input, consent, now: 125 })).toEqual({
      kind: "start_verification",
      status: "ATTEMPT_EXPIRED",
    });
  });

  it("discards activation at both expiry boundaries", () => {
    expect(setupStep({ ...input, now: 190 })).toEqual({
      kind: "start_verification",
      status: "EXPIRED",
    });
    expect(setupStep({ ...input, now: 200 })).toEqual({ kind: "eligibility", expired: true });
  });

  it.each(["NOT_STARTED", "REJECTED", "REVOKED", "EXPIRED", "SUPERSEDED"] as const)(
    "blocks display name collection for %s consent",
    (status) => {
      expect(setupStep({ ...input, consent: { ...verified, status } })).toEqual({
        kind: "start_verification",
        status,
      });
    },
  );

  it("keeps cached data for a different account hidden during a session change", () => {
    const firstAdult = { authSubject: "synthetic_adult_1" };
    expect(isCurrentSetupAdult("synthetic_adult_1", firstAdult)).toBe(true);
    expect(isCurrentSetupAdult("synthetic_adult_2", firstAdult)).toBe(false);
    expect(isCurrentSetupAdult("synthetic_adult_2", null)).toBe(false);
  });
});

describe("unfinished provisional verification", () => {
  it("keeps verified slot withdrawal beside existing profiles and a denied provider", () => {
    expect(slotWithdrawal({ profileCount: 0, slot, consent: verified, now })).toEqual({
      kind: "available",
      grant: { grantId, expectedVersion: 3 },
      hasProfiles: false,
    });
    for (const profileCount of [1, 3]) {
      expect(slotWithdrawal({ profileCount, slot, consent: verified, now })).toEqual({
        kind: "available",
        grant: { grantId, expectedVersion: 3 },
        hasProfiles: true,
      });
    }
    const providerDenied: Consent = { ...verified, authority: { allowed: false } };
    expect(slotWithdrawal({ profileCount: 2, slot, consent: providerDenied, now })).toEqual({
      kind: "available",
      grant: { grantId, expectedVersion: 3 },
      hasProfiles: true,
    });
  });

  it("stays reachable when changed notices block the first-profile flow", () => {
    const revised = { ...notices, termsVersion: "2026-07-11" };
    expect(setupStep({ ...input, notices: revised })).toEqual({ kind: "update_required" });
    expect(slotWithdrawal({ profileCount: 1, slot, consent: verified, now }).kind).toBe(
      "available",
    );
  });

  it("hides while loading, without an open slot or without a verified grant", () => {
    expect(slotWithdrawal({ profileCount: 1, slot: undefined, consent: undefined, now })).toEqual({
      kind: "loading",
    });
    expect(slotWithdrawal({ profileCount: 1, slot, consent: undefined, now })).toEqual({
      kind: "loading",
    });
    expect(slotWithdrawal({ profileCount: 1, slot: null, consent: verified, now })).toEqual({
      kind: "hidden",
    });
    for (const status of ["NOT_STARTED", "PENDING", "REJECTED", "EXPIRED", "SUPERSEDED"] as const) {
      expect(
        slotWithdrawal({ profileCount: 1, slot, consent: { ...verified, status }, now }),
      ).toEqual({ kind: "hidden" });
    }
    for (const consent of [
      { ...verified, grantId: null },
      { ...verified, version: null },
      { ...verified, version: 0 },
    ]) {
      expect(slotWithdrawal({ profileCount: 1, slot, consent, now })).toEqual({ kind: "hidden" });
    }
  });

  it("confirms a completed withdrawal only when the first-profile flow is not showing", () => {
    const withdrawn: Consent = { ...verified, status: "REVOKED" };
    expect(slotWithdrawal({ profileCount: 2, slot, consent: withdrawn, now })).toEqual({
      kind: "withdrawn",
    });
    expect(slotWithdrawal({ profileCount: 0, slot, consent: withdrawn, now })).toEqual({
      kind: "hidden",
    });
    expect(
      slotWithdrawal({ profileCount: 2, slot, consent: { ...withdrawn, grantId: null }, now }),
    ).toEqual({ kind: "hidden" });
    expect(
      slotWithdrawal({ profileCount: 2, slot: { expiresAt: now }, consent: withdrawn, now }),
    ).toEqual({ kind: "hidden" });
  });

  it("closes at the exact slot expiry but survives the consent's own expiry", () => {
    expect(
      slotWithdrawal({ profileCount: 1, slot, consent: verified, now: slot.expiresAt }),
    ).toEqual({ kind: "hidden" });
    expect(
      slotWithdrawal({ profileCount: 1, slot, consent: verified, now: slot.expiresAt - 1 }).kind,
    ).toBe("available");
    expect(
      slotWithdrawal({
        profileCount: 1,
        slot,
        consent: { ...verified, expiresAt: now },
        now,
      }).kind,
    ).toBe("available");
  });

  it("replaces the confirmation when the family or grant changes", () => {
    const familyA = "family_a" as FamilyId;
    const familyB = "family_b" as FamilyId;
    const grant = { grantId, expectedVersion: 3 };
    expect(withdrawalKey(familyA, grant)).toBe(withdrawalKey(familyA, { ...grant }));
    expect(withdrawalKey(familyA, grant)).not.toBe(withdrawalKey(familyB, grant));
    expect(withdrawalKey(familyA, grant)).not.toBe(
      withdrawalKey(familyA, { ...grant, expectedVersion: 4 }),
    );
  });

  it("ignores a withdrawal that settles after the family changes", async () => {
    const command = createSetupCommand(
      vi.fn().mockReturnValueOnce("withdraw-a").mockReturnValueOnce("withdraw-b"),
    );
    const ticket = command.start()!;
    expect(ticket.requestId).toBe("withdraw-a");
    expect(command.start()).toBeUndefined();
    const applied = vi.fn();
    const pending = Promise.resolve().then(() => {
      if (command.finish(ticket, true)) applied();
    });
    command.cancel();
    const replacement = command.start()!;
    await pending;
    expect(applied).not.toHaveBeenCalled();
    expect(replacement.requestId).toBe("withdraw-b");
    expect(command.finish(replacement, true)).toBe(true);
  });
});

describe("first profile names", () => {
  it("measures 1 through 40 UTF-16 units after trimming", () => {
    expect(normalizeDisplayName("  A  ")).toBe("A");
    const limit = "🌙".repeat(20);
    expect(normalizeDisplayName(`  ${limit}  `)).toBe(limit);
    expect(normalizeDisplayName(limit + "A")).toBeNull();
    expect(normalizeDisplayName(" \t ")).toBeNull();
  });

  it("rejects embedded C0 controls and DEL", () => {
    for (const code of [0, 9, 10, 31, 127]) {
      expect(normalizeDisplayName(`A${String.fromCharCode(code)}B`)).toBeNull();
    }
  });
});

describe("setup command retries", () => {
  it("retains a transport retry ID only within the same expired attempt", () => {
    const familyId = "family" as FamilyId;
    const keyAtExpiry = (attemptExpiresAt: number) => {
      const consent: Consent = { ...verified, status: "PENDING", attemptExpiresAt };
      const step = setupStep({ ...input, consent, now: attemptExpiresAt });
      if (step.kind !== "start_verification") throw new Error("Expected a new attempt");
      return verificationKey(familyId, slot, notices, consent, step.status);
    };
    const newId = vi.fn().mockReturnValueOnce("retry").mockReturnValueOnce("fresh");
    const command = createSetupCommand(newId);
    const key = keyAtExpiry(125);
    const first = command.start()!;
    command.finish(first, false);
    expect(keyAtExpiry(125)).toBe(key);
    const retry = command.start()!;
    expect(retry.requestId).toBe(first.requestId);
    expect(keyAtExpiry(150)).not.toBe(key);
    command.cancel();
    expect(command.start()?.requestId).toBe("fresh");
    expect(command.finish(retry, true)).toBe(false);
  });

  it("deduplicates an in-flight press and reuses a failed command's request ID", () => {
    const newId = vi.fn().mockReturnValueOnce("first-request").mockReturnValueOnce("next-request");
    const command = createSetupCommand(newId);
    const initial = command.start()!;
    expect(command.start()).toBeUndefined();
    expect(command.finish(initial, false)).toBe(true);
    const retry = command.start()!;
    expect(retry.requestId).toBe(initial.requestId);
    expect(command.finish(retry, true)).toBe(true);
    expect(command.start()?.requestId).toBe("next-request");
    expect(newId).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    "ignores late completion (success=%s) after leaving or replacing a scope",
    async (succeeded) => {
      const command = createSetupCommand(
        vi.fn().mockReturnValueOnce("old-request").mockReturnValueOnce("new-request"),
      );
      const initial = command.start()!;
      let settle!: () => void;
      const pending = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const applied = vi.fn();
      const result = pending.then(() => {
        if (command.finish(initial, succeeded)) applied();
      });
      command.cancel();
      const replacement = command.start()!;
      settle();
      await result;
      expect(applied).not.toHaveBeenCalled();
      expect(replacement.requestId).toBe("new-request");
      expect(command.finish(replacement, true)).toBe(true);
    },
  );

  it("allows a new payload after cancelling a failed command", () => {
    const command = createSetupCommand(
      vi.fn().mockReturnValueOnce("first-request").mockReturnValueOnce("changed-input"),
    );
    const first = command.start()!;
    expect(command.finish(first, false)).toBe(true);
    command.cancel();
    expect(command.start()?.requestId).toBe("changed-input");
  });
});

describe("setup mutation errors", () => {
  it("explains unavailable verification and recent authentication denials", () => {
    expect(setupErrorMessage(new ConvexError({ code: "consent_provider_unavailable" }))).toContain(
      "unavailable",
    );
    expect(
      setupErrorMessage(new ConvexError({ code: "recent_authentication_required" })),
    ).toContain("Fresh adult verification");
    expect(setupErrorMessage(new ConvexError({ code: "consent_notice_stale" }))).toContain(
      "notices have changed",
    );
    expect(setupErrorMessage(new ConvexError({ code: "consent_subject_unavailable" }))).toContain(
      "This consent has changed",
    );
  });

  it("redacts unknown error details and arbitrary provider output", () => {
    const fallback = "StoryTime could not finish this step. Try again.";
    expect(setupErrorMessage(new Error("synthetic private details"))).toBe(fallback);
    expect(
      setupErrorMessage(new ConvexError({ code: "synthetic_unknown_code", details: "private" })),
    ).toBe(fallback);
  });

  it("surfaces only the local reverification failure's redacted message", () => {
    const fallback = "StoryTime could not finish this step. Try again.";
    const cancelled = new AdultReverificationError("cancelled");
    expect(setupErrorMessage(cancelled)).toBe(cancelled.message);
    expect(cancelled.message).toContain("cancelled");
    expect(
      setupErrorMessage(
        Object.assign(new Error("synthetic private details"), {
          code: "reverification_unavailable",
        }),
      ),
    ).toBe(fallback);
  });
});
