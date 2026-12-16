import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect as browserExpect } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { memberRemovalPayloadSchema } from "@storytime/validators";

const familyDirectory = fileURLToPath(new URL("../app/app/family", import.meta.url));
const actionNames = [
  "manageInvitation",
  "prepareInvitationIdentity",
  "readDelegatedInvitationProfiles",
  "readInvitationIdentity",
  "readProfileInvitations",
  "recoverInvitationManagement",
  "respondToInvitation",
];
const sessionId = "sess_synthetic";
const code = "a".repeat(64);
const profile = { id: "profile_first", displayName: "Synthetic first" };
const otherProfile = { id: "profile_second", displayName: "Synthetic second" };
const pending = {
  invitationId: "invite_first",
  profileId: profile.id,
  invitedUserId: "adult_recipient",
  expiresAt: Date.UTC(2090, 1),
  version: 1,
  status: "pending",
  role: "approved_adult",
};
const noProfiles = { ok: true, value: { profiles: [], truncated: false } };
const view = {
  ok: true,
  value: { role: "owner", adults: [], pending: [], history: [], truncated: false },
};
const approvedAdult = {
  userId: "adult_recipient",
  assignmentId: "assignment_first",
  updatedAt: 42,
};
const siblingAssignment = { ...approvedAdult, assignmentId: "assignment_second", updatedAt: 43 };
function removalPayload(command: unknown) {
  if (typeof command !== "object" || !command || !("payload" in command)) {
    throw new Error("Missing synthetic removal payload");
  }
  return memberRemovalPayloadSchema.parse(command.payload);
}
let bundle: string;
let browser: Browser;
let page: Page;

type SyntheticPlugin = {
  onResolve(
    options: { filter: RegExp },
    resolve: (args: { path: string }) => { path: string; namespace: string },
  ): void;
  onLoad(
    options: { filter: RegExp; namespace: string },
    load: (args: { path: string }) => { contents: string },
  ): void;
};
type FixtureBundler = {
  build(options: {
    stdin: { resolveDir: string; loader: "tsx"; contents: string };
    bundle: true;
    write: false;
    jsx: "automatic";
    plugins: { name: string; setup: (build: SyntheticPlugin) => void }[];
  }): Promise<{ outputFiles: { text: string }[] }>;
};

beforeAll(async () => {
  // Vite's bundled esbuild compiles the actual client component with only Clerk and
  // the server-action transport replaced. Chromium runs it without a dev server or service calls.
  const projectRequire = createRequire(import.meta.url);
  const vitestRequire = createRequire(projectRequire.resolve("vitest/package.json"));
  const viteRequire = createRequire(vitestRequire.resolve("vite/package.json"));
  const esbuild = viteRequire("esbuild") as FixtureBundler;
  const result = await esbuild.build({
    stdin: {
      resolveDir: dirname(familyDirectory),
      loader: "tsx",
      contents: `
        import { StrictMode } from 'react';
        import { createRoot } from 'react-dom/client';
        import { FamilyInvitations } from ${JSON.stringify(resolve(familyDirectory, "invitations.tsx"))};
        const root = createRoot(document.getElementById('mount'));
        window.mountInvitations = (props) => {
          window.invitationSession = props.sessionId;
          root.render(<StrictMode><FamilyInvitations key={props.sessionId + ':' + (props.familyId ?? '')} {...props} /></StrictMode>);
        };
      `,
    },
    bundle: true,
    write: false,
    jsx: "automatic",
    plugins: [
      {
        name: "synthetic-invitation-boundary",
        setup(build) {
          build.onResolve(
            { filter: /^(@clerk\/nextjs(\/errors)?|\.\/invitation-actions)$/ },
            ({ path }) => ({ path, namespace: "synthetic" }),
          );
          build.onLoad({ filter: /.*/, namespace: "synthetic" }, ({ path }) => ({
            contents:
              path === "@clerk/nextjs"
                ? `export const useClerk = () => ({ get session() { return { id: window.invitationSession, getToken: async () => 'fresh' }; } });
               export const useReverification = (attempt) => (run) => window.verificationMode === 'cancel' ? Promise.resolve(null) : attempt(run);`
                : path === "@clerk/nextjs/errors"
                  ? `export const isReverificationCancelledError = () => false;`
                  : actionNames
                      .map(
                        (name) =>
                          `export const ${name} = (...args) => {
                            const result = window.invitationAction(${JSON.stringify(name)}, args);
                            if (${JSON.stringify(name)} === 'manageInvitation') window.pendingManagement = result;
                            return result;
                          };`,
                      )
                      .join("\n"),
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
    route.request().url() === "https://storytime.test/"
      ? route.fulfill({ contentType: "text/html", body: '<main id="mount"></main>' })
      : route.abort(),
  );
  await page.goto("https://storytime.test/");
});

afterEach(async () => {
  await page?.close();
});
afterAll(async () => {
  await browser?.close();
});

type Dispatch = (name: string, args: unknown[]) => unknown;
type MountedWindow = Window & {
  mountInvitations?: (props: unknown) => void;
  verificationMode?: string;
  pendingManagement?: Promise<unknown>;
};

async function mount(
  dispatch: Dispatch,
  profiles: (typeof profile)[] = [],
  delegated = (): unknown => noProfiles,
) {
  await page.exposeFunction("invitationAction", (name: string, args: unknown[]) => {
    if (name === "readInvitationIdentity")
      return { ok: true, value: { userId: "adult_recipient" } };
    if (name === "readDelegatedInvitationProfiles") return delegated();
    return dispatch(name, args);
  });
  await page.addScriptTag({ content: bundle });
  await page.evaluate((props) => (window as MountedWindow).mountInvitations?.(props), {
    sessionId,
    familyId: profiles.length ? "family_first" : undefined,
    profiles,
  });
}

describe("Mounted browser Family invitations", () => {
  it("confirms one owner-scoped assignment by keyboard and preserves sibling profile access", async () => {
    let saved = false;
    const action = vi.fn<Dispatch>((name, args) => {
      const scope = args[1];
      if (name === "readProfileInvitations") {
        const sibling = JSON.stringify(scope).includes(otherProfile.id);
        return {
          ...view,
          value: {
            ...view.value,
            adults: sibling ? [siblingAssignment] : saved ? [] : [approvedAdult],
          },
        };
      }
      if (name === "manageInvitation") {
        saved = true;
        return { ok: false, reason: "uncertain" };
      }
      return {
        ok: true,
        value: { receipt: { ...removalPayload(args[2]), status: "revoked", revokedAt: 44 } },
      };
    });
    await mount(action, [profile, otherProfile]);
    const remove = page.getByRole("button", { name: "Remove access for adult_recipient" });
    await remove.focus();
    await page.keyboard.press("Enter");
    const confirmation = page.getByRole("group", { name: /adult_recipient.*Synthetic first/ });
    await browserExpect(confirmation).toContainText("any calls affected by the removal will end");
    await browserExpect(confirmation.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Enter");
    await browserExpect(remove).toBeFocused();
    expect(action.mock.calls.some(([name]) => name === "manageInvitation")).toBe(false);

    await remove.press("Enter");
    await page.keyboard.press("Tab");
    await browserExpect(
      confirmation.getByRole("button", { name: "Confirm removal" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await browserExpect(page.getByRole("alert")).toContainText("couldn’t confirm");
    await browserExpect(remove).toHaveCount(0);
    await page.getByRole("button", { name: "Check request status" }).click();
    await browserExpect(
      page.getByText("Access removed for this profile.", { exact: false }),
    ).toBeVisible();
    const original = action.mock.calls.find(([name]) => name === "manageInvitation")?.[1];
    const recovery = action.mock.calls.find(
      ([name]) => name === "recoverInvitationManagement",
    )?.[1];
    expect(recovery).toEqual(original?.slice(0, 3));
    expect(original?.[2]).toEqual({
      action: "profileMembers:removeMember",
      payload: {
        profileId: profile.id,
        memberUserId: approvedAdult.userId,
        assignmentId: approvedAdult.assignmentId,
        expectedUpdatedAt: approvedAdult.updatedAt,
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    });
    await page.getByLabel("Child profile for invitations").selectOption(otherProfile.id);
    await browserExpect(remove).toBeVisible();
    await browserExpect(
      page.getByText("Access removed for this profile.", { exact: false }),
    ).toHaveCount(0);
  });

  it("handles stale selection and authority loss without reporting access removal", async () => {
    let authorityLost = false;
    const action = vi.fn<Dispatch>((name) => {
      if (name === "readProfileInvitations") {
        return authorityLost
          ? { ok: false, reason: "denied" }
          : { ...view, value: { ...view.value, adults: [approvedAdult] } };
      }
      return { ok: false, reason: authorityLost ? "denied" : "stale" };
    });
    await mount(action, [profile]);
    const remove = page.getByRole("button", { name: "Remove access for adult_recipient" });
    const confirm = page.getByRole("button", { name: "Confirm removal" });
    await remove.click();
    await confirm.click();
    await browserExpect(page.getByRole("alert")).toContainText("selected record changed");
    await remove.click();
    authorityLost = true;
    await confirm.click();
    await browserExpect(page.getByRole("alert")).toContainText("access");
    await browserExpect(remove).toHaveCount(0);
    await browserExpect(
      page.getByText("Access removed for this profile.", { exact: false }),
    ).toHaveCount(0);
  });

  it.each(["profile switch", "child handoff", "session change"])(
    "drops a delayed removal acknowledgement after %s",
    async (boundary) => {
      let finish: (receipt: unknown) => void;
      let started: () => void;
      const invoked = new Promise<void>((resolve) => {
        started = resolve;
      });
      const action = vi.fn<Dispatch>((name) => {
        if (name === "manageInvitation") {
          return new Promise((resolve) => {
            finish = resolve;
            started();
          });
        }
        return { ...view, value: { ...view.value, adults: [approvedAdult] } };
      });
      await mount(action, [profile, otherProfile]);
      const remove = page.getByRole("button", { name: "Remove access for adult_recipient" });
      await remove.click();
      await page.getByRole("button", { name: "Confirm removal" }).click();
      await invoked;
      if (boundary === "child handoff") {
        await page.evaluate((session) => {
          document.cookie = `storytime_handoff_${session}=call_synthetic.12345678-9abc-4def-8123-000000000001; Path=/`;
          window.dispatchEvent(new Event("storytime:handoff"));
        }, sessionId);
        await browserExpect(remove).toHaveCount(0);
      } else if (boundary === "session change") {
        await page.evaluate((props) => (window as MountedWindow).mountInvitations?.(props), {
          sessionId: "sess_replacement",
          familyId: "family_first",
          profiles: [profile],
        });
        await browserExpect(remove).toBeEnabled();
      } else {
        await page.getByLabel("Child profile for invitations").selectOption(otherProfile.id);
        await browserExpect(remove).toBeEnabled();
      }
      const profileReads = () =>
        action.mock.calls.filter(([name]) => name === "readProfileInvitations");
      const readsBeforeReply = profileReads().length;
      finish!({ ok: true, value: { receipt: { assignmentId: approvedAdult.assignmentId } } });
      await page.evaluate(async () => {
        await (window as MountedWindow).pendingManagement;
      });
      await browserExpect(
        page.getByText("Access removed for this profile.", { exact: false }),
      ).toHaveCount(0);
      expect(profileReads()).toHaveLength(readsBeforeReply);
    },
  );

  it("shows self ID with zero owned profiles and accepts using the keyboard", async () => {
    const action = vi.fn<Dispatch>(() => ({ ok: true, value: "accepted" }));
    await mount(action);
    await browserExpect(page.getByText("adult_recipient", { exact: true })).toBeVisible();
    await browserExpect(page.getByRole("button", { name: "Prepare private code" })).toHaveCount(0);
    const input = page.getByLabel("Private invitation code", { exact: true });
    await input.fill(code);
    await input.press("Enter");
    await browserExpect(page.getByRole("status")).toHaveText(
      "Invitation accepted. Your approved-adult access was saved.",
    );
    await browserExpect(input).toHaveValue("");
    expect(action).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledWith("respondToInvitation", [sessionId, "accept", code]);
    expect(page.url()).toBe("https://storytime.test/");
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  });

  it("shows expired and denied recipient states, then allows a new code to be declined", async () => {
    const action = vi
      .fn<Dispatch>()
      .mockReturnValueOnce({ ok: false, reason: "invitation_expired" })
      .mockReturnValueOnce({ ok: false, reason: "denied" })
      .mockReturnValueOnce({ ok: true, value: "declined" });
    await mount(action);
    const input = page.getByLabel("Private invitation code", { exact: true });
    await input.fill(code);
    await page.getByRole("button", { name: "Accept invitation" }).click();
    await browserExpect(page.getByRole("alert")).toContainText("expired");
    await browserExpect(input).toHaveValue("");
    await input.fill(code);
    await page.getByRole("button", { name: "Accept invitation" }).click();
    await browserExpect(page.getByRole("alert")).toContainText("access");
    await input.fill("b".repeat(64));
    await page.getByRole("button", { name: "Decline invitation" }).click();
    await browserExpect(page.getByRole("status")).toHaveText("Invitation declined.");
    expect(action.mock.calls.at(-1)).toEqual([
      "respondToInvitation",
      [sessionId, "decline", "b".repeat(64)],
    ]);
  });

  it("allows cancellation before any management write and keeps controls usable at 200% zoom", async () => {
    const action = vi.fn<Dispatch>(() => view);
    await page.setViewportSize({ width: 640, height: 720 });
    await page.addStyleTag({
      content: await readFile(resolve(familyDirectory, "family.css"), "utf8"),
    });
    await page.evaluate(() => {
      document.getElementById("mount")?.classList.add("family-setup");
      document.documentElement.style.zoom = "2";
      (window as MountedWindow).verificationMode = "cancel";
    });
    await mount(action, [profile]);
    await page.getByLabel("Invitee’s StoryTime adult ID").fill("adult_recipient");
    await page.getByRole("button", { name: "Prepare private code" }).press("Enter");
    await browserExpect(page.getByRole("alert")).toContainText("verification was cancelled");
    expect(action.mock.calls.some(([name]) => name === "manageInvitation")).toBe(false);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await browserExpect(page.getByRole("button", { name: "Prepare private code" })).toBeEnabled();
  });

  it("checks a lost response using the same request, then explicitly replaces and hides the new code", async () => {
    let prepared = false;
    const action = vi.fn<Dispatch>((name, args) => {
      if (name === "readProfileInvitations")
        return prepared ? { ...view, value: { ...view.value, pending: [pending] } } : view;
      const command = args[2] as { action: string; payload: { requestId: string } };
      const receipt = {
        action: command.action,
        requestId: command.payload.requestId,
        invitationId: pending.invitationId,
        status: "pending",
        version: 1,
        expiresAt: pending.expiresAt,
      };
      if (name === "recoverInvitationManagement") {
        prepared = true;
        return { ok: true, value: { receipt } };
      }
      return command.action === "invitations:createInvitation"
        ? { ok: false, reason: "uncertain" }
        : { ok: true, value: { receipt, code } };
    });
    await mount(action, [profile]);
    await page.getByLabel("Invitee’s StoryTime adult ID").fill("adult_recipient");
    await page.getByRole("button", { name: "Prepare private code" }).click();
    await page.getByRole("button", { name: "Check request status" }).click();
    await browserExpect(page.getByText("Invitation saved.", { exact: false })).toBeVisible();
    await browserExpect(page.getByLabel("Private code for the invited adult")).toHaveCount(0);
    const original = action.mock.calls.find(([name]) => name === "manageInvitation")?.[1][2];
    expect(
      action.mock.calls.find(([name]) => name === "recoverInvitationManagement")?.[1][2],
    ).toEqual(original);
    await page.getByRole("button", { name: "Replace code" }).click();
    await browserExpect(page.getByRole("button", { name: "Confirm replacement" })).toBeFocused();
    await page.getByRole("button", { name: "Confirm replacement" }).click();
    const shown = page.getByLabel("Private code for the invited adult");
    await browserExpect(shown).toHaveValue(code);
    await browserExpect(shown).toBeFocused();
    await page.getByRole("button", { name: "Hide private code" }).click();
    await browserExpect(shown).toHaveCount(0);
  });

  it("clears draft data at profile changes and drops delayed results during handoff", async () => {
    let finish!: (value: unknown) => void;
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => {
      started = resolve;
    });
    const action = vi.fn<Dispatch>((name) => {
      if (name === "readProfileInvitations") return view;
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    await mount(action, [profile, otherProfile]);
    const input = page.getByLabel("Invitee’s StoryTime adult ID");
    await input.fill("adult_recipient");
    await page.getByLabel("Child profile for invitations").selectOption(otherProfile.id);
    await browserExpect(input).toHaveValue("");
    await input.fill("adult_recipient");
    await page.getByRole("button", { name: "Prepare private code" }).click();
    await invoked;
    await page.evaluate((session) => {
      document.cookie = `storytime_handoff_${session}=call_synthetic.12345678-9abc-4def-8123-000000000001; Path=/`;
      window.dispatchEvent(new Event("storytime:handoff"));
    }, sessionId);
    await browserExpect(page.getByRole("heading", { name: "Private invitations" })).toHaveCount(0);
    finish({
      ok: true,
      value: {
        receipt: {
          status: "pending",
          expiresAt: pending.expiresAt,
          invitationId: pending.invitationId,
        },
        code,
      },
    });
    await browserExpect(page.getByLabel("Private code for the invited adult")).toHaveCount(0);
  });

  it("keeps owned profiles available when delegated access is withdrawn in another family", async () => {
    const delegatedScope = {
      familyId: "family_second",
      profileId: otherProfile.id,
      displayName: otherProfile.displayName,
    };
    let delegated = true;
    const dispatch = vi.fn<Dispatch>((name, args) => {
      if (name !== "readProfileInvitations") throw new Error("Unexpected controller call");
      const scope = args[1] as { profileId: string };
      if (scope.profileId === profile.id) return view;
      expect(scope).toEqual({
        familyId: delegatedScope.familyId,
        profileId: delegatedScope.profileId,
      });
      return delegated
        ? { ...view, value: { ...view.value, role: "guardian" } }
        : { ok: false, reason: "denied" };
    });
    await mount(dispatch, [profile], () => ({
      ok: true,
      value: {
        profiles: delegated
          ? [
              delegatedScope,
              { familyId: "family_first", profileId: profile.id, displayName: profile.displayName },
            ]
          : [],
        truncated: false,
      },
    }));
    const choices = page.getByLabel("Child profile for invitations");
    await browserExpect(choices.locator("option")).toHaveCount(2);
    await choices.selectOption(otherProfile.id);
    await browserExpect(page.getByRole("heading", { name: "Pending invitations" })).toBeVisible();
    await browserExpect(page.getByRole("heading", { name: "Current approved adults" })).toHaveCount(
      0,
    );
    delegated = false;
    await page.getByRole("button", { name: "Refresh invitations" }).click();
    await browserExpect(choices.locator("option")).toHaveCount(1);
    await browserExpect(choices).toHaveValue(profile.id);
    await browserExpect(
      page.getByRole("heading", { name: "Current approved adults" }),
    ).toBeVisible();
  });
});
