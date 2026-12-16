import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readAccountDeletionEligibility,
  submitAccountDeletion,
} from "../app/app/preferences/account-deletion-actions";
import { AccountDeletionNotice } from "../app/app/preferences/account-deletion-panel";
import { Preferences, SignOutControl } from "../app/app/preferences/preferences";

const identity = vi.hoisted(() => ({ loaded: true, sessionId: "sess_adult" }));
vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ isLoaded: identity.loaded, sessionId: identity.sessionId }),
  useClerk: () => ({ session: { id: identity.sessionId } }),
  UserProfile: () => "Synthetic profile",
}));
vi.mock("../app/app/preferences/account-deletion-actions", () => ({
  readAccountDeletionEligibility: vi.fn(),
  submitAccountDeletion: vi.fn(),
}));
vi.mock("../app/app/preferences/actions", () => ({}));

const sessionId = "sess_adult";
function renderPreferences() {
  return renderToStaticMarkup(
    createElement(Preferences, { sessionId, privacyExportAvailable: true }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("React", { createElement, Fragment });
  identity.loaded = true;
  identity.sessionId = sessionId;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Preferences account removal", () => {
  it("mounts an eligibility loading status beside existing adult controls without a submit action", () => {
    const markup = renderPreferences();
    expect(markup).toContain("Account removal</h2>");
    expect(markup).toContain('role="status">Checking account removal availability…');
    expect(markup).toContain("Manage profile and security");
    expect(markup).toContain("Family privacy and data requests");
    expect(markup).toContain("Sign out of this session");
    expect(markup).not.toMatch(/Review account removal|Verify and request removal/);
    expect(readAccountDeletionEligibility).not.toHaveBeenCalled();
    expect(submitAccountDeletion).not.toHaveBeenCalled();
  });

  it("holds the panel while Clerk is loading and after the displayed session is replaced", () => {
    identity.loaded = false;
    expect(renderPreferences()).toContain('role="status">Checking your adult account');
    expect(renderPreferences()).not.toContain("Account removal");
    identity.loaded = true;
    identity.sessionId = "sess_replacement";
    const markup = renderPreferences();
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Reload Preferences");
    expect(markup).not.toMatch(/Account removal|Sign out of this session/);
    expect(readAccountDeletionEligibility).not.toHaveBeenCalled();
    expect(submitAccountDeletion).not.toHaveBeenCalled();
  });

  it("reports the frozen access and pending removal receipt with a focus target and sign-out retry", () => {
    const markup = renderToStaticMarkup(
      createElement(
        AccountDeletionNotice,
        null,
        createElement(SignOutControl, { busy: false, failed: true, onSignOut: vi.fn() }),
      ),
    );
    expect(markup).toContain('tabindex="-1">Account removal requested</h2>');
    expect(markup).toContain(
      'role="status">Your StoryTime access is frozen. Account removal is pending.',
    );
    expect(markup).toContain('aria-disabled="false">Sign out of this session');
    expect(markup).toContain('role="alert">StoryTime couldn’t sign you out. Try again.');
    expect(markup).not.toMatch(/erased|removal complete|Review account removal|Manage profile/i);
  });
});
