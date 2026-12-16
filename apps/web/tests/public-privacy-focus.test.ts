import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChildPrivacyPage from "../app/child-privacy/page";
import PrivacyPage from "../app/privacy/page";
import SupportPage from "../app/support/page";
import TrustPage from "../app/trust/page";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) =>
    React.createElement("a", { href, "data-next-link": true }, children),
}));

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

describe("public privacy keyboard navigation", () => {
  it("uses a focusable heading as the fragment target without adding a Tab stop", () => {
    const markup = renderToStaticMarkup(PrivacyPage());

    expect(markup).toContain(
      '<h2 id="family-controls" tabindex="-1">Withdrawal, access, and deletion</h2>',
    );
    expect(markup.match(/id="family-controls"/g)).toHaveLength(1);
  });

  it.each([
    ["Support", SupportPage, "Family privacy controls", 2],
    ["Trust", TrustPage, "withdrawal and deletion", 1],
    ["Child privacy", ChildPrivacyPage, "withdrawal and deletion", 1],
  ])("lets the browser follow the family-controls link from %s", (_name, Page, label, count) => {
    const markup = renderToStaticMarkup(Page());
    const links = markup.match(/<a\b[^>]*href="\/privacy#family-controls"[^>]*>[^<]+<\/a>/g);

    expect(links).toEqual(Array(count).fill(`<a href="/privacy#family-controls">${label}</a>`));
  });
});
