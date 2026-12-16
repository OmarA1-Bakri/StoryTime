import { describe, expect, it, vi } from "vitest";
import {
  createInvitationTransport,
  invitationFailure,
  normalizeInvitationAdultId,
  normalizeInvitationCode,
  type InvitationCommand,
  type MemberRemovalCommand,
} from "./invitations";

const context = { userId: "user_fixture", sessionId: "sess_fixture" };
const requestId = "12345678-1234-4abc-8def-123456789abc";
const proof = `v1.1800000000000.1800000060000.${"a".repeat(32)}.${"b".repeat(64)}`;
const code = "ab".repeat(32);
const create: InvitationCommand = {
  action: "invitations:createInvitation",
  payload: { profileId: "profile_fixture", invitedUserId: "adult_recipient", requestId },
};
const receipt = {
  action: create.action,
  invitationId: "invite_fixture",
  status: "pending",
  version: 1,
  expiresAt: 1_800_000_000_000,
  requestId,
};
const removal: MemberRemovalCommand = {
  action: "profileMembers:removeMember",
  payload: {
    profileId: "profile_fixture",
    memberUserId: "adult_recipient",
    assignmentId: "assignment_fixture",
    expectedUpdatedAt: 100,
    requestId,
  },
};
const removed = { ...removal.payload, status: "revoked", revokedAt: 101 };

const jwt = (sub: string, sid: string) =>
  `e30.${Buffer.from(JSON.stringify({ sub, sid })).toString("base64url")}.sig`;
const success = (value: unknown) => Response.json({ status: "success", value });

function fixture() {
  let active = true;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const getToken = vi.fn().mockResolvedValue(jwt(context.userId, context.sessionId));
  const transport = createInvitationTransport({
    context,
    convexUrl: "https://invitations-fixture.convex.cloud",
    isActive: () => active,
    usesConvexAudience: false,
    getToken,
    fetch,
  });

  return {
    transport,
    fetch,
    getToken,
    close: () => {
      active = false;
    },
  };
}

const body = (init?: RequestInit): unknown => JSON.parse(String(init?.body));

describe("native invitation transport", () => {
  it("reads the adult's own ID without family or profile arguments", async () => {
    const { transport, fetch, getToken } = fixture();
    fetch.mockResolvedValueOnce(success({ userId: "adult_self" }));
    await expect(transport.self()).resolves.toEqual({ userId: "adult_self" });
    expect(getToken).toHaveBeenCalledWith({ skipCache: true, template: "convex" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://invitations-fixture.convex.cloud/api/query");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${jwt(context.userId, context.sessionId)}`,
    );
    expect(init?.cache).toBe("no-store");
    expect(body(init)).toMatchObject({ path: "invitationViews:self", args: [{}] });
  });

  it("uses the exact management action and flat proof args, then recovers with the original request ID only", async () => {
    const { transport, fetch } = fixture();
    const started = vi.fn();
    fetch.mockRejectedValueOnce(new Error("synthetic lost acknowledgment"));
    fetch.mockResolvedValueOnce(success(receipt));
    await expect(transport.manage(create, proof, started)).rejects.toThrow();
    await expect(transport.status("family_fixture", create)).resolves.toEqual(receipt);
    expect(started).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.map(([, init]) => body(init))).toMatchObject([
      { path: create.action, args: [{ ...create.payload, recentAuthProof: proof }] },
      { path: "invitations:commandStatus", args: [{ familyId: "family_fixture", requestId }] },
    ]);
  });

  it("validates versioned revoke and replacement receipts against the same command", async () => {
    const { transport, fetch } = fixture();
    const invitationId = "old_invite";
    const payload = { invitationId, expectedVersion: 7, requestId };
    const revoke = { action: "invitations:revokeInvitation", payload } as const;
    const replace = { action: "invitations:resendInvitation", payload } as const;
    fetch.mockResolvedValueOnce(
      success({ action: revoke.action, status: "revoked", invitationId, requestId, version: 8 }),
    );
    await expect(transport.manage(revoke, proof, vi.fn())).resolves.toMatchObject({ version: 8 });
    fetch.mockResolvedValueOnce(
      success({
        ...receipt,
        action: replace.action,
        replacedInvitationId: invitationId,
        token: code,
      }),
    );
    await expect(transport.manage(replace, proof, vi.fn())).resolves.toMatchObject({ token: code });
    expect(fetch.mock.calls.map(([, init]) => body(init))).toMatchObject([
      { path: revoke.action, args: [{ ...payload, recentAuthProof: proof }] },
      { path: replace.action, args: [{ ...payload, recentAuthProof: proof }] },
    ]);
  });

  it("rejects an invalid request ID or proof before dispatch", async () => {
    const { transport, fetch } = fixture();
    const started = vi.fn();
    await expect(
      transport.manage(
        { ...create, payload: { ...create.payload, requestId: "invalid" } },
        proof,
        started,
      ),
    ).rejects.toThrow();
    await expect(transport.manage(create, "synthetic-invalid", started)).rejects.toThrow();
    expect(started).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects unexpected fields, leaked recovery codes and mismatched receipts", async () => {
    const { transport, fetch } = fixture();
    fetch.mockResolvedValueOnce(success({ userId: "adult_self", token: code }));
    await expect(transport.self()).rejects.toThrow();
    fetch.mockResolvedValueOnce(success({ ...receipt, token: code }));
    await expect(transport.status("family_fixture", create)).rejects.toThrow();
    fetch.mockResolvedValueOnce(
      success({ ...receipt, requestId: "12345678-1234-4abc-8def-123456789abd", token: code }),
    );
    await expect(transport.manage(create, proof, vi.fn())).rejects.toThrow();
  });

  it("rejects a cross-profile pending row", async () => {
    const { transport, fetch } = fixture();
    fetch.mockResolvedValueOnce(
      success({ role: "owner", history: [], adults: [], truncated: false }),
    );
    fetch.mockResolvedValueOnce(
      success([
        {
          status: "pending",
          role: "approved_adult",
          invitationId: "invite_fixture",
          invitedUserId: "adult_recipient",
          invitedByUserId: "adult_owner",
          profileId: "other_profile",
          version: 1,
          createdAt: 100,
          updatedAt: 100,
          expiresAt: 200,
        },
      ]),
    );
    await expect(transport.profile("profile_fixture")).rejects.toThrow();
  });

  it("uses only the normalized code for accept and decline and checks the response action", async () => {
    const { transport, fetch } = fixture();
    expect(normalizeInvitationCode(` ${code.toUpperCase()} `)).toBe(code);
    expect(normalizeInvitationCode("https://example.invalid")).toBeNull();
    expect(normalizeInvitationAdultId("adult@example.invalid")).toBeNull();
    expect(normalizeInvitationAdultId(" adult_fixture ")).toBe("adult_fixture");
    fetch.mockResolvedValueOnce(
      success({
        invitationId: "inv",
        status: "accepted",
        membershipId: "member",
        assignmentId: "assigned",
      }),
    );
    await expect(transport.redeem("accept", code)).resolves.toMatchObject({ status: "accepted" });
    fetch.mockResolvedValueOnce(success({ invitationId: "inv", status: "declined" }));
    await expect(transport.redeem("decline", code)).resolves.toMatchObject({ status: "declined" });
    fetch.mockResolvedValueOnce(success({ invitationId: "inv", status: "declined" }));
    await expect(transport.redeem("accept", code)).rejects.toThrow();
    expect(fetch.mock.calls.map(([, init]) => body(init))).toMatchObject([
      { path: "invitations:acceptInvitation", args: [{ token: code }] },
      { path: "invitations:declineInvitation", args: [{ token: code }] },
      { path: "invitations:acceptInvitation", args: [{ token: code }] },
    ]);
  });

  it.each([
    ["invitation_expired", "expired"],
    ["invitation_recipient_mismatch", "denied"],
    ["invitation_token_invalid", "invalid"],
  ])("normalizes server error %s", async (codeName, expected) => {
    const { transport, fetch } = fixture();
    fetch.mockResolvedValueOnce(
      Response.json({
        status: "error",
        errorData: { code: codeName },
        errorMessage: "synthetic detail",
      }),
    );
    await expect(transport.redeem("accept", code).catch(invitationFailure)).resolves.toBe(expected);
  });

  it("blocks a switched account before sending the private token", async () => {
    const { transport, fetch, getToken } = fixture();
    getToken.mockResolvedValueOnce(jwt(context.userId, "different_session"));
    await expect(transport.redeem("accept", code).catch(invitationFailure)).resolves.toBe(
      "cancelled",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("drops an in-flight reply after scope closes", async () => {
    const { transport, fetch, close } = fixture();
    fetch.mockImplementationOnce(async () => {
      close();
      return success({ ...receipt, token: code });
    });
    await expect(transport.manage(create, proof, vi.fn()).catch(invitationFailure)).resolves.toBe(
      "cancelled",
    );
  });

  it("sends the verified removal tuple and recovers only by family and request ID", async () => {
    const { transport, fetch } = fixture();
    const dispatch = vi.fn();
    fetch.mockRejectedValueOnce(new Error("synthetic lost acknowledgment"));
    fetch.mockResolvedValueOnce(success(removed));
    await expect(transport.removeMember(removal, proof, dispatch)).rejects.toThrow();
    await expect(transport.removalStatus("family_fixture", removal)).resolves.toEqual(removed);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([, init]) => body(init))).toMatchObject([
      { path: removal.action, args: [{ ...removal.payload, recentAuthProof: proof }] },
      { path: "profileMembers:removalStatus", args: [{ familyId: "family_fixture", requestId }] },
    ]);
  });

  it.each([
    { profileId: "profile_sibling" },
    { memberUserId: "adult_other" },
    { assignmentId: "assignment_sibling" },
    { expectedUpdatedAt: 101 },
    { requestId: "12345678-1234-4abc-8def-123456789abd" },
    { revokedAt: -1 },
    { status: "active" },
    { token: code },
  ])("rejects a removal receipt with mismatched or unexpected fields: %o", async (mismatch) => {
    const { transport, fetch } = fixture();
    fetch.mockResolvedValueOnce(success({ ...removed, ...mismatch }));
    fetch.mockResolvedValueOnce(success({ ...removed, ...mismatch }));
    await expect(transport.removeMember(removal, proof, vi.fn())).rejects.toThrow();
    await expect(transport.removalStatus("family_fixture", removal)).rejects.toThrow();
  });

  it("validates the proof and assignment revision before dispatch and drops switched-session status", async () => {
    const { transport, fetch, getToken, close } = fixture();
    const dispatch = vi.fn();
    await expect(
      transport.removeMember(
        { ...removal, payload: { ...removal.payload, expectedUpdatedAt: 0.5 } },
        proof,
        dispatch,
      ),
    ).rejects.toThrow();
    await expect(transport.removeMember(removal, "invalid-proof", dispatch)).rejects.toThrow();
    getToken.mockResolvedValueOnce(jwt(context.userId, "different_session"));
    await expect(
      transport.removeMember(removal, proof, dispatch).catch(invitationFailure),
    ).resolves.toBe("cancelled");
    expect(fetch).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(success(null));
    await expect(transport.removalStatus("family_fixture", removal)).resolves.toBeNull();
    fetch.mockImplementationOnce(async () => {
      close();
      return success(removed);
    });
    await expect(
      transport.removalStatus("family_fixture", removal).catch(invitationFailure),
    ).resolves.toBe("cancelled");
  });

  it.each([
    ["member_removal_denied", "denied"],
    ["member_removal_invalid", "denied"],
    ["member_removal_stale", "changed"],
    ["member_removal_request_conflict", "changed"],
    ["recent_authentication_required", "verification"],
    ["member_removal_unavailable", "unavailable"],
  ])("normalizes removal error %s", async (codeName, expected) => {
    const { transport, fetch } = fixture();
    fetch.mockResolvedValueOnce(
      Response.json({
        status: "error",
        errorData: { code: codeName },
        errorMessage: "Private detail",
      }),
    );
    await expect(
      transport.removeMember(removal, proof, vi.fn()).catch(invitationFailure),
    ).resolves.toBe(expected);
  });
});
