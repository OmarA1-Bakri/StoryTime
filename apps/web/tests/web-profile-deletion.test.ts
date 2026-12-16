import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { auth, reverificationError } from "@clerk/nextjs/server";
import { chromium, expect as browserExpect } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { cookies, headers } from "next/headers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { issueWebActionAuthorization } from "../app/api/adult/reverification/issuer";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), reverificationError: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("../app/api/adult/reverification/issuer", () => ({
  issueWebActionAuthorization: vi.fn(),
}));

const sessionId = "sess_profile_fixture";
const origin = "https://storytime.test";
const backendOrigin = "https://fixture.convex.cloud";
const requestId = "a1234567-1234-4123-8123-123456789abc";
const first = {
  profileId: "profile_first_ab1234",
  familyId: "family_first_gh1234",
  displayName: "Synthetic child",
  role: "guardian",
};
const sibling = { ...first, profileId: "profile_sibling_cd5678" };
const payload = { profileId: first.profileId, requestId };
const partial = { status: "partial", updatedAt: 42 };
const quarantined = { status: "quarantined", updatedAt: 41 };
const receipt = { profileId: first.profileId, familyId: first.familyId, ...partial };
const available = { profiles: [first, sibling], receipts: [] };
const listPath = "profileDeletionOptions:list";
const statusPath = "profileDeletion:status";
const requestPath = "profileDeletion:request";
const actionModule = "../app/app/family/profile-deletion-actions";

type Reply = { ok: true; value: unknown } | { ok: false; reason: string };
type Actions = {
  readProfileDeletionOptions: (session: string) => Promise<Reply>;
  readProfileDeletionStatus: (session: string, profileId: unknown) => Promise<Reply>;
  submitProfileDeletion: (session: string, input: unknown, canPrompt?: boolean) => Promise<Reply>;
};

const actions = () => vi.importActual<Actions>(actionModule);
const ok = (value: unknown) => Response.json({ status: "success", value });
const error = (code: string) =>
  Response.json(
    {
      status: "error",
      errorData: { code, private: "private detail" },
      errorMessage: "private detail",
    },
    { status: 560 },
  );

function setSession(id = sessionId) {
  vi.mocked(auth, { partial: true }).mockResolvedValue({
    userId: "user_profile_fixture",
    sessionId: id,
    getToken: vi.fn().mockResolvedValue("ordinary-token"),
  });
}

type Call = { path: string; args: object; authorization: string | null };
function serve(overrides: Record<string, () => Response | Promise<Response>> = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, options: RequestInit) => {
      const { path, args } = JSON.parse(String(options.body));
      expect(new URL(url).href).toBe(
        backendOrigin + (path === requestPath ? "/api/mutation" : "/api/query"),
      );
      expect(options.cache).toBe("no-store");
      expect(options.redirect).toBe("error");
      calls.push({
        path,
        args: args[0],
        authorization: new Headers(options.headers).get("authorization"),
      });
      if (overrides[path]) return overrides[path]();
      if (path === listPath) return ok(available);
      if (path === statusPath) return ok(null);
      if (path === requestPath) return ok(quarantined);
      return error("unexpected_fixture_path");
    }),
  );
  return calls;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_PROFILE_DELETION_POLICY", "synthetic_v1");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", backendOrigin);
  vi.stubEnv("STORYTIME_WEB_ORIGINS", origin);
  setSession();
  vi.mocked(headers).mockResolvedValue(new Headers({ origin, "sec-fetch-site": "same-origin" }));
  vi.mocked(cookies).mockResolvedValue({ get: vi.fn() } as unknown as Awaited<
    ReturnType<typeof cookies>
  >);
  vi.mocked(issueWebActionAuthorization).mockResolvedValue({
    ok: true,
    convexToken: "verified-token",
    recentAuthProof: "fixture-proof",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Profile removal server actions", () => {
  it("denies unsafe environment, origin and session before backend access", async () => {
    const { readProfileDeletionOptions, readProfileDeletionStatus, submitProfileDeletion } =
      await actions();
    const calls = serve();
    vi.stubEnv("APP_ENV", "production");
    expect(await readProfileDeletionOptions(sessionId)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("STORYTIME_PROFILE_DELETION_POLICY", "");
    expect(await submitProfileDeletion(sessionId, payload)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    vi.stubEnv("STORYTIME_PROFILE_DELETION_POLICY", "synthetic_v1");
    vi.mocked(headers).mockResolvedValueOnce(
      new Headers({ origin, "sec-fetch-site": "cross-site" }),
    );
    expect(await readProfileDeletionStatus(sessionId, first.profileId)).toEqual({
      ok: false,
      reason: "denied",
    });
    expect(await submitProfileDeletion("sess_replaced", payload)).toEqual({
      ok: false,
      reason: "account_changed",
    });
    vi.mocked(cookies).mockResolvedValueOnce({
      get: () => ({ value: "call_fixture." + requestId }),
    } as unknown as Awaited<ReturnType<typeof cookies>>);
    expect(await submitProfileDeletion(sessionId, payload)).toEqual({
      ok: false,
      reason: "locked",
    });
    expect(calls).toEqual([]);
    expect(issueWebActionAuthorization).not.toHaveBeenCalled();
  });

  it("uses the guardian options endpoint independently and rereads minimized receipts", async () => {
    const { readProfileDeletionOptions } = await actions();
    const calls = serve({ [listPath]: () => ok({ profiles: [sibling], receipts: [receipt] }) });
    expect(await readProfileDeletionOptions(sessionId)).toEqual({
      ok: true,
      value: { profiles: [sibling], receipts: [receipt] },
    });
    expect(calls).toEqual([{ path: listPath, args: {}, authorization: "Bearer ordinary-token" }]);
  });

  it.each([
    { ...available, receipts: [{ ...receipt, displayName: first.displayName }] },
    { ...available, receipts: [{ ...receipt, status: "complete" }] },
    { ...available, receipts: [{ ...receipt, updatedAt: -1 }] },
    { ...available, profiles: [first, first] },
    { ...available, receipts: [receipt] },
  ])("rejects malformed or contradictory options %#", async (options) => {
    const { readProfileDeletionOptions } = await actions();
    serve({ [listPath]: () => ok(options) });
    expect(await readProfileDeletionOptions(sessionId)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("binds fresh authority and the exact selected sibling to the request", async () => {
    const { submitProfileDeletion } = await actions();
    const calls = serve();
    const chosen = { ...payload, profileId: sibling.profileId };
    expect(await submitProfileDeletion(sessionId, chosen)).toEqual({
      ok: true,
      value: quarantined,
    });
    expect(vi.mocked(issueWebActionAuthorization).mock.calls).toEqual([
      [{ command: { action: requestPath, payload: chosen }, expectedSession: sessionId }],
    ]);
    expect(calls.at(-1)).toEqual({
      path: requestPath,
      args: { ...chosen, recentAuthProof: "fixture-proof" },
      authorization: "Bearer verified-token",
    });
    expect(await submitProfileDeletion(sessionId, { ...chosen, familyId: first.familyId })).toEqual(
      { ok: false, reason: "invalid" },
    );
    expect(
      await submitProfileDeletion(sessionId, { ...chosen, profileId: "outside_scope" }),
    ).toEqual({ ok: false, reason: "denied" });
    expect(issueWebActionAuthorization).toHaveBeenCalledTimes(1);
    expect(calls.filter(({ path }) => path === requestPath)).toHaveLength(1);
  });

  it("prompts once for stale verification and does not mutate after a session change during proof issuance", async () => {
    const { submitProfileDeletion } = await actions();
    const calls = serve();
    vi.mocked(issueWebActionAuthorization).mockResolvedValueOnce({
      ok: false,
      code: "recent_authentication_required",
    });
    expect(await submitProfileDeletion(sessionId, payload, true)).toEqual({
      ok: false,
      reason: "recent_auth",
    });
    expect(reverificationError).toHaveBeenCalledWith({ level: "first_factor", afterMinutes: 5 });
    vi.mocked(issueWebActionAuthorization).mockImplementationOnce(async () => {
      setSession("sess_replaced");
      return { ok: true, convexToken: "verified-token", recentAuthProof: "fixture-proof" };
    });
    expect(await submitProfileDeletion(sessionId, payload, false)).toEqual({
      ok: false,
      reason: "account_changed",
    });
    expect(calls.some(({ path }) => path === requestPath)).toBe(false);
  });

  it("recovers a lost reply using only the selected profile and does not resubmit after quarantine", async () => {
    const { submitProfileDeletion, readProfileDeletionStatus } = await actions();
    let committed = false;
    const calls = serve({
      [requestPath]: () => {
        committed = true;
        throw new Error("private lost response");
      },
      [statusPath]: () => ok(committed ? partial : null),
    });
    const saved = { ok: true, value: partial };
    expect(await submitProfileDeletion(sessionId, payload)).toEqual(saved);
    expect(await readProfileDeletionStatus(sessionId, first.profileId)).toEqual(saved);
    expect(await submitProfileDeletion(sessionId, payload)).toEqual(saved);
    expect(calls.filter(({ path }) => path === requestPath)).toHaveLength(1);
    expect(calls.filter(({ path }) => path === statusPath)).toEqual(
      Array.from({ length: 4 }, () => ({
        path: statusPath,
        args: { profileId: first.profileId },
        authorization: "Bearer ordinary-token",
      })),
    );
  });

  it("keeps an invalid write response uncertain, and maps backend denial without private details", async () => {
    const { submitProfileDeletion } = await actions();
    serve({ [requestPath]: () => ok({ ...partial, jobId: "private-id" }) });
    expect(await submitProfileDeletion(sessionId, payload)).toEqual({
      ok: false,
      reason: "uncertain",
    });
    serve({ [requestPath]: () => error("profile_deletion_denied") });
    expect(await submitProfileDeletion(sessionId, payload)).toEqual({
      ok: false,
      reason: "denied",
    });
  });
});

type FixturePlugin = {
  onResolve(
    options: { filter: RegExp },
    run: ({ path }: { path: string }) => { path: string; namespace: string },
  ): void;
  onLoad(
    options: { filter: RegExp; namespace: string },
    run: ({ path }: { path: string }) => { contents: string },
  ): void;
};
type Bundler = {
  build(options: {
    stdin: { contents: string; loader: "tsx"; resolveDir: string };
    bundle: true;
    write: false;
    jsx: "automatic";
    plugins: { name: string; setup: (build: FixturePlugin) => void }[];
  }): Promise<{ outputFiles: { text: string }[] }>;
};
type BrowserActions = (name: string, args: unknown[]) => unknown;
type FixtureWindow = Window & {
  mountFamily: (options: { owned?: boolean; enabled?: boolean; single?: boolean }) => void;
  setAdultSession: (session: string) => void;
  verificationMode: "cancel" | "repeat";
};

const syntheticModules: Record<string, string> = {
  "@clerk/nextjs": `
    const clerk = { get session() {
      return { id: window.adultSession, getToken: async (options) => {
        await window.syntheticAction("getToken", [options]);
        return "fixture-fresh";
      } };
    } };
    export const useClerk = () => clerk;
    export const useAuth = () => ({ isLoaded: true, sessionId: window.adultSession });
    export const useReverification = (invoke) => async (attempt) => {
      if (window.verificationMode === "cancel") return null;
      const result = await invoke(attempt);
      if (window.verificationMode === "repeat" && result?.reason === "recent_auth") {
        await window.syntheticAction("waitForVerification", []);
        const followUp = await invoke(attempt);
        await window.syntheticAction("verificationSettled", []);
        return followUp;
      }
      return result;
    };
  `,
  "@clerk/nextjs/errors": `export const isReverificationCancelledError = () => false;`,
  "next/navigation": `const router = { refresh: () => window.syntheticAction("refreshRoute", []) }; export const useRouter = () => router;`,
  "next/link": `export default function Link() { return null; }`,
  "./actions": `export const preflightSetupActivation = () => {}; export const submitSetup = () => {};`,
  "./privacy-export": `export const PrivacyExport = () => null;`,
  "./invitation-actions": `
    export const readDelegatedInvitationProfiles = async () =>
      (await window.syntheticAction("delegated", [])) ?? { ok: true, value: { profiles: [] } };
    export const readProfileInvitations = async () => ({ ok: false, reason: "unavailable" });
    export const manageInvitation = () => {}, prepareInvitationIdentity = () => {},
      readInvitationIdentity = async () => ({ ok: false, reason: "unavailable" }),
      recoverInvitationManagement = () => {}, respondToInvitation = () => {};
  `,
  "./profile-deletion-actions": [
    "readProfileDeletionOptions",
    "readProfileDeletionStatus",
    "submitProfileDeletion",
  ]
    .map((name) => `export const ${name} = (...args) => window.syntheticAction("${name}", args);`)
    .join("\n"),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

describe("Mounted Family profile removal", () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;

  beforeAll(async () => {
    const projectRequire = createRequire(import.meta.url);
    const vitestRequire = createRequire(projectRequire.resolve("vitest/package.json"));
    const viteRequire = createRequire(vitestRequire.resolve("vite/package.json"));
    const bundler = viteRequire("esbuild") as Bundler;
    const result = await bundler.build({
      stdin: {
        loader: "tsx",
        resolveDir: fileURLToPath(new URL("../app/app/family/", import.meta.url)),
        contents: `
          import { createRoot } from "react-dom/client";
          import { FamilySetup } from "./family-setup";
          const root = createRoot(document.getElementById("mount"));
          const fixtureSession = ${JSON.stringify(sessionId)};
          const fixtureProfiles = ${JSON.stringify(available.profiles)};
          const unavailable = { ok: false, reason: "unavailable" };
          const renderFamily = ({ owned, enabled = true, single }) => {
            const snapshot = owned ? {
              families: [{ _id: fixtureProfiles[0].familyId, createdAt: 30 }],
              familyId: fixtureProfiles[0].familyId,
              profiles: (single ? fixtureProfiles.slice(0,1) : fixtureProfiles).map(({ profileId, displayName }) =>
                ({ id: profileId, displayName, consent: unavailable })
              ),
              ownedProfiles: { ok: true },
              versions: unavailable,
              receipt: unavailable,
              currentSlot: unavailable,
              currentGrant: unavailable,
              checkedAt: 30,
            } : { families: [], denied: false };
            root.render(<FamilySetup sessionId={fixtureSession} snapshot={snapshot}
              requestId="fixture" canShowInvitations={owned !== undefined} canShowProfileDeletion={enabled} />);
          };
          window.mountFamily = (options) => {
            window.adultSession = fixtureSession;
            window.setAdultSession = (session) => {
              window.adultSession = session;
              renderFamily(options);
            };
            renderFamily(options);
          };
        `,
      },
      bundle: true,
      write: false,
      jsx: "automatic",
      plugins: [
        {
          name: "offline-family-removal",
          setup(build) {
            build.onResolve(
              {
                filter:
                  /^(@clerk\/nextjs(\/errors)?|next\/(navigation|link)|\.\/(actions|privacy-export|invitation-actions|profile-deletion-actions))$/,
              },
              ({ path }) => ({ path, namespace: "fixture" }),
            );
            build.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({
              contents: syntheticModules[path],
            }));
          },
        },
      ],
    });
    bundle = result.outputFiles[0].text;
    browser = await chromium.launch();
  }, 30_000);

  beforeEach(async () => {
    page = await browser.newPage();
    await page.route("**/*", (route) =>
      route.request().url() === origin + "/"
        ? route.fulfill({ contentType: "text/html", body: '<main id="mount"></main>' })
        : route.abort(),
    );
    await page.goto(origin);
  });

  afterEach(async () => {
    await page?.close();
  });
  afterAll(async () => {
    await browser?.close();
  });

  async function mount(
    dispatch: BrowserActions,
    options: Parameters<FixtureWindow["mountFamily"]>[0] = {},
  ) {
    await page.exposeFunction("syntheticAction", dispatch);
    await page.addScriptTag({ content: bundle });
    await page.evaluate(
      (props) => (window as unknown as FixtureWindow).mountFamily(props),
      options,
    );
  }

  it("mounts for a guardian without owned families or invitations and retries loading to an empty state", async () => {
    const pending = deferred<Reply>();
    let reads = 0;
    const dispatch = vi.fn<BrowserActions>((name) => {
      if (name !== "readProfileDeletionOptions") return;
      return ++reads === 1 ? pending.promise : { ok: true, value: { profiles: [], receipts: [] } };
    });
    await mount(dispatch);
    await browserExpect(page.getByText("You don’t have a family space yet.")).toBeVisible();
    const panel = page.getByRole("region", { name: "Child profile removal" });
    await browserExpect(panel.getByRole("status")).toContainText("Checking child profile removal");
    pending.resolve({ ok: false, reason: "unavailable" });
    await browserExpect(panel.getByRole("alert")).toContainText("temporarily unavailable");
    await panel.getByRole("button", { name: "Retry loading removal status" }).click();
    await browserExpect(
      panel.getByText("No child profiles are available to remove."),
    ).toBeVisible();
  });

  it("keeps the feature unmounted when its independent flag is off", async () => {
    const dispatch = vi.fn<BrowserActions>();
    await mount(dispatch, { owned: true, enabled: false });
    await browserExpect(page.getByRole("option")).toHaveCount(2);
    await browserExpect(page.getByRole("region", { name: "Child profile removal" })).toHaveCount(0);
    expect(dispatch.mock.calls.filter(([name]) => name !== "delegated")).toEqual([]);
  });

  it("cancels by keyboard, recovers a lost request, filters stale views and restores a minimized partial receipt after reload", async () => {
    const pending = deferred<Reply>();
    let reloaded = false;
    const dispatch = vi.fn<BrowserActions>((name) => {
      if (name === "readProfileDeletionOptions")
        return {
          ok: true,
          value: reloaded ? { profiles: [sibling], receipts: [receipt] } : available,
        };
      if (name === "submitProfileDeletion") return pending.promise;
      if (name === "readProfileDeletionStatus") return { ok: true, value: partial };
    });
    await mount(dispatch, { owned: true });
    const choose = page.getByRole("button", {
      name: /Review removal.*Assigned guardian.*gh1234.*ab1234/,
    });
    await choose.focus();
    await page.keyboard.press("Enter");
    const confirmation = page.getByRole("group", { name: /Remove Synthetic child.*ab1234/ });
    await browserExpect(confirmation).toContainText("active calls for this profile will end");
    await browserExpect(confirmation).toContainText("replays will become inaccessible");
    await browserExpect(confirmation.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Enter");
    await browserExpect(choose).toBeFocused();
    expect(dispatch.mock.calls.some(([name]) => name === "submitProfileDeletion")).toBe(false);

    await page.keyboard.press("Enter");
    await confirmation.getByRole("button", { name: "Verify and request removal" }).click();
    await browserExpect(
      confirmation.getByRole("button", { name: "Requesting removal…" }),
    ).toBeDisabled();
    await browserExpect(confirmation.getByRole("button", { name: "Cancel" })).toBeDisabled();
    pending.resolve({ ok: false, reason: "uncertain" });

    const panel = page.getByRole("region", { name: "Child profile removal" });
    await browserExpect(
      panel.getByText("Some data is still awaiting removal. Access remains blocked."),
    ).toBeVisible();
    await browserExpect(
      panel.getByRole("heading", { name: "Child profile removal" }),
    ).toBeFocused();
    await browserExpect(choose).toHaveCount(0);
    await browserExpect(
      panel.getByRole("button", { name: /Review removal.*cd5678/ }),
    ).toBeEnabled();
    const ownedProfiles = page.getByRole("region", { name: "Child profiles", exact: true });
    await browserExpect(
      ownedProfiles.getByRole("heading", { name: "Synthetic child" }),
    ).toHaveCount(1);
    await browserExpect(page.getByRole("option")).toHaveCount(1);
    expect(dispatch.mock.calls.filter(([name]) => name === "submitProfileDeletion")).toEqual([
      [
        "submitProfileDeletion",
        [
          sessionId,
          { profileId: first.profileId, requestId: expect.stringMatching(/^[a-f0-9-]{36}$/) },
          true,
        ],
      ],
    ]);
    expect(dispatch.mock.calls.filter(([name]) => name === "readProfileDeletionStatus")).toEqual([
      ["readProfileDeletionStatus", [sessionId, first.profileId]],
    ]);

    reloaded = true;
    await page.reload();
    await page.addScriptTag({ content: bundle });
    await page.evaluate(() => (window as unknown as FixtureWindow).mountFamily({ owned: true }));
    const receiptList = panel
      .getByRole("list")
      .filter({ hasText: "Some data is still awaiting removal" });
    await browserExpect(receiptList).toContainText("…ab1234");
    await browserExpect(receiptList).not.toContainText("Synthetic child");
    await browserExpect(
      ownedProfiles.getByRole("heading", { name: "Synthetic child" }),
    ).toHaveCount(1);
  });

  it("keeps the only child hidden when an empty status lacks fresh authorization", async () => {
    let listed = false;
    await mount(
      (name) => {
        if (name === "readProfileDeletionOptions") {
          const profiles = listed ? [] : [first];
          listed = true;
          return { ok: true, value: { profiles, receipts: [] } };
        }
        if (name === "submitProfileDeletion") return { ok: false, reason: "uncertain" };
        if (name === "readProfileDeletionStatus") return { ok: true, value: null };
      },
      { owned: true, single: true },
    );
    await page.getByRole("button", { name: /Review removal/ }).click();
    await page.getByRole("button", { name: "Verify and request removal" }).click();
    const panel = page.getByRole("region", { name: "Child profile removal" });
    await browserExpect(panel.getByRole("button", { name: "Try again" })).toBeFocused();
    await browserExpect(page.getByText("First child profile")).toHaveCount(0);
    await browserExpect(
      page.getByText("A profile is hidden until its removal status is confirmed."),
    ).toBeVisible();
    await browserExpect(page.getByText(first.displayName)).toHaveCount(0);
    await browserExpect(page.getByRole("option")).toHaveCount(0);
  });

  it.each([true, false])("hides uncertainty until checked, committed=%s", async (committed) => {
    const delegated = deferred<Reply>();
    const status = deferred<Reply>();
    let reads = 0;
    let writes = 0;
    const dispatch = vi.fn<BrowserActions>((name) => {
      if (name === "delegated") return delegated.promise;
      if (name === "readProfileDeletionOptions") return { ok: true, value: available };
      if (name === "submitProfileDeletion") {
        if (++writes === 1) return { ok: false, reason: "uncertain" };
        return writes === 2
          ? { ok: false, reason: "recent_auth" }
          : { ok: true, value: quarantined };
      }
      if (name === "readProfileDeletionStatus")
        return ++reads === 1 ? status.promise : { ok: true, value: committed ? partial : null };
    });
    await mount(dispatch, { owned: committed });
    const panel = page.getByRole("region", { name: "Child profile removal" });
    const choose = panel.getByRole("button", { name: /Review removal.*ab1234/ });
    const verify = panel.getByRole("button", { name: "Verify and request removal" });
    const target = page.locator('option[value="profile_first_ab1234"]');
    await choose.click();
    await verify.click();
    await browserExpect(choose).toHaveCount(0);
    await browserExpect(
      page.getByRole("heading", { name: first.displayName, exact: true }),
    ).toHaveCount(committed ? 2 : 1, { timeout: 1500 });
    status.resolve({ ok: false, reason: "unavailable" });
    const check = panel.getByRole("button", { name: "Try again", exact: true });
    await browserExpect(check).toBeFocused();
    await browserExpect(panel).not.toContainText("Removal requested");
    await browserExpect(
      panel.getByRole("button", { name: /Review removal.*cd5678/ }),
    ).toBeEnabled();
    delegated.resolve({ ok: true, value: { profiles: available.profiles, truncated: true } });
    await browserExpect(
      page.getByText("Showing a limited set of delegated profiles."),
    ).toBeVisible();
    await browserExpect(target).toHaveCount(0);
    await browserExpect(page.getByLabel("Child profile for invitations")).toHaveValue(
      sibling.profileId,
    );
    await check.click();
    if (committed) {
      await browserExpect(panel).toContainText("Some data is still awaiting removal");
      await browserExpect(choose).toHaveCount(0);
      await browserExpect(target).toHaveCount(0);
      expect(writes).toBe(1);
    } else {
      await browserExpect(choose).toBeEnabled();
      await browserExpect(target).toHaveCount(1);
      expect(writes).toBe(1);
      await page.evaluate(() => {
        (window as unknown as FixtureWindow).verificationMode = "repeat";
      });
      await choose.click();
      await verify.click();
      await browserExpect(panel).toContainText("Removal requested");
      const commands = dispatch.mock.calls.filter(([name]) =>
        ["submitProfileDeletion", "getToken"].includes(name),
      );
      const original = commands[0][1][1];
      expect(commands).toEqual([
        commands[0],
        ["submitProfileDeletion", [sessionId, original, true]],
        ["getToken", [{ skipCache: true }]],
        ["submitProfileDeletion", [sessionId, original, false]],
      ]);
      await browserExpect(target).toHaveCount(0);
    }
    expect(reads).toBe(2);
  });

  it("allows a same-target retry after verification cancellation and discards a callback after account replacement", async () => {
    const challenge = deferred<void>();
    const verificationStarted = deferred<void>();
    const verificationSettled = deferred<void>();
    const dispatch = vi.fn<BrowserActions>((name) => {
      if (name === "readProfileDeletionOptions") return { ok: true, value: available };
      if (name === "submitProfileDeletion") return { ok: false, reason: "recent_auth" };
      if (name === "waitForVerification") {
        verificationStarted.resolve();
        return challenge.promise;
      }
      if (name === "verificationSettled") verificationSettled.resolve();
    });
    await mount(dispatch);
    const panel = page.getByRole("region", { name: "Child profile removal" });
    await page.evaluate(() => {
      (window as unknown as FixtureWindow).verificationMode = "cancel";
    });
    await panel.getByRole("button", { name: /Review removal.*cd5678/ }).click();
    await panel.getByRole("button", { name: "Verify and request removal" }).click();
    await browserExpect(panel.getByRole("alert")).toContainText("Adult verification was cancelled");
    expect(dispatch.mock.calls.some(([name]) => name === "submitProfileDeletion")).toBe(false);
    await page.evaluate(() => {
      (window as unknown as FixtureWindow).verificationMode = "repeat";
    });
    await panel.getByRole("button", { name: "Try again" }).click();
    await verificationStarted.promise;
    await page.evaluate(() => (window as unknown as FixtureWindow).setAdultSession("sess_other"));
    await browserExpect(page.getByRole("alert")).toContainText("adult account changed");
    challenge.resolve();
    await verificationSettled.promise;
    await browserExpect(panel).toHaveCount(0);
    expect(
      dispatch.mock.calls.filter(([name]) => ["submitProfileDeletion", "getToken"].includes(name)),
    ).toEqual([
      [
        "submitProfileDeletion",
        [sessionId, { profileId: sibling.profileId, requestId: expect.any(String) }, true],
      ],
    ]);
  });

  it("refreshes the verified session once and retries the same command without prompting again", async () => {
    const dispatch = vi.fn<BrowserActions>((name, args) => {
      if (name === "readProfileDeletionOptions") return { ok: true, value: available };
      if (name === "submitProfileDeletion") {
        return args[2] ? { ok: false, reason: "recent_auth" } : { ok: true, value: quarantined };
      }
    });
    await mount(dispatch);
    const panel = page.getByRole("region", { name: "Child profile removal" });
    await page.evaluate(() => {
      (window as unknown as FixtureWindow).verificationMode = "repeat";
    });
    await panel.getByRole("button", { name: /Review removal.*cd5678/ }).click();
    await panel.getByRole("button", { name: "Verify and request removal" }).click();
    await browserExpect(
      panel.getByText("Removal requested. Access to the profile and its replays is blocked."),
    ).toBeVisible();
    const commands = dispatch.mock.calls.filter(([name]) =>
      ["submitProfileDeletion", "getToken"].includes(name),
    );
    const requested = commands[0]?.[1][1];
    expect(requested).toEqual({ profileId: sibling.profileId, requestId: expect.any(String) });
    expect(commands).toEqual([
      ["submitProfileDeletion", [sessionId, requested, true]],
      ["getToken", [{ skipCache: true }]],
      ["submitProfileDeletion", [sessionId, requested, false]],
    ]);
  });
});
