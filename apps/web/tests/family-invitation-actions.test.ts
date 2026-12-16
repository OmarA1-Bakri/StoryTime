import { auth } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueWebActionAuthorization } from "../app/api/adult/reverification/issuer";
import {
  manageInvitation,
  readInvitationIdentity,
  readProfileInvitations,
  recoverInvitationManagement,
  respondToInvitation,
} from "../app/app/family/invitation-actions";

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(),
  reverificationError: () => ({ clerkReverification: true }),
}));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("../app/api/adult/reverification/issuer", () => ({ issueWebActionAuthorization: vi.fn() }));

const scope = { familyId: "family_a", profileId: "profile_a" };
const session = "sess_a";
const origin = "https://storytime.test";
const requestId = "12345678-9abc-4def-8123-000000000001";
const command = {
  action: "invitations:createInvitation",
  payload: { profileId: scope.profileId, invitedUserId: "adult_b", requestId },
} as const;
const receipt = {
  action: command.action,
  invitationId: "invite_a",
  requestId,
  status: "pending",
  version: 1,
  expiresAt: 1_900_000_000_000,
};
const code = "a".repeat(64);
const removal = {
  action: "profileMembers:removeMember",
  payload: {
    profileId: scope.profileId,
    memberUserId: "adult_b",
    assignmentId: "assignment_a",
    expectedUpdatedAt: 1_800_000_000_000,
    requestId,
  },
} as const;
const removalReceipt = { ...removal.payload, status: "revoked", revokedAt: 1_900_000_000_000 };
const removalView = {
  role: "owner",
  history: [],
  truncated: false,
  adults: [
    {
      userId: removal.payload.memberUserId,
      assignmentId: removal.payload.assignmentId,
      updatedAt: removal.payload.expectedUpdatedAt,
    },
  ],
};
const getToken = vi.fn();
const fetchConvex = vi.fn<typeof fetch>();
const calls: { path: string; args: unknown; authorization: string | null }[] = [];

function success(value: unknown) {
  return Response.json({ status: "success", value });
}

function error(code: string) {
  return Response.json(
    { status: "error", errorData: { code }, errorMessage: "private provider detail" },
    { status: 560 },
  );
}

function fixture(overrides: Record<string, () => Response> = {}) {
  const endpoints: Record<string, () => Response> = {
    "invitationViews:self": () => success({ userId: "adult_b", ignored: "private" }),
    "profiles:listMine": () =>
      success([{ _id: scope.profileId, familyId: scope.familyId, displayName: "Synthetic" }]),
    "invitationManagers:delegatedProfiles": () => success({ profiles: [], truncated: false }),
    "invitationViews:forProfile": () =>
      success({ role: "owner", history: [], adults: [], truncated: false }),
    "invitations:listPendingInvitations": () => success([]),
    "invitations:commandStatus": () => success(null),
    "profileMembers:removalStatus": () => success(null),
    "invitations:createInvitation": () => success({ ...receipt, token: code }),
    "invitations:acceptInvitation": () =>
      success({
        status: "accepted",
        invitationId: "invite_a",
        membershipId: "member",
        assignmentId: "assignment",
      }),
    "invitations:declineInvitation": () =>
      success({ status: "declined", invitationId: "invite_a" }),
    ...overrides,
  };
  fetchConvex.mockImplementation(async (_url, init) => {
    const { path, args } = JSON.parse(String(init?.body));
    calls.push({
      path,
      args: args[0],
      authorization: new Headers(init?.headers).get("Authorization"),
    });
    if (!endpoints[path]) throw new Error("Unexpected fixture endpoint");
    return endpoints[path]();
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  calls.length = 0;
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_WEB_ORIGINS", origin);
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://synthetic.convex.test");
  vi.stubGlobal("fetch", fetchConvex);
  vi.mocked(headers).mockResolvedValue(new Headers({ origin, "sec-fetch-site": "same-origin" }));
  getToken.mockResolvedValue("ordinary-convex");
  vi.mocked(auth).mockResolvedValue({
    userId: "clerk_a",
    sessionId: session,
    getToken,
  } as unknown as Awaited<ReturnType<typeof auth>>);
  vi.mocked(issueWebActionAuthorization).mockResolvedValue({
    ok: true,
    recentAuthProof: "synthetic-proof",
    convexToken: "verified-convex",
  });
  fixture();
});

describe("Profile assignment removal transport", () => {
  it("requests Clerk reverification without submitting a removal before proof issuance", async () => {
    fixture({ "invitationViews:forProfile": () => success(removalView) });
    vi.mocked(issueWebActionAuthorization).mockResolvedValue({
      ok: false,
      code: "recent_authentication_required",
    });
    expect(await manageInvitation(session, scope, removal, true)).toEqual({
      ok: false,
      reason: "recent_auth",
      clerkReverification: true,
    });
    expect(await manageInvitation(session, scope, removal, false)).toEqual({
      ok: false,
      reason: "recent_auth",
    });
    expect(calls.some(({ path }) => path === removal.action)).toBe(false);
  });

  it("binds the proof and verified token to the exact selected assignment revision", async () => {
    fixture({
      "invitationViews:forProfile": () => success(removalView),
      [removal.action]: () => success(removalReceipt),
    });
    expect(await manageInvitation(session, scope, removal, true)).toEqual({
      ok: true,
      value: { receipt: removalReceipt },
    });
    expect(vi.mocked(issueWebActionAuthorization).mock.calls).toEqual([
      [{ command: removal, expectedSession: session }],
    ]);
    expect(calls.at(-1)).toEqual({
      path: removal.action,
      args: { ...removal.payload, recentAuthProof: "synthetic-proof" },
      authorization: "Bearer verified-convex",
    });
  });

  it("rejects forged scope, changed session, an untrusted origin and a locked adult", async () => {
    expect(
      await manageInvitation(session, { ...scope, profileId: "other" }, removal, true),
    ).toEqual({ ok: false, reason: "invalid" });
    vi.mocked(headers).mockResolvedValueOnce(
      new Headers({ origin: "https://untrusted.test", "sec-fetch-site": "cross-site" }),
    );
    expect(await manageInvitation(session, scope, removal, true)).toEqual({
      ok: false,
      reason: "denied",
    });
    expect(await manageInvitation("sess_changed", scope, removal, true)).toEqual({
      ok: false,
      reason: "account_changed",
    });
    expect(calls).toEqual([]);
    fixture({ "profiles:listMine": () => error("child_mode_locked") });
    expect(await manageInvitation(session, scope, removal, true)).toEqual({
      ok: false,
      reason: "child_mode_locked",
    });
    expect(vi.mocked(issueWebActionAuthorization)).not.toHaveBeenCalled();
  });

  it("refuses delegated removal and stale or mismatched rows before issuing proof", async () => {
    fixture({ "profiles:listMine": () => success([]) });
    expect(await manageInvitation(session, scope, removal, true)).toEqual({
      ok: false,
      reason: "denied",
    });
    expect(await recoverInvitationManagement(session, scope, removal)).toEqual({
      ok: false,
      reason: "denied",
    });
    fixture({ "invitationViews:forProfile": () => success(removalView) });
    for (const mismatch of [
      { assignmentId: "sibling_assignment" },
      { memberUserId: "another_adult" },
      { expectedUpdatedAt: removal.payload.expectedUpdatedAt + 1 },
    ]) {
      expect(
        await manageInvitation(
          session,
          scope,
          {
            ...removal,
            payload: { ...removal.payload, ...mismatch },
          },
          true,
        ),
      ).toEqual({ ok: false, reason: "stale" });
    }
    expect(vi.mocked(issueWebActionAuthorization)).not.toHaveBeenCalled();
    expect(calls.some(({ path }) => path === removal.action)).toBe(false);
  });

  it("recovers a missing acknowledgement and deduplicates after the assignment disappears", async () => {
    let committed = false;
    fixture({
      "invitationViews:forProfile": () =>
        success({ ...removalView, adults: committed ? [] : removalView.adults }),
      "profileMembers:removalStatus": () => success(committed ? removalReceipt : null),
      [removal.action]: () => {
        committed = true;
        return new Response(null, { status: 503 });
      },
    });
    const saved = { ok: true, value: { receipt: removalReceipt } };
    expect(await manageInvitation(session, scope, removal, true)).toEqual(saved);
    expect(await recoverInvitationManagement(session, scope, removal)).toEqual(saved);
    expect(await manageInvitation(session, scope, removal, true)).toEqual(saved);
    expect(calls.filter(({ path }) => path === removal.action)).toHaveLength(1);
    expect(calls.filter(({ path }) => path === "profileMembers:removalStatus")).toEqual(
      Array.from({ length: 4 }, () => ({
        path: "profileMembers:removalStatus",
        args: { familyId: scope.familyId, requestId },
        authorization: "Bearer ordinary-convex",
      })),
    );
  });

  it.each([
    { requestId: "12345678-9abc-4def-8123-000000000002" },
    { profileId: "other_profile" },
    { memberUserId: "other_adult" },
    { assignmentId: "other_assignment" },
    { expectedUpdatedAt: 0 },
    { status: "active" },
    { revokedAt: -1 },
    { unexpected: true },
  ])("refuses malformed or unrelated receipts %#", async (mismatch) => {
    let attempted = false;
    const wrongReceipt = { ...removalReceipt, ...mismatch };
    fixture({
      "invitationViews:forProfile": () => success(removalView),
      "profileMembers:removalStatus": () => success(attempted ? wrongReceipt : null),
      [removal.action]: () => {
        attempted = true;
        return success(wrongReceipt);
      },
    });
    expect(await manageInvitation(session, scope, removal, true)).toEqual({
      ok: false,
      reason: "uncertain",
    });
    expect(await recoverInvitationManagement(session, scope, removal)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it.each([
    ["member_removal_denied", "denied"],
    ["member_removal_invalid", "invalid"],
    ["member_removal_stale", "stale"],
    ["member_removal_request_conflict", "stale"],
    ["recent_authentication_required", "recent_auth"],
    ["member_removal_unavailable", "uncertain"],
  ])("normalizes %s without a success claim", async (code, reason) => {
    fixture({
      "invitationViews:forProfile": () => success(removalView),
      [removal.action]: () => error(code),
    });
    expect(await manageInvitation(session, scope, removal, true)).toEqual({ ok: false, reason });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Family invitation server actions", () => {
  it("reads the self ID and records accept or decline without any family or profile lookup", async () => {
    expect(await readInvitationIdentity(session)).toEqual({
      ok: true,
      value: { userId: "adult_b" },
    });
    expect(await respondToInvitation(session, "accept", ` ${code.toUpperCase()} `)).toEqual({
      ok: true,
      value: "accepted",
    });
    expect(await respondToInvitation(session, "decline", code)).toEqual({
      ok: true,
      value: "declined",
    });
    expect(calls.map(({ path, args }) => [path, args])).toEqual([
      ["invitationViews:self", {}],
      ["invitations:acceptInvitation", { token: code }],
      ["invitations:declineInvitation", { token: code }],
    ]);
  });

  it("rejects an invalid code, cross-origin request, changed session, and disabled environment before Convex access", async () => {
    expect(await respondToInvitation(session, "accept", "invalid")).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await readInvitationIdentity("sess_elsewhere")).toEqual({
      ok: false,
      reason: "account_changed",
    });
    vi.mocked(headers).mockResolvedValueOnce(
      new Headers({ origin, "sec-fetch-site": "cross-site" }),
    );
    expect(await manageInvitation(session, scope, command, true)).toEqual({
      ok: false,
      reason: "denied",
    });
    vi.stubEnv("APP_ENV", "production");
    expect(await respondToInvitation(session, "decline", code)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(calls).toEqual([]);
    expect(issueWebActionAuthorization).not.toHaveBeenCalled();
  });

  it("returns stable recipient errors for expired, invalid and locked requests", async () => {
    fixture({ "invitations:acceptInvitation": () => error("invitation_expired") });
    expect(await respondToInvitation(session, "accept", code)).toEqual({
      ok: false,
      reason: "invitation_expired",
    });
    fixture({ "invitations:acceptInvitation": () => error("invitation_denied") });
    expect(await respondToInvitation(session, "accept", code)).toEqual({
      ok: false,
      reason: "denied",
    });
    fixture({ "invitationViews:self": () => error("child_mode_locked") });
    expect(await readInvitationIdentity(session)).toEqual({
      ok: false,
      reason: "child_mode_locked",
    });
  });

  it("denies tampered scope and stale invitation versions before asking for verification", async () => {
    expect(
      await manageInvitation(session, { ...scope, familyId: "family_b" }, command, true),
    ).toEqual({ ok: false, reason: "denied" });
    expect(
      await manageInvitation(
        session,
        scope,
        {
          action: "invitations:revokeInvitation",
          payload: { invitationId: "some_invite", expectedVersion: 2, requestId },
        },
        true,
      ),
    ).toEqual({ ok: false, reason: "stale" });
    expect(issueWebActionAuthorization).not.toHaveBeenCalled();
  });

  it("binds a fresh proof to the canonical command and returns only the checked receipt and code", async () => {
    expect(await manageInvitation(session, scope, command, true)).toEqual({
      ok: true,
      value: { receipt, code },
    });
    expect(issueWebActionAuthorization).toHaveBeenCalledTimes(1);
    expect(issueWebActionAuthorization).toHaveBeenCalledWith({
      command,
      expectedSession: session,
    });
    expect(calls.at(-1)).toEqual({
      path: command.action,
      args: { ...command.payload, recentAuthProof: "synthetic-proof" },
      authorization: "Bearer verified-convex",
    });
    expect(
      calls.slice(0, -1).every(({ authorization }) => authorization === "Bearer ordinary-convex"),
    ).toBe(true);
  });

  it("prompts only on an allowed first verification attempt and issues no mutation without proof", async () => {
    vi.mocked(issueWebActionAuthorization).mockResolvedValue({
      ok: false,
      code: "recent_authentication_required",
    });
    expect(await manageInvitation(session, scope, command, true)).toEqual({
      ok: false,
      reason: "recent_auth",
      clerkReverification: true,
    });
    expect(await manageInvitation(session, scope, command, false)).toEqual({
      ok: false,
      reason: "recent_auth",
    });
    expect(calls.some(({ path }) => path === command.action)).toBe(false);
  });

  it("uses the selected pending version for revoke and replacement", async () => {
    const pending = {
      invitationId: "invite_a",
      profileId: scope.profileId,
      invitedUserId: "adult_b",
      role: "approved_adult",
      status: "pending",
      expiresAt: receipt.expiresAt,
      version: 4,
    };
    const payload = {
      invitationId: pending.invitationId,
      expectedVersion: pending.version,
      requestId,
    };
    const revoked = {
      action: "invitations:revokeInvitation",
      invitationId: pending.invitationId,
      version: 5,
      requestId,
      status: "revoked",
    };
    const replaced = {
      ...receipt,
      action: "invitations:resendInvitation",
      invitationId: "invite_next",
      replacedInvitationId: pending.invitationId,
    };
    fixture({
      "invitations:listPendingInvitations": () => success([pending]),
      "invitations:revokeInvitation": () => success({ ...revoked, token: code }),
      "invitations:resendInvitation": () => success({ ...replaced, token: code }),
    });
    expect(
      await manageInvitation(session, scope, { action: revoked.action, payload }, true),
    ).toEqual({ ok: true, value: { receipt: revoked } });
    expect(
      await manageInvitation(session, scope, { action: replaced.action, payload }, true),
    ).toEqual({ ok: true, value: { receipt: replaced, code } });
    expect(
      calls
        .filter(({ path }) => path === revoked.action || path === replaced.action)
        .map(({ args }) => args),
    ).toEqual([
      { ...payload, recentAuthProof: "synthetic-proof" },
      { ...payload, recentAuthProof: "synthetic-proof" },
    ]);
  });

  it("recovers a lost acknowledgement by original family and request ID without a token", async () => {
    let committed = false;
    fixture({
      "invitations:createInvitation": () => {
        committed = true;
        throw new Error("disconnected");
      },
      "invitations:commandStatus": () => success(committed ? { ...receipt, token: code } : null),
    });
    expect(await manageInvitation(session, scope, command, true)).toEqual({
      ok: true,
      value: { receipt },
    });
    expect(await recoverInvitationManagement(session, scope, command)).toEqual({
      ok: true,
      value: { receipt },
    });
    expect(calls.filter(({ path }) => path === command.action)).toHaveLength(1);
    expect(
      calls.filter(({ path }) => path === "invitations:commandStatus").map(({ args }) => args),
    ).toEqual(Array.from({ length: 3 }, () => ({ familyId: scope.familyId, requestId })));
  });

  it("keeps uncertain writes on the original request when the receipt is missing or malformed", async () => {
    fixture({ "invitations:createInvitation": () => success({ ...receipt, requestId: "wrong" }) });
    expect(await manageInvitation(session, scope, command, true)).toEqual({
      ok: false,
      reason: "uncertain",
    });
    expect(await recoverInvitationManagement(session, scope, command)).toEqual({
      ok: true,
      value: null,
    });
    expect(calls.filter(({ path }) => path === command.action)).toHaveLength(1);
  });

  it("reads only a verified delegated profile and suppresses owner-only access projections", async () => {
    fixture({
      "profiles:listMine": () => success([]),
      "invitationManagers:delegatedProfiles": () =>
        success({ profiles: [{ ...scope, displayName: "Synthetic" }], truncated: false }),
      "invitationViews:forProfile": () =>
        success({
          role: "guardian",
          history: [
            {
              invitationId: "invite_a",
              invitedUserId: "adult_b",
              status: "accepted",
              updatedAt: 1,
            },
          ],
          adults: [{ userId: "private", assignmentId: "private", updatedAt: 2 }],
          truncated: false,
        }),
    });
    const view = await readProfileInvitations(session, scope);
    expect(view).toMatchObject({
      ok: true,
      value: { role: "guardian", history: [{ status: "accepted" }], adults: [], pending: [] },
    });
    expect(await readProfileInvitations(session, { ...scope, profileId: "private" })).toEqual({
      ok: false,
      reason: "denied",
    });
  });
});
