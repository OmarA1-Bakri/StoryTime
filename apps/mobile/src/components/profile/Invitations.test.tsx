import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const localRequire = createRequire(import.meta.url);
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url));
// Use the existing web browser harness without adding Playwright to the native bundle.
type Locator = {
  click(): Promise<void>;
  dblclick(): Promise<void>;
  count(): Promise<number>;
  fill(value: string): Promise<void>;
  getAttribute(name: string): Promise<string | null>;
  inputValue(): Promise<string>;
  waitFor(options?: { state: "detached" }): Promise<void>;
  first(): Locator;
  locator(selector: string): Locator;
  getByRole(role: string, options: { name: string; exact?: boolean }): Locator;
};
type Page = {
  setDefaultTimeout(ms: number): void;
  setContent(markup: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  evaluate<T, P = undefined>(fn: (arg: P) => T, arg?: P): Promise<Awaited<T>>;
  waitForFunction(fn: () => boolean): Promise<unknown>;
  getByText(text: string, options: { exact: boolean }): Locator;
  getByRole(role: string, options: { name: string; exact?: boolean }): Locator;
};
type BrowserContext = { newPage(): Promise<Page>; close(): Promise<void> };
type Browser = {
  newContext(options: { offline: boolean }): Promise<BrowserContext>;
  close(): Promise<void>;
};
const { chromium } = webRequire("@playwright/test") as {
  chromium: { launch(options: { args: string[] }): Promise<Browser> };
};
const entry = "virtual:native-invitations-fixture";
const code = "ab".repeat(32);

const fixture = `
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { ProfileManager } from "native-profile";
const state = window.invitationFixture = {
  owner: false, privacyOnly: false, locked: false, sessionId: "sess_fixture",
  pending: false, calls: [], proofs: [], loseReply: false, holdReply: false, expired: false, delegated: false
};
const root = createRoot(document.getElementById("root"));
window.IS_REACT_ACT_ENVIRONMENT = true;
window.renderInvitationFixture = () => act(async () => {
  root.render(createElement(ProfileManager, { privacyOnly: state.privacyOnly }));
});
const expiresAt = Date.now() + 3600000;
const okay = (value) => Response.json({ status: "success", value });
const denied = (code) => Response.json({
  status: "error", errorData: { code }, errorMessage: "Synthetic private detail"
});
window.fetch = async (url, opts) => {
  if (!String(url).startsWith("https://native-invitation-fixture.convex.cloud/api/")) throw new Error("Unexpected URL");
  const { path, args: [args] } = JSON.parse(opts.body);
  state.calls.push({ path, args });
  switch (path) {
    case "invitationViews:self": return okay({ userId: "adult_fixture" });
    case "invitationManagers:delegatedProfiles":
      return okay({ profiles: state.delegated ? [
        { profileId: "profile_delegated", familyId: "family_delegated", displayName: "Delegated fixture" }
      ] : [], truncated: false });
    case "invitationViews:forProfile": {
      if (args.profileId === "profile_fixture" && state.ownerLost) return denied("capability_denied");
      const guardian = args.profileId === "profile_delegated";
      const sibling = args.profileId === "profile_sibling";
      const adults = state.seedAdults && !guardian && (sibling || !state.removed) ? [{
        userId: "adult_fixture", assignmentId: sibling ? "assignment_sibling" : "assignment_fixture",
        updatedAt: sibling ? 200 : state.revision ?? 100
      }] : [];
      const history = !sibling && !guardian && state.removed ? [{
        invitationId: "invite_accepted", invitedUserId: "adult_fixture", status: "revoked", updatedAt: 300
      }] : [];
      return okay({ role: guardian ? "guardian" : "owner", history, adults, truncated: false });
    }
    case "invitations:listPendingInvitations":
      return okay(state.pending ? [{
        invitationId: state.invitationId, profileId: "profile_fixture", invitedUserId: "adult_fixture",
        invitedByUserId: "owner_fixture", role: "approved_adult", status: "pending",
        createdAt: expiresAt - 3600000, updatedAt: expiresAt - 3600000, expiresAt, version: 1
      }] : []);
    case "invitations:createInvitation":
    case "invitations:resendInvitation": {
      state.pending = true;
      state.invitationId = path === "invitations:createInvitation" ? "inv_fixture" : "inv_replacement";
      state.receipt = { action: path, invitationId: state.invitationId, requestId: args.requestId, status: "pending", version: 1, expiresAt };
      if (args.invitationId) state.receipt.replacedInvitationId = args.invitationId;
      if (state.holdReply) await new Promise((resolve) => { state.release = resolve; });
      if (state.loseReply) throw new Error("Synthetic lost acknowledgment");
      return okay({ ...state.receipt, token: "ab".repeat(32) });
    }
    case "invitations:commandStatus": return okay(state.receipt);
    case "profileMembers:removeMember": {
      if (state.removalError) return denied(state.removalError);
      if (state.ownerLost) return denied("member_removal_denied");
      if ((state.revision ?? 100) !== args.expectedUpdatedAt) return denied("member_removal_stale");
      const { recentAuthProof, ...payload } = args;
      state.removalReceipt = { ...payload, status: "revoked", revokedAt: 300 };
      state.removed = true;
      if (state.holdReply) await new Promise((resolve) => { state.release = resolve; });
      if (state.loseReply) throw new Error("Synthetic lost removal acknowledgment");
      return okay(state.removalReceipt);
    }
    case "profileMembers:removalStatus":
      if (state.ownerLost) return denied("member_removal_denied");
      if (state.statusUnavailable) return denied("member_removal_unavailable");
      return okay(state.removalReceipt ?? null);
    case "invitations:revokeInvitation":
      state.pending = false;
      return okay({ action: path, invitationId: args.invitationId, requestId: args.requestId, status: "revoked", version: args.expectedVersion + 1 });
    case "invitations:acceptInvitation":
      if (state.expired) return Response.json({
        status: "error", errorData: { code: "invitation_expired" }, errorMessage: "Synthetic private detail"
      });
      return okay({ invitationId: "inv_fixture", status: "accepted", membershipId: "membership_fixture", assignmentId: "assignment_fixture" });
    case "invitations:declineInvitation":
      return okay({ invitationId: "inv_fixture", status: "declined" });
    default: throw new Error("Unexpected command");
  }
};
`;

const stubs: Record<string, string> = {
  "@clerk/expo": `
const getToken = async () => {
  const { sessionId } = window.invitationFixture;
  return "e30." + btoa(JSON.stringify({ sub: "user_fixture", sid: sessionId })).replace(/=+$/, "") + ".sig";
};
export const useAuth = () => ({
  isLoaded: true, isSignedIn: true, userId: "user_fixture", getToken,
  sessionId: window.invitationFixture.sessionId, sessionClaims: { aud: "convex" }
});`,
  "expo-router": `
import { useLayoutEffect } from "react";
export const useFocusEffect = (callback) => useLayoutEffect(callback, [callback]);
export const Link = ({ children }) => children;`,
  "react-native": `
export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
export const Platform = { OS: "web" };
export const AccessibilityInfo = { setAccessibilityFocus() {} };
export const findNodeHandle = () => null;`,
  "convex/react": `
import { getFunctionName } from "convex/server";
export const useConvexAuth = () => ({ isAuthenticated: true, isLoading: false });
export const useMutation = () => async () => {};
export function useQuery(ref) {
  switch (getFunctionName(ref)) {
    case "users:getCurrent": return { authSubject: "user_fixture" };
    case "families:listMine": return window.invitationFixture.owner ? [{ _id: "family_fixture" }] : [];
    case "profiles:listMine": return window.invitationFixture.owner ? [
      { _id: "profile_fixture", familyId: "family_fixture", displayName: "Synthetic profile", ageBand: "6-8" },
      ...(window.invitationFixture.sibling ? [
        { _id: "profile_sibling", familyId: "family_fixture", displayName: "Sibling profile", ageBand: "6-8" }
      ] : [])
    ] : [];
    default: throw new Error("Unexpected setup query");
  }
}`,
  "../../lib/AuthRouter": `export const useChildModeHandoffPending = () => window.invitationFixture.locked;`,
  "../ui/Button": `
import { createElement } from "react";
export const Button = ({ children, disabled, loading, onPress, accessibilityLabel, ref }) =>
  createElement("button", { ref, disabled: disabled || loading, onClick: onPress, "aria-label": accessibilityLabel }, children);`,
  "../ui/Text": `
import { createElement } from "react";
export const Text = ({ children, accessibilityLabel, accessibilityRole, selectable }) =>
  createElement(accessibilityRole === "header" ? "h3" : "div", { "aria-label": accessibilityLabel, "data-selectable": selectable }, children);`,
  "./SetupControls": `
import { Component, createElement } from "react";
export const SetupCard = ({ children }) => createElement("section", {}, children);
export const SetupStatus = ({ children }) => createElement("p", { role: "status" }, children);
export const SetupField = ({ value, editable, onChangeText, accessibilityLabel }) =>
  createElement("input", { value, disabled: editable === false, "aria-label": accessibilityLabel, onChange: (event) => onChangeText(event.target.value) });
export const useSetupCommand = () => ({ status: { kind: "idle" } });
export class SetupQueryBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.message : this.props.children; }
}`,
  "./ConsentSetup": `
import { createElement } from "react";
export const FirstProfileSetup = () => null;
export const ProfileConsent = () => createElement("p", {}, "Parental consent");
export const SlotWithdrawal = () => null;`,
  "./PrivacyExport": `
import { createElement } from "react";
export const PrivacyExport = () => createElement("p", {}, "Privacy export");`,
  "./AdultReverification": `
export const AdultReverificationProvider = ({ children }) => children;
export const useAdultReverification = () => ({
  runWithProof: async (command, send) => {
    window.invitationFixture.proofs.push(command);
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
  const profile = fileURLToPath(new URL("./ProfileManager.tsx", import.meta.url));
  const build = await vite.build({
    configFile: false,
    envFile: false,
    esbuild: { jsx: "automatic" },
    define: {
      "process.env.NODE_ENV": JSON.stringify("development"),
      "process.env.EXPO_PUBLIC_CONVEX_URL": JSON.stringify(
        "https://native-invitation-fixture.convex.cloud",
      ),
    },
    resolve: { alias: { "react-dom/client": webRequire.resolve("react-dom/client") } },
    logLevel: "error",
    build: {
      write: false,
      minify: false,
      rollupOptions: { input: entry, output: { format: "iife" } },
    },
    plugins: [
      {
        name: "native-invitation-fixtures",
        enforce: "pre",
        resolveId(source) {
          if (source === entry) return "\0" + entry;
          if (source === "native-profile") return profile;
          if (Object.hasOwn(stubs, source)) return "\0invite-stub:" + source;
        },
        load(id) {
          if (id === "\0" + entry) return fixture;
          if (id.startsWith("\0invite-stub:")) return stubs[id.slice("\0invite-stub:".length)];
        },
      },
    ],
  });
  if (Array.isArray(build) || !("output" in build)) throw new Error("Expected one fixture bundle");
  const output = build.output.find((part) => part.type === "chunk");
  if (!output) throw new Error("Missing invitation fixture bundle");
  return output.code;
}

type InvitationFixture = {
  owner: boolean;
  privacyOnly: boolean;
  locked: boolean;
  sessionId: string;
  loseReply: boolean;
  holdReply: boolean;
  expired: boolean;
  delegated: boolean;
  seedAdults?: boolean;
  sibling?: boolean;
  removed?: boolean;
  revision?: number;
  ownerLost?: boolean;
  removalError?: string;
  statusUnavailable?: boolean;
  calls: { path: string; args: Record<string, string> }[];
  proofs: { action: string; payload: Record<string, string | number> }[];
  release?: () => void;
};

declare global {
  interface Window {
    invitationFixture: InvitationFixture;
    renderInvitationFixture: () => Promise<void>;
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
  page.setDefaultTimeout(3500);
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: script });
});
afterEach(async () => {
  await context?.close();
});
afterAll(async () => {
  await browser?.close();
});

const visible = async (label: string) => {
  await page.getByText(label, { exact: true }).waitFor();
};
const render = () => page.evaluate(() => window.renderInvitationFixture());
const button = (name: string) => page.getByRole("button", { name, exact: true });

async function openOwner() {
  await page.evaluate(() => {
    window.invitationFixture.owner = true;
  });
  await render();
  await button("Family 1").click();
  await page.getByText("No pending invitations.", { exact: true }).first().waitFor();
  await page.getByRole("textbox", { name: "Recipient adult ID" }).first().fill("adult_fixture");
}

const removalButton = (profileId = "profile_fixture") =>
  button(`Remove access for adult adult_fixture on profile ${profileId}`);
const removalDone =
  "Approved adult access was removed for this profile. Any affected call shutdown was scheduled.";
const activeButton = () =>
  page.evaluate(
    () => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent,
  );

async function openRemoval() {
  await page.evaluate(() => {
    window.invitationFixture.seedAdults = true;
  });
  await openOwner();
  await removalButton().click();
  await visible("Remove adult adult_fixture from this profile (profile_fixture)?");
}

describe("mounted native invitation dashboard", () => {
  it("redeems as an adult with zero owned families or profiles and handles expired codes", async () => {
    await render();
    await visible("adult_fixture");
    await visible("Create a family to get started.");
    const input = page.getByRole("textbox", { name: "Private invitation code" });
    await input.fill("wrong");
    await button("Accept invitation").click();
    await visible("This invitation code is invalid. Check the code and try again.");
    await page.evaluate(() => {
      window.invitationFixture.expired = true;
    });
    await input.fill(code);
    await button("Accept invitation").click();
    await visible("This invitation has expired. Ask the inviter for a new code.");
    expect(await input.inputValue()).toBe("");
    await page.evaluate(() => {
      window.invitationFixture.expired = false;
    });
    await input.fill(code);
    await button("Accept invitation").click();
    await visible("Invitation accepted. Your approved adult access was saved.");
    await input.fill(code);
    await button("Decline invitation").click();
    await visible("Invitation declined.");
    expect(await input.inputValue()).toBe("");
    expect(await page.evaluate(() => window.invitationFixture.calls)).toEqual([
      { path: "invitationViews:self", args: {} },
      { path: "invitationManagers:delegatedProfiles", args: {} },
      { path: "invitations:acceptInvitation", args: { token: code } },
      { path: "invitations:acceptInvitation", args: { token: code } },
      { path: "invitations:declineInvitation", args: { token: code } },
    ]);
  });

  it("recovers the original request, replaces its code and revokes the pending replacement", async () => {
    await openOwner();
    await page.evaluate(() => {
      window.invitationFixture.loseReply = true;
    });
    await button("Verify and create private code").click();
    await visible(
      "Invitation saved. Its private code was available only once. Use Replace code on the pending invitation to make a new one.",
    );
    const calls = await page.evaluate(() => window.invitationFixture.calls);
    const writes = calls.filter(({ path }) => path === "invitations:createInvitation");
    expect(writes).toHaveLength(1);
    expect(calls.find(({ path }) => path === "invitations:commandStatus")?.args).toEqual({
      familyId: "family_fixture",
      requestId: writes[0]?.args.requestId,
    });
    expect(await page.getByText(code, { exact: true }).count()).toBe(0);

    await page.evaluate(() => {
      window.invitationFixture.loseReply = false;
      window.invitationFixture.seedAdults = true;
    });
    await button("Replace code for adult adult_fixture").click();
    await visible(code);
    expect(await page.getByText(code, { exact: true }).getAttribute("data-selectable")).toBe(
      "true",
    );
    await visible("Parental consent");
    await removalButton().click();
    await button("Cancel removal").click();
    await visible(code);
    await button("Hide private code").click();
    await button("Revoke pending invitation for adult adult_fixture").click();
    await visible("Pending invitation revoked.");
    await visible("No pending invitations.");
    expect(await page.evaluate(() => window.invitationFixture.proofs)).toMatchObject([
      {
        action: "invitations:createInvitation",
        payload: { profileId: "profile_fixture", invitedUserId: "adult_fixture" },
      },
      {
        action: "invitations:resendInvitation",
        payload: { invitationId: "inv_fixture", expectedVersion: 1 },
      },
      {
        action: "invitations:revokeInvitation",
        payload: { invitationId: "inv_replacement", expectedVersion: 1 },
      },
    ]);
    expect(await page.getByText(code, { exact: true }).count()).toBe(0);
  });

  it.each(["handoff", "session"] as const)(
    "discards a delayed private reply after %s changes",
    async (boundary) => {
      await openOwner();
      await page.evaluate(() => {
        window.invitationFixture.holdReply = true;
      });
      await button("Verify and create private code").dblclick();
      await page.waitForFunction(() => Boolean(window.invitationFixture.release));
      const creates = await page.evaluate(
        () =>
          window.invitationFixture.calls.filter(
            ({ path }) => path === "invitations:createInvitation",
          ).length,
      );
      expect(creates).toBe(1);
      await page.evaluate(async (boundary) => {
        if (boundary === "handoff") window.invitationFixture.locked = true;
        else window.invitationFixture.sessionId = "different_session";
        await window.renderInvitationFixture();
        window.invitationFixture.release?.();
      }, boundary);
      if (boundary === "handoff") {
        await page
          .getByRole("heading", { name: "Private family invitations" })
          .waitFor({ state: "detached" });
      } else {
        await visible("adult_fixture");
      }
      expect(await page.getByText(code, { exact: true }).count()).toBe(0);
    },
  );

  it("keeps invitation controls and reads out of privacy-only mode", async () => {
    await page.evaluate(() => {
      window.invitationFixture.owner = true;
      window.invitationFixture.privacyOnly = true;
    });
    await render();
    await button("Family 1").click();
    await visible("Privacy export");
    expect(await page.getByRole("heading", { name: "Private family invitations" }).count()).toBe(0);
    expect(await page.evaluate(() => window.invitationFixture.calls)).toEqual([]);
  });

  it("discovers delegation alongside ownership and clears only the lost delegated target on refresh", async () => {
    await page.evaluate(() => {
      window.invitationFixture.delegated = true;
    });
    await openOwner();
    const delegated = button("Manage invitations for Delegated fixture");
    await delegated.click();
    await visible("Management role: Delegated guardian");
    await visible("Management role: Family owner");
    expect(await delegated.count()).toBe(1);
    await page.evaluate(() => {
      window.invitationFixture.delegated = false;
    });
    await button("Refresh delegated profiles").click();
    await visible("No delegated profiles.");
    expect(await delegated.count()).toBe(0);
    expect(
      await page.getByText("Management role: Delegated guardian", { exact: true }).count(),
    ).toBe(0);
    await visible("Management role: Family owner");
  }, 10_000);

  it("focuses cancellation and restores focus, then recovers a lost removal for only the selected profile", async () => {
    await page.evaluate(() => {
      window.invitationFixture.sibling = true;
      window.invitationFixture.delegated = true;
    });
    await openRemoval();
    expect(await activeButton()).toBe("Cancel removal");
    await button("Cancel removal").click();
    expect(await activeButton()).toBe(
      "Remove access for adult adult_fixture on profile profile_fixture",
    );
    expect(await page.evaluate(() => window.invitationFixture.proofs)).toEqual([]);
    await button("Manage invitations for Delegated fixture").click();
    await visible("Management role: Delegated guardian");
    expect(await removalButton("profile_delegated").count()).toBe(0);
    await page.evaluate(() => {
      window.invitationFixture.loseReply = true;
      window.invitationFixture.statusUnavailable = true;
    });
    await removalButton().click();
    await button("Verify and remove access").dblclick();
    await button("Check access removal").waitFor();
    await removalButton()
      .locator("xpath=../..")
      .getByRole("button", { name: "Refresh profile invitations", exact: true })
      .click();
    await visible("No approved adults have access.");
    expect(await removalButton().count()).toBe(0);
    expect(await removalButton("profile_sibling").count()).toBe(1);
    await page.evaluate(() => {
      window.invitationFixture.statusUnavailable = false;
    });
    await button("Check access removal").click();
    await visible(removalDone);
    await visible("No approved adults have access.");
    await page.getByText("Adult ID adult_fixture · revoked", { exact: false }).waitFor();
    const { calls, proofs } = await page.evaluate(() => window.invitationFixture);
    const requestId = proofs[0]?.payload.requestId;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(proofs).toEqual([
      {
        action: "profileMembers:removeMember",
        payload: {
          profileId: "profile_fixture",
          memberUserId: "adult_fixture",
          assignmentId: "assignment_fixture",
          expectedUpdatedAt: 100,
          requestId,
        },
      },
    ]);
    expect(calls.filter(({ path }) => path.startsWith("profileMembers:"))).toEqual([
      {
        path: "profileMembers:removeMember",
        args: {
          ...proofs[0]?.payload,
          recentAuthProof:
            "v1.1800000000000.1800000060000." + "a".repeat(32) + "." + "b".repeat(64),
        },
      },
      { path: "profileMembers:removalStatus", args: { familyId: "family_fixture", requestId } },
      { path: "profileMembers:removalStatus", args: { familyId: "family_fixture", requestId } },
    ]);
  }, 12_000);

  it("retries the same verified command when the server has no saved removal receipt", async () => {
    await openRemoval();
    await page.evaluate(() => {
      window.invitationFixture.removalError = "member_removal_unavailable";
    });
    await button("Verify and remove access").click();
    await visible("There’s no saved receipt yet. Verify again to retry the same request.");
    await page.evaluate(() => {
      window.invitationFixture.removalError = undefined;
    });
    await button("Verify and retry access removal").click();
    await visible(removalDone);
    const proofs = await page.evaluate(() => window.invitationFixture.proofs);
    expect(proofs).toHaveLength(2);
    expect(proofs[1]).toEqual(proofs[0]);
  });

  it.each(["stale", "denied"] as const)("refreshes the list after %s removal", async (failure) => {
    await openRemoval();
    await page.evaluate((failure) => {
      if (failure === "denied") window.invitationFixture.ownerLost = true;
      else window.invitationFixture.revision = 110;
    }, failure);
    await button("Verify and remove access").click();
    if (failure === "denied") {
      await visible("StoryTime couldn’t authorize this access removal.");
      await visible("Invitation access is unavailable to this adult.");
      expect(await removalButton().count()).toBe(0);
    } else {
      await visible(
        "This approved adult assignment changed. Review the current access before trying again.",
      );
      await removalButton().click();
      await button("Verify and remove access").click();
      await visible(removalDone);
      const proofs = await page.evaluate(() => window.invitationFixture.proofs);
      expect(proofs.map(({ payload }) => payload.expectedUpdatedAt)).toEqual([100, 110]);
      expect(proofs[0]?.payload.requestId).not.toBe(proofs[1]?.payload.requestId);
    }
  });

  it.each(["handoff", "session"] as const)(
    "ignores a delayed removal reply after %s changes",
    async (boundary) => {
      await openRemoval();
      await page.evaluate(() => {
        window.invitationFixture.holdReply = true;
      });
      await button("Verify and remove access").click();
      await page.waitForFunction(() => Boolean(window.invitationFixture.release));
      await page.evaluate(async (boundary) => {
        if (boundary === "handoff") window.invitationFixture.locked = true;
        else window.invitationFixture.sessionId = "different_session";
        await window.renderInvitationFixture();
        await window.invitationFixture.release?.();
      }, boundary);
      if (boundary === "session") {
        await button("Family 1").click();
        await visible("No approved adults have access.");
      } else
        await page
          .getByRole("heading", { name: "Profile invitations and access" })
          .waitFor({ state: "detached" });
      expect(await page.getByText(removalDone, { exact: true }).count()).toBe(0);
      expect(
        await page.evaluate(() =>
          window.invitationFixture.calls.filter(
            ({ path }) => path === "profileMembers:removalStatus",
          ),
        ),
      ).toEqual([]);
    },
  );
});
