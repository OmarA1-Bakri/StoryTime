import { expect, it, vi } from "vitest";
import type { ReverificationCommand } from "./adultReverification";
import { createProfileDeletionTransport } from "./profileDeletion";

const context = { userId: "user_fixture", sessionId: "sess_fixture" };
const profileId = "profile_fixture";
const payload = { profileId, requestId: "12345678-1234-4abc-8def-123456789abc" };
const proof = `v1.1800000000000.1800000060000.${"a".repeat(32)}.${"b".repeat(64)}`;
const receipt = { status: "quarantined", updatedAt: 101 };
const jwt = (sid: string) =>
  `e30.${Buffer.from(JSON.stringify({ sub: context.userId, sid })).toString("base64url")}.sig`;
const success = (value: unknown) => Response.json({ status: "success", value });

function fixture(environment = "test") {
  let active = true;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const getToken = vi.fn().mockResolvedValue(jwt(context.sessionId));
  const transport = createProfileDeletionTransport({
    environment,
    convexUrl: "https://native-profile-fixture.convex.cloud",
    context,
    getToken,
    usesConvexAudience: false,
    isActive: () => active,
    fetch,
  });
  const verify = vi.fn(
    async (_command: ReverificationCommand, send: (proof: string) => Promise<unknown>) =>
      send(proof),
  );
  return {
    transport,
    fetch,
    verify,
    getToken,
    close: () => {
      active = false;
    },
  };
}

function calls(fetch: ReturnType<typeof fixture>["fetch"]): unknown[] {
  return fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}

it("fails closed outside the sandbox or with a different adult session", async () => {
  const production = fixture("production");
  await expect(production.transport.options()).rejects.toThrow();
  await expect(production.transport.submit(payload, production.verify)).resolves.toEqual({
    kind: "unavailable",
  });
  expect(production.verify).not.toHaveBeenCalled();
  expect(production.getToken).not.toHaveBeenCalled();
  expect(production.fetch).not.toHaveBeenCalled();

  const stale = fixture();
  stale.getToken.mockResolvedValueOnce(jwt("sess_other"));
  await expect(stale.transport.options()).rejects.toThrow();
  expect(stale.fetch).not.toHaveBeenCalled();
});

it("requests only the chosen profile with the matching command proof", async () => {
  const { transport, fetch, verify, getToken } = fixture();
  fetch.mockResolvedValueOnce(success(receipt));
  await expect(transport.submit(payload, verify)).resolves.toEqual({ kind: "accepted", receipt });
  expect(verify.mock.calls).toEqual([
    [{ action: "profileDeletion:request", payload }, expect.any(Function)],
  ]);
  expect(calls(fetch)).toEqual([
    expect.objectContaining({
      path: "profileDeletion:request",
      args: [{ ...payload, recentAuthProof: proof }],
    }),
  ]);
  expect(getToken.mock.calls).toEqual([[{ skipCache: true, template: "convex" }]]);
  expect(fetch.mock.calls[0]?.[1]?.cache).toBe("no-store");
  expect(fetch.mock.calls[0]?.[1]?.redirect).toBe("error");
});

it("checks the exact profile after a lost reply without repeating the mutation", async () => {
  const { transport, fetch, verify } = fixture();
  fetch.mockRejectedValueOnce(new Error("Private diagnostic"));
  fetch.mockResolvedValueOnce(success({ ...receipt, status: "partial" }));
  await expect(transport.submit(payload, verify)).resolves.toEqual({
    kind: "accepted",
    receipt: { ...receipt, status: "partial" },
  });
  expect(calls(fetch)).toEqual([
    expect.objectContaining({ path: "profileDeletion:request" }),
    expect.objectContaining({ path: "profileDeletion:status", args: [{ profileId }] }),
  ]);
});

it("does not send after failed verification, an invalid proof, or loss of adult context", async () => {
  const { transport, verify, fetch, close } = fixture();
  verify.mockRejectedValueOnce(new Error("Private verification diagnostic"));
  await expect(transport.submit(payload, verify)).resolves.toEqual({ kind: "verification" });
  verify.mockImplementationOnce(async (_command, send) => send("invalid"));
  await expect(transport.submit(payload, verify)).resolves.toEqual({ kind: "verification" });
  verify.mockImplementationOnce(async (_command, send) => {
    close();
    return send(proof);
  });
  await expect(transport.submit(payload, verify)).resolves.toEqual({ kind: "cancelled" });
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects malformed options and does not confirm a receipt with private fields", async () => {
  const { transport, fetch, verify } = fixture();
  fetch.mockResolvedValueOnce(
    success({
      profiles: [],
      receipts: [
        { ...receipt, profileId, familyId: "family_fixture", displayName: "Archived name" },
      ],
    }),
  );
  await expect(transport.options()).rejects.toThrow();
  fetch.mockResolvedValueOnce(success({ ...receipt, jobId: "private_job" }));
  fetch.mockResolvedValueOnce(success(null));
  await expect(transport.submit(payload, verify)).resolves.toEqual({ kind: "unconfirmed" });
});

it.each([
  ["profile_deletion_denied", "denied"],
  ["profile_deletion_unavailable", "unavailable"],
  ["recent_authentication_required", "verification"],
] as const)("handles %s without exposing private diagnostics", async (code, kind) => {
  const { transport, fetch, verify } = fixture();
  fetch.mockResolvedValueOnce(
    Response.json({ status: "error", errorData: { code }, errorMessage: "Private diagnostic" }),
  );
  await expect(transport.submit(payload, verify)).resolves.toEqual({ kind });
  expect(fetch).toHaveBeenCalledTimes(1);
});
