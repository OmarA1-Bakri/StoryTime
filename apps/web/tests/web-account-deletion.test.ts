import { auth, reverificationError } from "@clerk/nextjs/server";
import { cookies } from "next/headers";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueWebActionAuthorization } from "../app/api/adult/reverification/issuer";
import {
  readAccountDeletionEligibility,
  submitAccountDeletion,
} from "../app/app/preferences/account-deletion-actions";
import {
  createAccountDeletionIntent,
  type AccountDeletionReceipt,
  type AccountDeletionResult,
} from "../app/app/preferences/account-deletion-model";
import {
  AccountDeletionNotice,
  SignOutControl,
} from "../app/app/preferences/account-deletion-panel";
import { settingsRequest, signOutSettingsSession } from "../app/app/preferences/model";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), reverificationError: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("../app/api/adult/reverification/issuer", () => ({
  issueWebActionAuthorization: vi.fn(),
}));

const sessionId = "sess_first";
const origin = "https://convex.storytime.test";
const requestId = "a1234567-1234-4123-8123-123456789abc";
const payload = { requestId };
const quarantine = { state: "quarantined", version: 1 } as const;
const saved = { ok: true, value: quarantine } as const;
const command = { action: "accountDeletion:request", payload };
const prompt = { clerk_error: { type: "forbidden" } } as ReturnType<typeof reverificationError>;
const issue = vi.mocked(issueWebActionAuthorization);
const getToken = vi.fn();
const getCookie = vi.fn();
const success = (value: unknown) => Response.json({ status: "success", value });
const errorResponse = (code: string) =>
  Response.json(
    {
      status: "error",
      errorData: { code, secret: "private detail" },
      errorMessage: "private detail",
    },
    { status: 560 },
  );

function mockSession(sid: string | null, userId = "adult_fixture") {
  vi.mocked(auth, { partial: true }).mockResolvedValue(
    sid ? { userId, sessionId: sid, getToken } : { userId: null, sessionId: null, getToken },
  );
}

function backend(overrides: Record<string, () => Response | Promise<Response>> = {}) {
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    const { path } = JSON.parse(String(init.body));
    expect(url.origin).toBe(origin);
    expect(init.cache).toBe("no-store");
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toEqual(
      url.pathname === "/api/query"
        ? "Bearer ordinary-token"
        : expect.stringMatching(/^Bearer verified-token/),
    );
    if (overrides[path]) return overrides[path]();
    switch (path) {
      case "childMode:state":
        return success({ state: "adult" });
      case "accountDeletion:eligibility":
        return success({ state: "eligible" });
      case "accountDeletion:request":
        return success(quarantine);
      default:
        throw new Error("Unexpected synthetic backend call");
    }
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", origin);
  mockSession(sessionId);
  getToken.mockResolvedValue("ordinary-token");
  vi.mocked(cookies).mockResolvedValue({ get: getCookie } as unknown as Awaited<
    ReturnType<typeof cookies>
  >);
  vi.mocked(reverificationError).mockReturnValue(prompt);
  issue.mockResolvedValue({
    ok: true,
    convexToken: "verified-token",
    recentAuthProof: "private-proof",
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("protected web account removal", () => {
  it.each(["eligible", "ownership_required", "membership_review", "unavailable"])(
    "projects %s from the exact self-only eligibility query",
    async (state) => {
      const fetch = backend({ "accountDeletion:eligibility": () => success({ state }) });
      await expect(readAccountDeletionEligibility(sessionId)).resolves.toEqual({
        ok: true,
        value: { state },
      });
      expect(
        fetch.mock.calls.map(([url, init]) => [url.pathname, JSON.parse(String(init.body))]),
      ).toEqual([
        ["/api/query", { path: "childMode:state", args: [{}], format: "convex_encoded_json" }],
        [
          "/api/query",
          { path: "accountDeletion:eligibility", args: [{}], format: "convex_encoded_json" },
        ],
        ["/api/query", { path: "childMode:state", args: [{}], format: "convex_encoded_json" }],
      ]);
      expect(issue).not.toHaveBeenCalled();
    },
  );

  it("keeps the proof and verified token server-side and returns only quarantine", async () => {
    const fetch = backend();
    await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual(saved);
    expect(issue.mock.calls).toEqual([[{ command, expectedSession: sessionId }]]);
    expect(fetch.mock.calls).toHaveLength(2);
    const [url, init] = fetch.mock.calls[1];
    expect(url.pathname).toBe("/api/mutation");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer verified-token");
    expect(JSON.parse(String(init.body))).toEqual({
      path: "accountDeletion:request",
      args: [{ requestId, recentAuthProof: "private-proof" }],
      format: "convex_encoded_json",
    });
  });

  it.each(["production", "preview", "staging", ""])(
    "fences both actions with APP_ENV=%j",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment);
      const fetch = backend();
      const unsupported = { ok: false, reason: "unsupported" };
      await expect(readAccountDeletionEligibility(sessionId)).resolves.toEqual(unsupported);
      await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual(unsupported);
      expect(auth).not.toHaveBeenCalled();
      expect(issue).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    { requestId: requestId.toUpperCase() },
    { requestId: requestId + "\n" },
    { requestId: requestId.replace("-4123-", "-5123-") },
    { ...payload, adultUserId: "other_adult" },
    { ...payload, subject: "other_adult" },
    { ...payload, familyId: "other_family" },
    { ...payload, sid: "sess_other" },
    { ...payload, role: "owner" },
    { ...payload, recentAuthProof: "client-proof" },
  ])("rejects a noncanonical or cross-adult payload %j", async (input) => {
    const fetch = backend();
    await expect(submitAccountDeletion(sessionId, input)).resolves.toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(issue).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["sess_other", null])(
    "rejects stale session %j before contacting Convex",
    async (sid) => {
      mockSession(sid);
      const fetch = backend();
      const changed = { ok: false, reason: "account_changed" };
      await expect(readAccountDeletionEligibility(sessionId)).resolves.toEqual(changed);
      await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual(changed);
      expect(issue).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("rejects a replacement session while proof issuance is in progress", async () => {
    const fetch = backend();
    issue.mockImplementationOnce(async () => {
      mockSession("sess_other", "another_adult");
      return { ok: true, recentAuthProof: "private-proof", convexToken: "verified-token" };
    });
    await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual({
      ok: false,
      reason: "account_changed",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("blocks a pending browser handoff before querying or issuing proof", async () => {
    const fetch = backend();
    getCookie.mockReturnValue({ value: "call_fixture." + requestId });
    const locked = { ok: false, reason: "locked" };
    await expect(readAccountDeletionEligibility(sessionId)).resolves.toEqual(locked);
    await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual(locked);
    expect(getCookie).toHaveBeenCalledWith("storytime_handoff_sess_first");
    expect(issue).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("blocks a server-authoritative child lock before issuing proof", async () => {
    const fetch = backend({
      "childMode:state": () =>
        success({
          state: "child",
          lockId: "lock_fixture",
          callId: "call_fixture",
          revision: 1,
          canReturn: false,
        }),
    });
    await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual({
      ok: false,
      reason: "locked",
    });
    expect(issue).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("requests Clerk reverification only when the caller permits prompting", async () => {
    const fetch = backend();
    issue.mockResolvedValue({ ok: false, code: "recent_authentication_required" });
    const stale = { ok: false, reason: "recent_auth" };
    await expect(submitAccountDeletion(sessionId, payload, true)).resolves.toEqual({
      ...prompt,
      ...stale,
    });
    await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual(stale);
    expect(vi.mocked(reverificationError).mock.calls).toEqual([
      [{ level: "first_factor", afterMinutes: 5 }],
    ]);
    expect(fetch.mock.calls.every(([url]) => url.pathname === "/api/query")).toBe(true);
  });

  it.each([
    ["rate_limited", "rate_limited"],
    ["reverification_unavailable", "unavailable"],
    ["reverification_disabled", "unsupported"],
    ["invalid_request", "invalid"],
  ] as const)("maps issuer error %s without a mutation", async (code, reason) => {
    const fetch = backend();
    issue.mockResolvedValue({ ok: false, code });
    await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual({ ok: false, reason });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["account_deletion_ownership_required", "ownership_required"],
    ["account_deletion_membership_review", "membership_review"],
    ["authentication_required", "denied"],
    ["account_deletion_unavailable", "unavailable"],
    ["child_mode_locked", "locked"],
    ["recent_authentication_required", "recent_auth"],
    ["private-unknown-error", "uncertain"],
  ])("redacts backend failure %s", async (code, reason) => {
    backend({ "accountDeletion:request": () => errorResponse(code) });
    await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual({ ok: false, reason });
  });

  it.each([
    { state: "erased", version: 1 },
    { state: "review_required", version: 1 },
    { state: "quarantined", version: 2 },
    { ...quarantine, adultUserId: "other_adult" },
  ])("treats an unexpected receipt as uncertain", async (receipt) => {
    backend({ "accountDeletion:request": () => success(receipt) });
    await expect(submitAccountDeletion(sessionId, payload)).resolves.toEqual({
      ok: false,
      reason: "uncertain",
    });
  });
});

describe("account removal review notice", () => {
  it("shows the frozen status, support, read and sign-out controls during a check", () => {
    vi.stubGlobal("React", { createElement });
    const markup = renderToStaticMarkup(
      createElement(
        AccountDeletionNotice,
        { status: "review_required", checkState: "checking", onCheckStatus: vi.fn() },
        createElement(SignOutControl, { busy: false, failed: true, onSignOut: vi.fn() }),
      ),
    );
    expect(markup).toContain('tabindex="-1">Account removal needs review</h2>');
    expect(markup).toContain("Your StoryTime access is frozen. Account removal is incomplete.");
    expect(markup).toContain('href="/support#contact-support">Contact StoryTime support</a>');
    expect(markup).toContain('aria-disabled="true">Check status</button>');
    expect(markup).toContain('role="status">Checking account removal status…');
    expect(markup).toContain('aria-disabled="false">Sign out of this session</button>');
    expect(markup).toContain('role="alert">StoryTime couldn’t sign you out. Try again.');
    expect(markup).not.toMatch(/Verify and request removal|removal is pending|removal is complete/);
  });

  it("keeps the last review receipt visible and enables another check after failure", () => {
    vi.stubGlobal("React", { createElement });
    const markup = renderToStaticMarkup(
      createElement(AccountDeletionNotice, {
        status: "review_required",
        checkState: "failed",
        onCheckStatus: vi.fn(),
      }),
    );
    expect(markup).toContain("Account removal needs review");
    expect(markup).toContain('aria-disabled="false">Check status</button>');
    expect(markup).toContain('role="alert">StoryTime couldn’t confirm an updated removal status.');
  });

  it("signs out the same frozen session on retry after a failure", async () => {
    let current: string | null = sessionId;
    const navigate = vi.fn();
    const signOut = vi
      .fn<(callback: () => void, options: { sessionId: string }) => Promise<void>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async (callback) => {
        current = null;
        callback();
      });
    const run = settingsRequest(() => current === sessionId);
    const receive = vi.fn();
    const setBusy = vi.fn();
    const attempt = () =>
      run(
        () => signOutSettingsSession(sessionId, () => current, signOut, navigate),
        receive,
        setBusy,
      );
    await attempt();
    expect(receive.mock.calls).toEqual([[{ ok: false, reason: "unavailable" }]]);
    expect(setBusy.mock.calls).toEqual([[true], [false]]);
    expect(navigate).not.toHaveBeenCalled();
    await attempt();
    expect(signOut.mock.calls.map(([, options]) => options)).toEqual([
      { sessionId },
      { sessionId },
    ]);
    expect(receive).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});

describe("web account removal intent", () => {
  it("suppresses duplicate clicks and retries an uncertain reply with the same UUID and a new proof", async () => {
    const receipt = deferred<Response>();
    const sent = deferred<void>();
    const request = vi
      .fn<() => Promise<Response>>()
      .mockImplementationOnce(() => {
        sent.resolve();
        return receipt.promise;
      })
      .mockImplementationOnce(async () => success(quarantine));
    const fetch = backend({ "accountDeletion:request": request });
    issue
      .mockResolvedValueOnce({
        ok: true,
        convexToken: "verified-token-1",
        recentAuthProof: "proof-1",
      })
      .mockResolvedValueOnce({
        ok: true,
        convexToken: "verified-token-2",
        recentAuthProof: "proof-2",
      });
    const uuid = vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(requestId);
    const intent = createAccountDeletionIntent(sessionId, () => sessionId);
    const actions = {
      verify: (attempt: () => Promise<AccountDeletionResult<AccountDeletionReceipt>>) => attempt(),
      refreshSession: vi.fn(),
      request: submitAccountDeletion,
    };
    const first = intent.submit(actions);
    await sent.promise;
    await expect(intent.submit(actions)).resolves.toBeUndefined();
    receipt.resolve(new Response("interrupted reply", { status: 502 }));
    await expect(first).resolves.toEqual({ ok: false, reason: "uncertain" });
    await expect(intent.submit(actions)).resolves.toEqual(saved);
    await expect(intent.submit(actions)).resolves.toBeUndefined();
    expect(uuid).toHaveBeenCalledTimes(1);
    const id = requestId;
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(issue.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        { command: { ...command, payload: { requestId: id } }, expectedSession: sessionId },
      ]),
    );
    expect(
      fetch.mock.calls
        .filter(([url]) => url.pathname === "/api/mutation")
        .map(([, init]) => [
          new Headers(init.headers).get("authorization"),
          JSON.parse(String(init.body)).args,
        ]),
    ).toEqual([
      ["Bearer verified-token-1", [{ requestId: id, recentAuthProof: "proof-1" }]],
      ["Bearer verified-token-2", [{ requestId: id, recentAuthProof: "proof-2" }]],
    ]);
  });

  it("refreshes Clerk after a prompt and prevents a third attempt", async () => {
    const intent = createAccountDeletionIntent(sessionId, () => sessionId);
    const request = vi.fn().mockResolvedValue({ ok: false, reason: "recent_auth" });
    const refreshSession = vi.fn().mockResolvedValue(true);
    await expect(
      intent.submit({
        request,
        refreshSession,
        verify: async (attempt) => {
          await attempt();
          await attempt();
          return attempt();
        },
      }),
    ).resolves.toEqual({ ok: false, reason: "recent_auth" });
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(request.mock.calls).toEqual([
      [sessionId, { requestId: expect.any(String) }, true],
      [sessionId, request.mock.calls[0][1], false],
    ]);
  });

  it("drops an old-session result and refuses to reuse the intent after switching back", async () => {
    let currentSession = sessionId;
    const receipt = deferred<typeof saved>();
    const request = vi.fn(() => receipt.promise);
    const intent = createAccountDeletionIntent(sessionId, () => currentSession);
    const actions = {
      request,
      refreshSession: vi.fn(),
      verify: (attempt: () => Promise<AccountDeletionResult<AccountDeletionReceipt>>) => attempt(),
    };
    const first = intent.submit(actions);
    currentSession = "sess_other";
    receipt.resolve(saved);
    await expect(first).resolves.toBeUndefined();
    currentSession = sessionId;
    await expect(intent.submit(actions)).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not submit a replay if the session changes while Clerk refreshes", async () => {
    let currentSession = sessionId;
    const intent = createAccountDeletionIntent(sessionId, () => currentSession);
    const request = vi.fn().mockResolvedValue({ ok: false, reason: "recent_auth" });
    await expect(
      intent.submit({
        request,
        refreshSession: async () => {
          currentSession = "sess_other";
          return true;
        },
        verify: async (attempt) => {
          await attempt();
          return attempt();
        },
      }),
    ).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
