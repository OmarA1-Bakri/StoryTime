import { auth } from "@clerk/nextjs/server";
import { cookies } from "next/headers";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueWebActionAuthorization } from "../app/api/adult/reverification/issuer";
import {
  bootstrapAccountStatus,
  readAccountStatus,
} from "../app/app/preferences/account-deletion-actions";
import { accountStatusAfterRead } from "../app/app/preferences/account-deletion-model";
import { AccountStatusGate } from "../app/app/preferences/account-status";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("../app/api/adult/reverification/issuer", () => ({ issueWebActionAuthorization: vi.fn() }));
vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ isLoaded: true, sessionId }),
  useClerk: () => ({ session: { id: sessionId } }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/app/preferences",
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("../app/app/child-mode/gate", () => ({
  ChildModeGate: ({ children }: { children: unknown }) => children,
}));
vi.mock("../app/app/child-mode/shell", () => ({
  ModeNotice: ({ title }: { title: string }) => title,
}));

const sessionId = "sess_current";
const origin = "https://convex.storytime.test";
const statusPath = "accountDeletion:status";
const modePath = "childMode:state";
const bootstrapPath = "users:ensureCurrentAdult";
const active = { state: "active" };
const unavailable = { state: "unavailable" };
const quarantine = { state: "quarantined", version: 1 };
const review = { state: "review_required", version: 1 };
const child = {
  state: "child",
  lockId: "lock_fixture",
  callId: "call_fixture",
  revision: 1,
  canReturn: false,
};
const fetcher = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();
const getCookie = vi.fn();
const getToken = vi.fn(async () => "synthetic-convex-token");
const reply = (value: unknown) => Response.json({ status: "success", value });
const errorReply = (errorMessage: string) =>
  Response.json({ status: "error", errorMessage }, { status: 560 });

function setSession(id = sessionId, userId = "adult_fixture") {
  vi.mocked(auth, { partial: true }).mockResolvedValue({
    userId,
    sessionId: id,
    getToken,
  });
}

function paths() {
  return fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)).path);
}

function statusReply(response: Response) {
  fetcher.mockResolvedValueOnce(reply({ state: "adult" })).mockResolvedValueOnce(response);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", origin);
  vi.stubGlobal("fetch", fetcher);
  setSession();
  getCookie.mockReturnValue(undefined);
  vi.mocked(cookies, { partial: true }).mockResolvedValue({ get: getCookie });
  fetcher.mockImplementation(async () => reply({ state: "adult" }));
});

afterEach(() => {
  expect(issueWebActionAuthorization).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("trusted account status", () => {
  it.each([active, unavailable, quarantine, review])(
    "reads $state with no client identifiers",
    async (value) => {
      statusReply(reply(value));
      await expect(readAccountStatus(sessionId)).resolves.toBe(value.state);
      expect(paths()).toEqual([modePath, statusPath, modePath]);
      for (const [url, options] of fetcher.mock.calls) {
        expect(url.href).toBe(`${origin}/api/query`);
        expect(options).toMatchObject({
          method: "POST",
          cache: "no-store",
          redirect: "error",
          headers: { Authorization: "Bearer synthetic-convex-token" },
        });
        expect(JSON.parse(String(options.body))).toMatchObject({ args: [{}] });
      }
      expect(getToken).toHaveBeenCalledWith({ template: "convex" });
    },
  );

  it.each([
    { ...quarantine, version: 2 },
    { ...quarantine, requestId: "private-fixture" },
    { ...review, version: 2 },
    { ...review, reason: "private-fixture" },
    { state: "review_required" },
    { ...active, version: 1 },
    { state: "complete" },
  ])("rejects a malformed status payload %j without attempting bootstrap", async (value) => {
    statusReply(reply(value));
    await expect(bootstrapAccountStatus(sessionId)).resolves.toBe("failed");
    expect(paths()).toEqual([modePath, statusPath]);
  });

  it("preserves unsupported environments without contacting Convex", async () => {
    vi.stubEnv("APP_ENV", "production");
    await expect(bootstrapAccountStatus(sessionId)).resolves.toBe("unsupported");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    "Could not find public function for 'accountDeletion:status'.",
    "[Request ID: deadbeef] Server Error\nCould not find public function for 'accountDeletion:status'",
  ])("preserves a legacy deployment that explicitly reports the missing query", async (message) => {
    statusReply(errorReply(message));
    await expect(readAccountStatus(sessionId)).resolves.toBe("unsupported");
    expect(paths()).toEqual([modePath, statusPath, modePath]);
  });

  it("fails closed on transport errors and unrelated Convex errors", async () => {
    statusReply(errorReply("Could not find public function for 'another:query'."));
    await expect(bootstrapAccountStatus(sessionId)).resolves.toBe("failed");
    fetcher
      .mockResolvedValueOnce(reply({ state: "adult" }))
      .mockRejectedValueOnce(new Error("offline"));
    await expect(bootstrapAccountStatus(sessionId)).resolves.toBe("failed");
    expect(paths()).toEqual([modePath, statusPath, modePath, statusPath]);
  });

  it("does not query status before a pending handoff or while child mode is active", async () => {
    getCookie.mockReturnValueOnce({ value: "call_fixture.a1234567-1234-4123-8123-123456789abc" });
    await expect(readAccountStatus(sessionId)).resolves.toBe("locked");
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(reply(child));
    await expect(readAccountStatus(sessionId)).resolves.toBe("locked");
    expect(paths()).toEqual([modePath]);
  });

  it.each([quarantine, review])(
    "discards $state observed before child mode or a pending handoff",
    async (value) => {
      statusReply(reply(value));
      fetcher.mockResolvedValueOnce(reply(child));
      await expect(readAccountStatus(sessionId)).resolves.toBe("locked");
      statusReply(reply(value));
      getCookie.mockReturnValueOnce(undefined).mockReturnValueOnce({
        value: "call_fixture.a1234567-1234-4123-8123-123456789abc",
      });
      await expect(readAccountStatus(sessionId)).resolves.toBe("locked");
    },
  );

  it.each([quarantine, review])(
    "discards delayed $state when the authenticated adult changes",
    async (value) => {
      let started!: () => void;
      let settle!: (response: Response) => void;
      const arrived = new Promise<void>((resolve) => {
        started = resolve;
      });
      const response = new Promise<Response>((resolve) => {
        settle = resolve;
      });
      fetcher.mockResolvedValueOnce(reply({ state: "adult" })).mockImplementationOnce(() => {
        started();
        return response;
      });
      const pending = readAccountStatus(sessionId);
      await arrived;
      setSession("sess_replacement", "new_adult");
      settle(reply(value));
      await expect(pending).resolves.toBe("failed");
      await expect(readAccountStatus(sessionId)).resolves.toBe("failed");
      expect(paths()).toEqual([modePath, statusPath, modePath]);
    },
  );

  it("uses the ordinary trusted bootstrap once and requires an active reread", async () => {
    statusReply(reply(unavailable));
    fetcher
      .mockResolvedValueOnce(reply({ state: "adult" }))
      .mockResolvedValueOnce(reply("synthetic-adult-id"))
      .mockResolvedValueOnce(reply(active));
    await expect(bootstrapAccountStatus(sessionId)).resolves.toBe("active");
    expect(paths()).toEqual([modePath, statusPath, modePath, bootstrapPath, statusPath, modePath]);
    expect(fetcher.mock.calls[3]?.[0].pathname).toBe("/api/mutation");
    expect(JSON.parse(String(fetcher.mock.calls[3]?.[1].body)).args).toEqual([{}]);
  });

  it("leaves a disabled adult restricted after the trusted bootstrap denies access", async () => {
    statusReply(reply(unavailable));
    fetcher
      .mockResolvedValueOnce(reply({ state: "adult" }))
      .mockResolvedValueOnce(errorReply("adult_identity_inactive"));
    await expect(bootstrapAccountStatus(sessionId)).resolves.toBe("failed");
    expect(paths()).toEqual([modePath, statusPath, modePath, bootstrapPath]);
  });

  it.each([quarantine, review])("never bootstraps $state", async (value) => {
    statusReply(reply(value));
    await expect(bootstrapAccountStatus(sessionId)).resolves.toBe(value.state);
    expect(paths()).toEqual([modePath, statusPath, modePath]);
  });

  it("checks pending, review and unavailable status repeatedly using queries alone", async () => {
    for (const value of [quarantine, review, unavailable]) {
      statusReply(reply(value));
      await expect(readAccountStatus(sessionId)).resolves.toBe(value.state);
    }
    expect(paths()).toEqual([
      modePath,
      statusPath,
      modePath,
      modePath,
      statusPath,
      modePath,
      modePath,
      statusPath,
      modePath,
    ]);
    expect(fetcher.mock.calls.every(([url]) => url.pathname === "/api/query")).toBe(true);
  });
});

describe("browser removal gate after a confirmed receipt", () => {
  it("holds back workspace content on first render while status is unresolved", () => {
    vi.stubGlobal("React", { createElement, Fragment });
    const markup = renderToStaticMarkup(
      createElement(
        AccountStatusGate,
        { sessionId, initialMode: { state: "adult" } },
        "Private workspace fixture",
      ),
    );
    expect(markup).toContain("Checking your adult account");
    expect(markup).not.toContain("Private workspace fixture");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["active", "unsupported", "failed", "unavailable"] as const)(
    "keeps the workspace frozen after a %s reread",
    (status) => {
      expect(accountStatusAfterRead("quarantined", status)).toBe("quarantined");
      expect(accountStatusAfterRead("review_required", status)).toBe("review_required");
    },
  );

  it("updates the receipt on a trusted reread and gives child lock precedence", () => {
    expect(accountStatusAfterRead("quarantined", "review_required")).toBe("review_required");
    expect(accountStatusAfterRead("review_required", "quarantined")).toBe("quarantined");
    expect(accountStatusAfterRead("review_required", "locked")).toBe("locked");
    expect(accountStatusAfterRead(undefined, "active")).toBe("active");
  });
});
