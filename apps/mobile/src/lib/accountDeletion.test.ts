import { describe, expect, it, vi } from "vitest";
import { createAccountDeletionTransport } from "./accountDeletion";
import { AdultReverificationError, type ReverificationContext } from "./adultReverification";

const context = { userId: "user_fixture", sessionId: "sess_fixture" };
const requestId = "12345678-1234-4abc-8def-123456789abc";
const receipt = { state: "quarantined", version: 1 };
const proof = (digit: string) =>
  `v1.1800000000000.1800000060000.${digit.repeat(32)}.${digit.repeat(64)}`;
const token = (sub: string, sid: string) =>
  `e30.${Buffer.from(JSON.stringify({ sub, sid })).toString("base64url")}.sig`;

function success(value: unknown) {
  return Response.json({ status: "success", value });
}

function setup(environment = "test", usesConvexAudience = false) {
  let active = true;
  let current: ReverificationContext | null = context;
  const bearer = token(context.userId, context.sessionId);
  const getToken = vi.fn<() => Promise<string | null>>().mockResolvedValue(bearer);
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => success(receipt));
  const transport = createAccountDeletionTransport({
    environment,
    convexUrl: "https://storytime-fixture.convex.cloud",
    context,
    getContext: () => current,
    isActive: () => active,
    getToken,
    usesConvexAudience,
    fetch,
  });
  const verify = vi.fn<Parameters<typeof transport.createIntent>[0]>(async (_, send) =>
    send(proof("a")),
  );
  const newId = vi.fn(() => requestId);
  return {
    transport,
    bearer,
    getToken,
    fetch,
    verify,
    newId,
    close: () => {
      active = false;
    },
    switchSession: () => {
      current = { ...context, sessionId: "sess_other" };
    },
  };
}

function body(init: RequestInit | undefined): unknown {
  return JSON.parse(String(init?.body));
}

describe("native account deletion", () => {
  it.each(["eligible", "ownership_required", "membership_review", "unavailable"])(
    "reads server eligibility %s using empty arguments and a fresh Convex token",
    async (state) => {
      const { transport, bearer, fetch, getToken } = setup("development", true);
      fetch.mockResolvedValueOnce(success({ state }));
      await expect(transport.eligibility()).resolves.toEqual({ state });
      expect(getToken).toHaveBeenCalledWith({ skipCache: true });
      const [url, init] = fetch.mock.calls[0] ?? [];
      expect(url).toBe("https://storytime-fixture.convex.cloud/api/query");
      expect(body(init)).toMatchObject({ path: "accountDeletion:eligibility", args: [{}] });
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${bearer}`);
      expect(init?.cache).toBe("no-store");
    },
  );

  it.each(["production", "preview", ""])("disables both transports in %j", async (environment) => {
    const { transport, fetch, getToken, verify, newId } = setup(environment);
    await expect(transport.eligibility()).resolves.toEqual({ state: "unavailable" });
    await expect(transport.createIntent(verify, newId)()).resolves.toEqual({ kind: "unavailable" });
    for (const mock of [fetch, getToken, verify, newId]) expect(mock).not.toHaveBeenCalled();
  });

  it("fails closed on malformed eligibility, request ID or proof", async () => {
    const { transport, fetch, getToken, verify, newId } = setup();
    fetch.mockResolvedValueOnce(success({ state: "eligible", extra: "private" }));
    await expect(transport.eligibility()).resolves.toEqual({ state: "unavailable" });
    await expect(transport.createIntent(verify, () => requestId.toUpperCase())()).resolves.toEqual({
      kind: "unavailable",
    });
    expect(verify).not.toHaveBeenCalled();
    verify.mockImplementationOnce((_, send) => send("malformed"));
    await expect(transport.createIntent(verify, newId)()).resolves.toMatchObject({
      kind: "verification",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["account_deletion_ownership_required", "denied"],
    ["account_deletion_membership_review", "denied"],
    ["child_mode_locked", "denied"],
    ["recent_authentication_required", "verification"],
  ])("handles server refusal %s without exposing server details", async (code, kind) => {
    const { transport, fetch, verify, newId } = setup();
    fetch.mockResolvedValueOnce(
      Response.json({
        status: "error",
        errorData: { code },
        errorMessage: "synthetic private detail",
      }),
    );
    const result = await transport.createIntent(verify, newId)();
    expect(result).toMatchObject({ kind });
    expect(JSON.stringify(result)).not.toContain("synthetic private detail");
  });

  it.each([token("user_other", context.sessionId), token(context.userId, "sess_other")])(
    "denies a Convex token with different session claims",
    async (otherToken) => {
      const { transport, fetch, getToken, verify, newId } = setup();
      getToken.mockResolvedValueOnce(otherToken);
      await expect(transport.createIntent(verify, newId)()).resolves.toEqual({ kind: "denied" });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("honors cancellation and a session change while loading the Convex token", async () => {
    const { transport, fetch, getToken, verify, newId, switchSession, bearer } = setup();
    const submit = transport.createIntent(verify, newId);
    verify.mockRejectedValueOnce(new AdultReverificationError("cancelled"));
    await expect(submit()).resolves.toEqual({ kind: "cancelled" });
    expect(getToken).not.toHaveBeenCalled();
    getToken.mockImplementationOnce(async () => {
      switchSession();
      return bearer;
    });
    await expect(submit()).resolves.toEqual({ kind: "denied" });
    await expect(submit()).resolves.toEqual({ kind: "denied" });
    expect(verify).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("suppresses a receipt once the adult scope closes", async () => {
    const { transport, fetch, verify, newId, close } = setup();
    fetch.mockImplementationOnce(async () => {
      close();
      return success(receipt);
    });
    const submit = transport.createIntent(verify, newId);
    await expect(submit()).resolves.toBeNull();
    await expect(submit()).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reverifies a lost response with a fresh proof and the same request ID", async () => {
    const { transport, fetch, getToken, verify, newId, bearer } = setup();
    const submit = transport.createIntent(verify, newId);
    fetch.mockRejectedValueOnce(new Error("synthetic lost response"));
    const first = submit();
    await expect(submit()).resolves.toBeNull();
    await expect(first).resolves.toEqual({ kind: "unconfirmed" });
    verify.mockImplementationOnce((_, send) => send(proof("b")));
    await expect(submit()).resolves.toEqual({ kind: "accepted", receipt });
    expect(newId).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls.map(([command]) => command)).toEqual([
      { action: "accountDeletion:request", payload: { requestId } },
      { action: "accountDeletion:request", payload: { requestId } },
    ]);
    expect(getToken.mock.calls).toEqual([
      [{ skipCache: true, template: "convex" }],
      [{ skipCache: true, template: "convex" }],
    ]);
    expect(
      fetch.mock.calls.map(([url, init]) => [
        url,
        body(init),
        new Headers(init?.headers).get("authorization"),
      ]),
    ).toEqual(
      ["a", "b"].map((digit) => [
        "https://storytime-fixture.convex.cloud/api/mutation",
        {
          path: "accountDeletion:request",
          format: "convex_encoded_json",
          args: [{ requestId, recentAuthProof: proof(digit) }],
        },
        `Bearer ${bearer}`,
      ]),
    );
  });

  it.each([
    { state: "completed", version: 1 },
    { state: "review_required", version: 1 },
    { ...receipt, version: 2 },
    { ...receipt, extra: true },
  ])("treats malformed receipt %j as unconfirmed", async (value) => {
    const { transport, fetch, verify, newId } = setup();
    fetch.mockResolvedValueOnce(success(value));
    await expect(transport.createIntent(verify, newId)()).resolves.toEqual({ kind: "unconfirmed" });
  });
});
