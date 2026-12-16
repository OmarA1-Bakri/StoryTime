import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

const localRequire = createRequire(import.meta.url);
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url));
type Locator = {
  click(): Promise<void>;
  waitFor(options?: { state: "detached" }): Promise<void>;
  isDisabled(): Promise<boolean>;
};
type Page = {
  setContent(markup: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  setDefaultTimeout(ms: number): void;
  evaluate<T>(fn: () => T): Promise<Awaited<T>>;
  getByText(text: string, options: { exact: boolean }): Locator;
  getByRole(role: string, options: { name: string; exact: boolean }): Locator;
};
type BrowserContext = { newPage(): Promise<Page>; close(): Promise<void> };
type Browser = {
  newContext(options: { offline: boolean }): Promise<BrowserContext>;
  close(): Promise<void>;
};
const { chromium } = webRequire("@playwright/test") as {
  chromium: { launch(options: { args: string[] }): Promise<Browser> };
};

const entry = "virtual:native-profile-deletion";
const fixture = `
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { ProfileManager } from "mounted-profile";
const state = window.removalFixture = {
  sessionId: "sess_fixture", subject: "user_fixture", adult: "user_fixture",
  privacyOnly: false, pending: false, childMode: false, failVerification: false, deny: false,
  holdVerification: false, loseReply: false, dropMutation: false, calls: [], proofs: [], receipts: [],
  profiles: [
    { profileId: "profile_target", familyId: "family_fixture", displayName: "Synthetic name", role: "guardian" },
    { profileId: "profile_sibling", familyId: "family_fixture", displayName: "Synthetic name", role: "guardian" }
  ],
};
const root = createRoot(document.getElementById("root"));
window.IS_REACT_ACT_ENVIRONMENT = true;
window.renderRemovalFixture = () => act(async () => {
  // The production AuthRouter withholds every adult route in committed child mode.
  root.render(state.childMode ? null : createElement(ProfileManager, { privacyOnly: state.privacyOnly }));
});
window.resumeRemovalVerification = () => act(async () => state.release?.());
const okay = (value) => Response.json({ status: "success", value });
window.fetch = async (url, init) => {
  if (!String(url).startsWith("https://native-profile-fixture.convex.cloud/api/")) throw new Error("Unexpected URL");
  const { path, args: [args] } = JSON.parse(init.body);
  state.calls.push({ path, args });
  switch (path) {
    case "profileDeletionOptions:list":
      return okay(state.subject === "user_fixture" ? { profiles: state.profiles, receipts: state.receipts } : { profiles: [], receipts: [] });
    case "profileDeletion:request": {
      if (state.dropMutation) throw new Error("Synthetic request loss");
      if (state.deny) {
        state.profiles = state.profiles.filter((profile) => profile.profileId !== args.profileId);
        return Response.json({ status: "error", errorData: { code: "profile_deletion_denied" }, errorMessage: "Private diagnostic" });
      }
      const profile = state.profiles.find((p) => p.profileId === args.profileId);
      if (!profile) throw new Error("Unexpected target");
      const receipt = { status: "quarantined", updatedAt: 101 };
      state.profiles = state.profiles.filter((p) => p.profileId !== args.profileId);
      state.receipts.push({ ...receipt, profileId: profile.profileId, familyId: profile.familyId });
      if (state.loseReply) throw new Error("Synthetic lost acknowledgment");
      return okay(receipt);
    }
    case "profileDeletion:status": {
      const receipt = state.receipts.find((r) => r.profileId === args.profileId);
      return okay(receipt ? { status: receipt.status, updatedAt: receipt.updatedAt } : null);
    }
    default: throw new Error("Unexpected command");
  }
};
`;

const stubs: Record<string, string> = {
  "@clerk/expo": `
export const useAuth = () => {
  const { sessionId, subject } = window.removalFixture;
  return { isLoaded: true, isSignedIn: true, userId: subject, sessionId,
    getToken: async () => "e30." + btoa(JSON.stringify({ sub: subject, sid: sessionId })).replace(/=+$/, "") + ".sig" };
};`,
  "expo-router": `
import { useLayoutEffect } from "react";
export const useFocusEffect = (callback) => useLayoutEffect(callback, [callback]);
export const Link = ({ children }) => children;`,
  "react-native": `
const listeners = new Set();
export const AppState = {
  currentState: "active",
  addEventListener: (kind, callback) => {
    if (kind === "change") listeners.add(callback);
    return { remove: () => listeners.delete(callback) };
  },
};
window.removalAppState = (state) => {
  AppState.currentState = state;
  for (const listener of listeners) listener(state);
};
export const Platform = { OS: "ios" };`,
  "convex/react": `
import { getFunctionName } from "convex/server";
export const useConvexAuth = () => ({ isAuthenticated: true, isLoading: false });
export const useMutation = () => async () => {};
export function useQuery(ref) {
  switch (getFunctionName(ref)) {
    case "users:getCurrent": return { authSubject: window.removalFixture.adult };
    case "families:listMine": return [];
    default: throw new Error("Unexpected setup query");
  }
}`,
  "../../lib/AuthRouter": `export const useChildModeHandoffPending = () => window.removalFixture.pending;`,
  "../ui/Button": `
import { createElement } from "react";
export const Button = ({ children, disabled, loading, onPress, accessibilityLabel }) =>
  createElement("button", { disabled: disabled || loading, onClick: onPress, "aria-label": accessibilityLabel }, children);`,
  "../ui/Text": `
import { createElement } from "react";
export const Text = ({ children, accessibilityRole }) =>
  createElement(accessibilityRole === "header" ? "h3" : "p", {}, children);`,
  "./SetupControls": `
import { createElement } from "react";
export const SetupCard = ({ children }) => createElement("section", {}, children);
export const SetupStatus = ({ children }) => createElement("p", { role: "status" }, children);
export const SetupQueryBoundary = ({ children }) => children;
export const useSetupCommand = () => ({ status: { kind: "idle" } });`,
  "./Invitations": `export const Invitations = () => null;`,
  "./ConsentSetup": `export const FirstProfileSetup = () => null; export const ProfileConsent = () => null; export const SlotWithdrawal = () => null;`,
  "./PrivacyExport": `export const PrivacyExport = () => null;`,
  "./AdultReverification": `
export const AdultReverificationProvider = ({ children }) => children;
export const useAdultReverification = () => ({
  runWithProof: async (command, send) => {
    const state = window.removalFixture;
    state.proofs.push(command);
    if (state.failVerification) throw new Error("Private verification diagnostic");
    if (state.holdVerification) await new Promise((resolve) => { state.release = resolve; });
    return send("v1.1800000000000.1800000060000." + "a".repeat(32) + "." + "b".repeat(64));
  }
});`,
};

async function bundle() {
  const fromVitest = createRequire(localRequire.resolve("vitest/package.json"));
  const vitePath = join(dirname(fromVitest.resolve("vite/package.json")), "dist/node/index.js");
  const vite = (await import(
    /* @vite-ignore */ pathToFileURL(vitePath).href
  )) as typeof import("vitest/node").Vite;
  const build = await vite.build({
    configFile: false,
    envFile: false,
    esbuild: { jsx: "automatic" },
    define: {
      "process.env.NODE_ENV": JSON.stringify("development"),
      "process.env.EXPO_PUBLIC_APP_ENV": JSON.stringify("test"),
      "process.env.EXPO_PUBLIC_CONVEX_URL": JSON.stringify(
        "https://native-profile-fixture.convex.cloud",
      ),
      "process.env.EXPO_PUBLIC_STORYTIME_API_URL": JSON.stringify(
        "https://native-profile-fixture.example",
      ),
    },
    resolve: { alias: { "react-dom/client": webRequire.resolve("react-dom/client") } },
    logLevel: "error",
    build: { write: false, rollupOptions: { input: entry, output: { format: "iife" } } },
    plugins: [
      {
        name: "native-profile-removal-fixture",
        enforce: "pre",
        resolveId(source) {
          if (source === entry) return "\0" + entry;
          if (source === "mounted-profile")
            return fileURLToPath(new URL("./ProfileManager.tsx", import.meta.url));
          if (Object.hasOwn(stubs, source)) return "\0removal-stub:" + source;
        },
        load(id) {
          if (id === "\0" + entry) return fixture;
          if (id.startsWith("\0removal-stub:")) return stubs[id.slice("\0removal-stub:".length)];
        },
      },
    ],
  });
  if (Array.isArray(build) || !("output" in build)) throw new Error("Expected one fixture bundle");
  const output = build.output.find((part) => part.type === "chunk");
  if (!output) throw new Error("Missing profile removal fixture bundle");
  return output.code;
}

declare global {
  interface Window {
    removalFixture: {
      sessionId: string;
      adult: string;
      subject: string;
      privacyOnly: boolean;
      pending: boolean;
      childMode: boolean;
      failVerification: boolean;
      deny: boolean;
      holdVerification: boolean;
      loseReply: boolean;
      dropMutation: boolean;
      calls: { path: string; args: Record<string, string> }[];
      proofs: { action: string; payload: Record<string, string> }[];
      receipts: { status: string; updatedAt: number }[];
      release?: () => void;
    };
    renderRemovalFixture: () => Promise<void>;
    resumeRemovalVerification: () => Promise<void>;
    removalAppState: (state: string) => void;
  }
}

let browser: Browser;
let context: BrowserContext;
let page: Page;
let script: string;

beforeAll(async () => {
  script = await bundle();
  browser = await chromium.launch({ args: ["--disable-background-networking"] });
}, 30_000);
beforeEach(async () => {
  context = await browser.newContext({ offline: true });
  page = await context.newPage();
  page.setDefaultTimeout(3_500);
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: script });
});
afterEach(async () => {
  await context?.close();
});
afterAll(async () => {
  await browser?.close();
});

const render = () => page.evaluate(() => window.renderRemovalFixture());
const button = (name: string) => page.getByRole("button", { name, exact: true });
const label = (text: string) => page.getByText(text, { exact: true });
const target = "Remove Synthetic name · Guardian · Family ixture · Profile target";
const sibling = "Remove Synthetic name · Guardian · Family ixture · Profile ibling";

it("recovers a lost reply for the selected guardian profile, leaves the sibling selectable, and restores partial status after remount", async () => {
  await page.evaluate(() => {
    window.removalFixture.loseReply = true;
  });
  await render();
  await button(target).click();
  await label(
    "Removing this profile ends its active calls and blocks access to its chapters and replays while removal is processed.",
  ).waitFor();
  await button("Verify and request removal").click();
  await label("Access blocked. Removal is in progress.").waitFor();
  await button(target).waitFor({ state: "detached" });
  await button(sibling).waitFor();
  const commands = await page.evaluate(() => ({
    proofs: window.removalFixture.proofs,
    mutations: window.removalFixture.calls.filter(({ path }) => path === "profileDeletion:request"),
    status: window.removalFixture.calls.filter(({ path }) => path === "profileDeletion:status"),
  }));
  const requestId = commands.proofs[0]?.payload.requestId;
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(commands.proofs).toEqual([
    { action: "profileDeletion:request", payload: { profileId: "profile_target", requestId } },
  ]);
  expect(commands.mutations).toEqual([
    {
      path: "profileDeletion:request",
      args: { profileId: "profile_target", requestId, recentAuthProof: expect.any(String) },
    },
  ]);
  expect(commands.status).toEqual([
    { path: "profileDeletion:status", args: { profileId: "profile_target" } },
  ]);
  await page.evaluate(async () => {
    window.removalFixture.childMode = true;
    await window.renderRemovalFixture();
    window.removalFixture.receipts[0] = {
      ...window.removalFixture.receipts[0]!,
      status: "partial",
      updatedAt: 102,
    };
    window.removalFixture.childMode = false;
    await window.renderRemovalFixture();
  });
  await label("Access blocked. Some data still needs to be removed.").waitFor();
  await label("Family ixture · Profile target").waitFor();
});

it("disables confirmation while verifying and drops it on adult account change", async () => {
  await page.evaluate(() => {
    window.removalFixture.holdVerification = true;
  });
  await render();
  await button(target).click();
  await button("Verify and request removal").click();
  expect(await button("Verify and request removal").isDisabled()).toBe(true);
  await page.evaluate(async () => {
    window.removalFixture.sessionId = "sess_other";
    window.removalFixture.subject = "user_other";
    await window.renderRemovalFixture();
    await window.resumeRemovalVerification();
  });
  await label("Checking the active adult account…").waitFor();
  expect(
    await page.evaluate(() =>
      window.removalFixture.calls.some(({ path }) => path === "profileDeletion:request"),
    ),
  ).toBe(false);
});

it("invalidates verification across background and foreground and refreshes the available profiles", async () => {
  await page.evaluate(() => {
    window.removalFixture.holdVerification = true;
  });
  await render();
  await button(target).click();
  await button("Verify and request removal").click();
  await page.evaluate(async () => {
    window.removalAppState("background");
    window.removalAppState("active");
    await window.resumeRemovalVerification();
  });
  await button(target).waitFor();
  expect(await page.evaluate(() => window.removalFixture.calls.map(({ path }) => path))).toEqual([
    "profileDeletionOptions:list",
    "profileDeletionOptions:list",
  ]);
});

it("can cancel and retry failed verification while pending handoff and privacy-only setup hide the controls", async () => {
  await page.evaluate(() => {
    window.removalFixture.failVerification = true;
  });
  await render();
  await button(target).click();
  await button("Cancel removal").click();
  expect(await page.evaluate(() => window.removalFixture.proofs)).toEqual([]);
  await button(target).click();
  await button("Verify and request removal").click();
  await label("StoryTime couldn’t verify your adult account. Try verifying again.").waitFor();
  expect(
    await page.evaluate(() =>
      window.removalFixture.calls.some(({ path }) => path === "profileDeletion:request"),
    ),
  ).toBe(false);
  await page.evaluate(async () => {
    window.removalFixture.pending = true;
    await window.renderRemovalFixture();
  });
  await label("Child profile removal").waitFor({ state: "detached" });
  await page.evaluate(async () => {
    window.removalFixture.pending = false;
    window.removalFixture.privacyOnly = true;
    await window.renderRemovalFixture();
  });
  await label("Child profile removal").waitFor({ state: "detached" });
});

it("refreshes the authorization list after denial and removes the stale target", async () => {
  await page.evaluate(() => {
    window.removalFixture.deny = true;
  });
  await render();
  await button(target).click();
  await button("Verify and request removal").click();
  await label("StoryTime couldn’t authorize profile removal for this adult.").waitFor();
  await button(target).waitFor({ state: "detached" });
  await button(sibling).waitFor();
  expect(await page.evaluate(() => window.removalFixture.calls.map(({ path }) => path))).toEqual([
    "profileDeletionOptions:list",
    "profileDeletion:request",
    "profileDeletionOptions:list",
  ]);
});

it("checks an unconfirmed request without another mutation and reuses its ID on explicit retry", async () => {
  await page.evaluate(() => {
    window.removalFixture.dropMutation = true;
  });
  await render();
  await button(target).click();
  await button("Verify and request removal").click();
  await label(
    "StoryTime couldn’t confirm the request. Check its status before trying again.",
  ).waitFor();
  await button("Check removal status").click();
  await label(
    "No removal receipt is available. You can verify again to retry the same request.",
  ).waitFor();
  const firstAttempt = await page.evaluate(() =>
    window.removalFixture.calls.filter(({ path }) => path === "profileDeletion:request"),
  );
  expect(firstAttempt).toHaveLength(1);
  await page.evaluate(() => {
    window.removalFixture.dropMutation = false;
  });
  await button("Verify and request removal").click();
  await label("Access blocked. Removal is in progress.").waitFor();
  expect(await page.evaluate(() => window.removalFixture.proofs)).toEqual([
    {
      action: "profileDeletion:request",
      payload: { profileId: "profile_target", requestId: firstAttempt[0]?.args.requestId },
    },
    {
      action: "profileDeletion:request",
      payload: { profileId: "profile_target", requestId: firstAttempt[0]?.args.requestId },
    },
  ]);
});
