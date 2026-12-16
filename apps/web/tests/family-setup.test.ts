import { afterEach, describe, expect, it, vi } from "vitest";
import { clerkBackend, loadSetup } from "../app/app/family/convex";
import {
  activationFormKey,
  activationGrant,
  displayedNoticeKey,
  emptyActivationDraft,
  endpoints,
  runSetup,
  sameSession,
  setupRequestId,
  updateActivationDraft,
  verificationStatus,
} from "../app/app/family/model";
import type { Backend, Endpoint, Grant } from "../app/app/family/model";

const { mockAuth } = vi.hoisted(() => ({ mockAuth: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth: mockAuth }));

const now = 1_000;
const family = "family_fixture";
const consentReceipt = { status: "pending", acceptedAt: 900 };
const slot = { expiresAt: 1_500 };
const notices = {
  noticeVersion: "2026-07-10",
  termsVersion: "2026-07-10",
  privacyPolicyVersion: "2026-07-10",
};
const verified = {
  grantId: "grant_fixture",
  version: 3,
  status: "VERIFIED",
  scopes: ["child_session"],
  expiresAt: 1_250,
  authority: { allowed: true, grantId: "grant_fixture", grantVersion: 3 },
} satisfies Grant;
const pending = {
  ...verified,
  status: "PENDING",
  expiresAt: null,
  attemptExpiresAt: 1_100,
  authority: { allowed: false, reason: "not_verified" },
} satisfies Grant;
const notStarted = {
  ...pending,
  grantId: null,
  version: null,
  status: "NOT_STARTED",
} satisfies Grant;
const activation = {
  operation: "activate",
  grantId: "grant_fixture",
  expectedVersion: "3",
  displayName: " Synthetic Sprout ",
};
const startVerification = { operation: "verify", notice: notices.noticeVersion, guardian: "on" };
const proofFixture = "proof_fixture";

function setupBackend(
  responses: Partial<Record<Endpoint, unknown | ((args: Parameters<Backend>[1]) => unknown)>>,
) {
  const records = vi.fn();
  const call: Backend = async (path, args) => {
    records(path, args);
    const response = responses[path];
    return endpoints[path][1].parse(typeof response === "function" ? response(args) : response);
  };
  return { call, records };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("StoryTime family setup authority", () => {
  it("opens the name step only for the live slot and exact verified grant version", () => {
    expect(activationGrant(slot, verified, now)).toEqual({
      grantId: "grant_fixture",
      expectedVersion: 3,
    });
    expect(activationGrant(slot, pending, now)).toBeNull();
    expect(activationGrant(null, verified, now)).toBeNull();
    expect(activationGrant(slot, verified, verified.expiresAt)).toBeNull();
    expect(activationGrant(slot, { ...verified, expiresAt: null }, slot.expiresAt)).toBeNull();
    expect(activationGrant(slot, { ...verified, scopes: [] }, now)).toBeNull();
    expect(
      activationGrant(
        slot,
        { ...verified, authority: { ...verified.authority, grantVersion: 2 } },
        now,
      ),
    ).toBeNull();
    expect(
      activationGrant(
        slot,
        { ...verified, authority: { allowed: false, reason: "policy_changed" } },
        now,
      ),
    ).toBeNull();
  });

  it("shows pending, expiry, policy denial and withdrawal without inferring a provider outcome", () => {
    expect(verificationStatus(pending, now)).toBe("pending");
    expect(verificationStatus(pending, pending.attemptExpiresAt)).toBe("expired");
    expect(verificationStatus(verified, verified.expiresAt)).toBe("expired");
    expect(
      verificationStatus(
        { ...verified, authority: { allowed: false, reason: "policy_changed" } },
        now,
      ),
    ).toBe("unavailable");
    expect(verificationStatus({ ...verified, status: "REVOKED" }, now)).toBe("withdrawn");
  });

  it("rejects family selection outside the authenticated list without querying its records", async () => {
    const { call, records } = setupBackend({
      "users:getCurrent": { _id: "adult_fixture" },
      "families:listMine": [{ _id: family, createdAt: 500 }],
    });
    await expect(loadSetup(call, "other_family")).resolves.toMatchObject({
      denied: true,
      familyId: undefined,
    });
    expect(records.mock.calls.map(([path]) => path)).toEqual([
      "users:getCurrent",
      "families:listMine",
    ]);
  });

  it("retains profile consent and excludes other family profiles when notices cannot load", async () => {
    const { call, records } = setupBackend({
      "users:getCurrent": { _id: "adult_fixture" },
      "families:listMine": [{ _id: family, createdAt: 500 }],
      "consentOps:getCurrent": consentReceipt,
      "childSlots:current": null,
      "consentOps:current": (args: Parameters<Backend>[1]) =>
        args.profileId ? verified : notStarted,
      "profiles:listMine": [
        { _id: "permitted", familyId: family, displayName: "Synthetic one" },
        { _id: "other", familyId: "other_family", displayName: "Synthetic two" },
      ],
    });
    const snapshot = await loadSetup(call);
    expect(snapshot).toMatchObject({
      versions: { ok: false },
      profiles: [{ id: "permitted", consent: { ok: true } }],
    });
    expect(records).not.toHaveBeenCalledWith("consentOps:current", {
      familyId: family,
      profileId: "other",
    });
  });
});

describe("StoryTime activation form hygiene", () => {
  it("binds the activation draft to the exact live slot and verified grant version", () => {
    const key = activationFormKey(slot, verified, now);
    expect(key).toBe(`grant_fixture.3.${slot.expiresAt}`);
    expect(activationFormKey(slot, pending, now)).toBeNull();
    expect(activationFormKey(null, verified, now)).toBeNull();
    expect(activationFormKey(slot, verified, slot.expiresAt)).toBeNull();
    expect(activationFormKey(slot, { ...verified, status: "REVOKED" }, now)).toBeNull();
    expect(activationFormKey({ expiresAt: slot.expiresAt - 1 }, verified, now)).not.toBe(key);
    expect(activationFormKey(slot, { ...verified, version: 4 }, now)).not.toBe(key);
    expect(
      activationFormKey(
        slot,
        { ...verified, authority: { allowed: false, reason: "policy_changed" } },
        now,
      ),
    ).toBeNull();
  });

  it("discards a drafted child name on close and after every settled command", () => {
    const open = updateActivationDraft(emptyActivationDraft, { type: "open" });
    expect(open).toEqual({ editing: true, name: "" });
    const typed = updateActivationDraft(open, { type: "name", value: "Synthetic Sprout" });
    expect(typed).toEqual({ editing: true, name: "Synthetic Sprout" });
    expect(
      updateActivationDraft(emptyActivationDraft, { type: "name", value: "Synthetic Sprout" }),
    ).toEqual(emptyActivationDraft);
    expect(updateActivationDraft(typed, { type: "close" })).toEqual(emptyActivationDraft);
    expect(updateActivationDraft(typed, { type: "settled" })).toEqual(emptyActivationDraft);
    expect(updateActivationDraft(open, { type: "settled" })).toEqual(emptyActivationDraft);
  });

  it("accepts only a valid per-form retry id before falling back to the server request", () => {
    expect(setupRequestId("attempt_1", "fallback")).toBe("attempt_1");
    expect(setupRequestId("has space", "fallback")).toBe("fallback");
    expect(setupRequestId(undefined, "fallback")).toBe("fallback");
    expect(setupRequestId({}, "fallback")).toBe("fallback");
    expect(setupRequestId("bad id", "bad id")).toBeNull();
    expect(setupRequestId("a".repeat(129), "fallback")).toBe("fallback");
    expect(setupRequestId("new\nline", "")).toBeNull();
  });
});

describe("StoryTime family setup recovery commands", () => {
  it("uses a stable per-owner creation key across renders and retries", async () => {
    const { call, records } = setupBackend({
      "users:ensureCurrentAdult": "adult_fixture",
      "families:listMine": [],
      "families:createMine": family,
    });
    await expect(runSetup(call, undefined, "first", { operation: "create" })).resolves.toEqual({
      ok: true,
      familyId: family,
    });
    await expect(runSetup(call, undefined, "new_render", { operation: "create" })).resolves.toEqual(
      { ok: true, familyId: family },
    );
    expect(records.mock.calls.filter(([path]) => path === "families:createMine")).toEqual([
      ["families:createMine", { creationRequestId: "web_first_family_v1" }],
      ["families:createMine", { creationRequestId: "web_first_family_v1" }],
    ]);
  });

  it("binds notice acceptance to the displayed versions and removes readiness after a change", async () => {
    expect(displayedNoticeKey(notices)).toBe("2026-07-10");
    const changed = { ...notices, termsVersion: "2026-08-01" };
    expect(displayedNoticeKey(changed)).toBeNull();
    const accept = {
      operation: "accept",
      notice: notices.noticeVersion,
      recording: "on",
      ai: "on",
      deletion: "on",
    };
    const original = setupBackend({
      "consentOps:noticeVersions": notices,
      "consentOps:acceptCurrentNotices": "receipt_fixture",
    });
    await expect(runSetup(original.call, family, "request", accept)).resolves.toEqual({ ok: true });
    expect(original.records).toHaveBeenCalledWith("consentOps:acceptCurrentNotices", {
      ...notices,
      acceptedRecordingNotice: true,
      acceptedAiProcessingNotice: true,
      acceptedDeletionNotice: true,
    });
    const stale = setupBackend({ "consentOps:noticeVersions": changed });
    await expect(runSetup(stale.call, family, "request", accept)).resolves.toEqual({
      ok: false,
      reason: "stale",
    });
    await expect(runSetup(stale.call, family, "request", startVerification)).resolves.toEqual({
      ok: false,
      reason: "stale",
    });
    expect(stale.records.mock.calls).toEqual([
      ["consentOps:noticeVersions", {}],
      ["consentOps:noticeVersions", {}],
    ]);
  });

  it("sends only eligibility fields before verified consent", async () => {
    const { call, records } = setupBackend({
      "consentOps:noticeVersions": notices,
      "consentOps:getCurrent": consentReceipt,
      "childSlots:begin": slot,
    });
    await expect(
      runSetup(call, family, "request", {
        operation: "eligibility",
        ageBand: "6-8",
        jurisdiction: "US",
        displayName: "ignored",
      }),
    ).resolves.toEqual({ ok: true });
    expect(records).toHaveBeenCalledWith("childSlots:begin", {
      familyId: family,
      ageBand: "6-8",
      jurisdiction: "US",
    });
  });

  it("starts verification only with the receipt and a current eligible slot, without creating a profile", async () => {
    const { call, records } = setupBackend({
      "consentOps:noticeVersions": notices,
      "consentOps:getCurrent": consentReceipt,
      "childSlots:current": slot,
      "consentOps:current": notStarted,
      "consentOps:begin": pending,
    });
    const authorize = vi.fn(async () => proofFixture);
    const expired = await runSetup(
      call,
      family,
      "request",
      startVerification,
      () => slot.expiresAt,
      false,
      authorize,
    );
    expect(expired).toEqual({ ok: false, reason: "stale" });
    expect(records).not.toHaveBeenCalledWith("consentOps:begin", expect.anything());
    await expect(
      runSetup(call, family, "request", startVerification, () => now, false, authorize),
    ).resolves.toEqual({
      ok: true,
    });
    expect(records).toHaveBeenCalledWith("consentOps:begin", {
      familyId: family,
      ...notices,
      scopes: ["child_session"],
      requestId: "request",
      recentAuthProof: proofFixture,
    });
    expect(authorize).toHaveBeenCalledWith("consentOps:begin", {
      familyId: family,
      ...notices,
      scopes: ["child_session"],
      requestId: "request",
    });
    expect(records).not.toHaveBeenCalledWith("profiles:activateFirst", expect.anything());
  });

  it("retries pending and verified provisional grants at exact expiry while the slot stays active", async () => {
    for (const [current, expiry] of [
      [pending, pending.attemptExpiresAt],
      [verified, verified.expiresAt],
    ] as const) {
      const authorize = vi.fn(async () => proofFixture);
      const attempt = setupBackend({
        "consentOps:noticeVersions": notices,
        "consentOps:getCurrent": consentReceipt,
        "childSlots:current": slot,
        "consentOps:current": current,
        "consentOps:begin": pending,
      });
      await expect(
        runSetup(
          attempt.call,
          family,
          "original",
          startVerification,
          () => expiry - 1,
          false,
          authorize,
        ),
      ).resolves.toEqual({ ok: false, reason: "stale" });
      expect(attempt.records).not.toHaveBeenCalledWith("consentOps:begin", expect.anything());
      await expect(
        runSetup(
          attempt.call,
          family,
          "fresh_retry",
          startVerification,
          () => expiry,
          false,
          authorize,
        ),
      ).resolves.toEqual({ ok: true });
      expect(attempt.records).toHaveBeenCalledWith("consentOps:begin", {
        ...notices,
        familyId: family,
        requestId: "fresh_retry",
        scopes: ["child_session"],
        recentAuthProof: proofFixture,
      });
      expect(authorize).toHaveBeenCalledWith("consentOps:begin", {
        ...notices,
        familyId: family,
        requestId: "fresh_retry",
        scopes: ["child_session"],
      });
    }
  });

  it("fails closed when a protected command has no server proof issuer", async () => {
    const { call, records } = setupBackend({
      "consentOps:noticeVersions": notices,
      "consentOps:getCurrent": consentReceipt,
      "childSlots:current": slot,
      "consentOps:current": notStarted,
    });
    await expect(
      runSetup(call, family, "request", startVerification, () => now),
    ).rejects.toMatchObject({ reason: "recent_auth" });
    expect(records).not.toHaveBeenCalledWith("consentOps:begin", expect.anything());
  });

  it("never forwards a name from a pending, expired, or replaced grant", async () => {
    for (const current of [pending, { ...verified, expiresAt: now }, { ...verified, version: 4 }]) {
      const { call, records } = setupBackend({
        "childSlots:current": slot,
        "consentOps:current": current,
      });
      await expect(runSetup(call, family, "request", activation, () => now)).resolves.toEqual({
        ok: false,
        reason: "stale",
      });
      expect(JSON.stringify(records.mock.calls)).not.toContain("Synthetic Sprout");
    }
  });

  it("rejects a verified projection that arrives after the permission expired", async () => {
    let clock = now;
    let settle: (value: Grant) => void = () => undefined;
    const pendingRead = new Promise<Grant>((resolve) => {
      settle = resolve;
    });
    const { call, records } = setupBackend({
      "childSlots:current": slot,
      "consentOps:current": verified,
    });
    const delayConsent: Backend = async (path, args) => {
      if (path === "consentOps:current") await pendingRead;
      return call(path, args);
    };
    const attempt = runSetup(delayConsent, family, "request", activation, () => clock);
    clock = verified.expiresAt;
    settle(verified);
    await expect(attempt).resolves.toEqual({ ok: false, reason: "stale" });
    expect(records).not.toHaveBeenCalledWith("profiles:activateFirst", expect.anything());
  });

  it("recovers a committed activation after a lost response without resending the name", async () => {
    let committed = false;
    const authorize = vi.fn(async () => proofFixture);
    const { call, records } = setupBackend({
      "childSlots:current": () => (committed ? null : slot),
      "consentOps:current": () => (committed ? notStarted : verified),
      "profiles:activateFirst": () => {
        committed = true;
        throw new Error("lost response");
      },
      "profiles:activationStatus": () => (committed ? { profileId: "profile_fixture" } : null),
    });
    await expect(
      runSetup(
        call,
        family,
        "request",
        { ...activation, ageBand: "11-12", verified: true },
        () => now,
        false,
        authorize,
      ),
    ).resolves.toEqual({ ok: true });
    await expect(runSetup(call, family, "request", activation, () => now)).resolves.toEqual({
      ok: true,
    });
    expect(records).toHaveBeenCalledWith("profiles:activateFirst", {
      familyId: family,
      grantId: "grant_fixture",
      expectedVersion: 3,
      requestId: "request",
      displayName: "Synthetic Sprout",
      recentAuthProof: proofFixture,
    });
    expect(authorize).toHaveBeenCalledWith("profiles:activateFirst", {
      familyId: family,
      grantId: "grant_fixture",
      expectedVersion: 3,
      requestId: "request",
      displayName: "Synthetic Sprout",
    });
    expect(records.mock.calls.filter(([path]) => path === "profiles:activateFirst")).toHaveLength(
      1,
    );
    expect(records.mock.calls.filter(([path]) => path === "profiles:activationStatus")).toEqual(
      Array(2).fill([
        "profiles:activationStatus",
        { familyId: family, grantId: "grant_fixture", expectedVersion: 3, requestId: "request" },
      ]),
    );
  });

  it("recovers a committed activation before resending a name over a stale slot projection", async () => {
    let committed = false;
    let statusReads = 0;
    const authorize = vi.fn(async () => proofFixture);
    const { call, records } = setupBackend({
      "childSlots:current": slot,
      "consentOps:current": verified,
      "profiles:activateFirst": () => {
        committed = true;
        throw new Error("lost response");
      },
      "profiles:activationStatus": () => {
        statusReads += 1;
        return statusReads > 1 && committed ? { profileId: "profile_fixture" } : null;
      },
    });

    await expect(
      runSetup(call, family, "request", activation, () => now, false, authorize),
    ).rejects.toThrow("lost response");
    expect(committed).toBe(true);
    await expect(runSetup(call, family, "request", activation, () => now, true)).resolves.toEqual({
      ok: true,
    });

    expect(records.mock.calls.map(([path]) => path)).toEqual([
      "childSlots:current",
      "consentOps:current",
      "profiles:activateFirst",
      "profiles:activationStatus",
      "profiles:activationStatus",
    ]);
    expect(
      records.mock.calls.filter(([, args]) => JSON.stringify(args).includes("Synthetic")),
    ).toHaveLength(1);
    expect(records.mock.calls.filter(([path]) => path === "profiles:activationStatus")).toEqual(
      Array(2).fill([
        "profiles:activationStatus",
        { familyId: family, grantId: "grant_fixture", expectedVersion: 3, requestId: "request" },
      ]),
    );
  });

  it("checks the activation receipt before a retry transmits the child name", async () => {
    const authorize = vi.fn(async () => proofFixture);
    const { call, records } = setupBackend({
      "childSlots:current": slot,
      "consentOps:current": verified,
      "profiles:activationStatus": null,
      "profiles:activateFirst": { profileId: "profile_fixture" },
    });

    await expect(
      runSetup(call, family, "request", activation, () => now, true, authorize),
    ).resolves.toEqual({
      ok: true,
    });
    expect(records.mock.calls.map(([path]) => path)).toEqual([
      "profiles:activationStatus",
      "childSlots:current",
      "consentOps:current",
      "profiles:activateFirst",
    ]);
    expect(
      records.mock.calls.filter(([, args]) => JSON.stringify(args).includes("Synthetic")),
    ).toHaveLength(1);
  });

  it("requires explicit confirmation for withdrawal and keeps it independent of notice versions", async () => {
    const authorize = vi.fn(async () => proofFixture);
    const { call, records } = setupBackend({
      "consentOps:withdraw": {
        ...verified,
        status: "REVOKED",
        authority: { allowed: false, reason: "not_verified" },
      },
    });
    const command = {
      operation: "withdraw",
      grantId: "grant_fixture",
      expectedVersion: 3,
      profileId: "profile_fixture",
    };
    await expect(runSetup(call, family, "request", command)).resolves.toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(records).not.toHaveBeenCalled();
    await expect(
      runSetup(call, family, "request", { ...command, confirm: "on" }, undefined, false, authorize),
    ).resolves.toEqual({ ok: true });
    expect(records.mock.calls).toEqual([
      [
        "consentOps:withdraw",
        {
          familyId: family,
          profileId: "profile_fixture",
          grantId: "grant_fixture",
          expectedVersion: 3,
          requestId: "request",
          recentAuthProof: proofFixture,
        },
      ],
    ]);
  });
});

describe("StoryTime server binding", () => {
  it("rejects old account forms before asking Clerk for a token", async () => {
    const getToken = vi.fn();
    mockAuth.mockResolvedValueOnce({ userId: "adult_new", sessionId: "session_new", getToken });
    expect(sameSession("session_old", undefined)).toBe(false);
    await expect(clerkBackend("session_old")).rejects.toMatchObject({ reason: "account_changed" });
    expect(getToken).not.toHaveBeenCalled();
  });

  it("fails closed on missing configuration and maps provider denial without revealing its response", async () => {
    const getToken = vi.fn().mockResolvedValue("synthetic-token");
    mockAuth.mockResolvedValue({ userId: "adult_fixture", sessionId: "session_fixture", getToken });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", undefined);
    await expect(clerkBackend("session_fixture")).rejects.toMatchObject({ reason: "unavailable" });
    expect(getToken).not.toHaveBeenCalled();
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: "error",
          errorMessage: "synthetic internal detail",
          errorData: { code: "consent_provider_unavailable" },
        }),
        { status: 560 },
      ),
    );
    vi.stubGlobal("fetch", fetcher);
    const call = await clerkBackend("session_fixture", () => "synthetic-verified-token");
    await expect(call("consentOps:begin", { familyId: family })).rejects.toMatchObject({
      reason: "provider",
      message: "provider",
    });
    expect(fetcher).toHaveBeenCalledWith(
      "https://fixture.convex.cloud/api/mutation",
      expect.objectContaining({
        cache: "no-store",
        redirect: "error",
        headers: {
          Authorization: "Bearer synthetic-verified-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          path: "consentOps:begin",
          args: [{ familyId: family }],
          format: "convex_encoded_json",
        }),
      }),
    );
    expect(getToken).not.toHaveBeenCalled();
  });

  it("uses the ordinary Convex session token for reads and refuses to use it for protected writes", async () => {
    const getToken = vi.fn().mockResolvedValue("synthetic-read-token");
    mockAuth.mockResolvedValue({
      userId: "adult_fixture",
      sessionId: "session_fixture",
      sessionClaims: { aud: ["convex"] },
      getToken,
    });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const fetcher = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ status: "success", value: [] })));
    vi.stubGlobal("fetch", fetcher);
    const call = await clerkBackend("session_fixture", () => undefined);

    await expect(call("families:listMine", {})).resolves.toEqual([]);
    await expect(call("consentOps:withdraw", { familyId: family })).rejects.toMatchObject({
      reason: "recent_auth",
    });
    expect(getToken.mock.calls).toEqual([[]]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      "https://fixture.convex.cloud/api/query",
      expect.objectContaining({
        headers: {
          Authorization: "Bearer synthetic-read-token",
          "Content-Type": "application/json",
        },
      }),
    );
  });
});
