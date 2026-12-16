import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SupportPage, { metadata } from "../app/support/page";

const supportUrl = "https://help.example.test/contact";
const statusUrl = "https://status.example.test/storytime";

function renderSupport() {
  return renderToStaticMarkup(SupportPage());
}

beforeEach(() => {
  vi.stubEnv("STORYTIME_SUPPORT_URL", undefined);
  vi.stubEnv("STORYTIME_STATUS_URL", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("public support and service status", () => {
  it("renders navigable safety, privacy, technical and status guidance", () => {
    const markup = renderSupport();

    expect(metadata.title).toBe("Support and service status | StoryTime");
    expect(metadata.referrer).toBe("no-referrer");
    expect(markup).toContain(
      '<main class="family-notice support-page" aria-labelledby="support-title">',
    );
    expect(markup).toContain('<h1 id="support-title">Support and service status</h1>');
    for (const [id, title] of [
      ["safety", "Safety incident"],
      ["privacy", "Privacy help"],
      ["technical", "Technical help"],
      ["service-status", "Service status"],
    ]) {
      expect(markup).toContain(`<a href="#${id}">${title}</a>`);
      expect(markup).toContain(`<h2 id="${id}" tabindex="-1">${title}</h2>`);
    }
    expect(markup).toContain('href="/">StoryTime</a>');
    expect(markup).toContain('href="/trust">Trust and safety</a>');
    expect(markup).toContain('href="/privacy#family-controls">Family privacy controls</a>');
    expect(markup).toContain("contact local emergency services");
    expect(markup).toContain("withdrawing consent");
    expect(markup).toContain("check permissions for StoryTime");
  });

  it("reports both links unavailable when unset and offers steps adults can take", () => {
    const markup = renderSupport();

    expect(markup).toContain("Online support contact is currently unavailable");
    expect(markup).toContain("The service status page is currently unavailable");
    expect(markup).toContain("check back later for the contact link");
    expect(markup).not.toMatch(
      /href="(?:https?:|mailto:)|Open support site|Open the service status page/i,
    );
  });

  it("publishes configured links without issuing requests, collecting data, or creating a receipt", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("STORYTIME_SUPPORT_URL", supportUrl);
    vi.stubEnv("STORYTIME_STATUS_URL", statusUrl);

    const markup = renderSupport();

    expect(markup).toContain(`<a href="${supportUrl}" rel="noreferrer">Open support site</a>`);
    expect(markup).toContain(
      `<a href="${statusUrl}" rel="noreferrer">Open the service status page</a>`,
    );
    expect(markup).toContain("Opening the support site starts contact");
    expect(markup).toContain(
      "without sharing child names, family media, story content, passwords, or invitation links",
    );
    expect(markup).not.toMatch(
      /<(?:form|input|textarea|select|iframe)\b|request received|all systems operational/i,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["blank", ""],
    ["relative", "/contact"],
    ["protocol-relative", "//example.test/contact"],
    ["non-HTTPS", "http://example.test/contact"],
    ["script URL", "javascript:alert(1)"],
    ["email URL", "mailto:adult@example.test"],
    ["credentials", "https://synthetic:password@example.test/contact"],
    ["empty credentials", "https://@example.test/contact"],
    ["query", "https://example.test/contact?ticket=synthetic"],
    ["empty query", "https://example.test/contact?"],
    ["fragment", "https://example.test/contact#synthetic"],
    ["empty fragment", "https://example.test/contact#"],
    ["backslash", "https://example.test\\contact"],
    ["embedded control", "https://exa\tmple.test/contact"],
    ["surrounding whitespace", " https://example.test/contact "],
    ["malformed host", "https://[example.test/contact"],
  ])("keeps invalid %s settings out of both rendered links", (_label, value) => {
    vi.stubEnv("STORYTIME_SUPPORT_URL", value);
    vi.stubEnv("STORYTIME_STATUS_URL", value);

    const markup = renderSupport();

    expect(markup).toContain("Online support contact is currently unavailable");
    expect(markup).toContain("The service status page is currently unavailable");
    expect(markup).not.toMatch(/href="(?:https?:|mailto:|javascript:)|example\.test/i);
  });

  it("evaluates support and status availability independently", () => {
    vi.stubEnv("STORYTIME_SUPPORT_URL", supportUrl);
    vi.stubEnv("STORYTIME_STATUS_URL", "http://status.example.test");
    expect(renderSupport()).toContain(`href="${supportUrl}"`);
    expect(renderSupport()).toContain("The service status page is currently unavailable");

    vi.stubEnv("STORYTIME_SUPPORT_URL", "http://help.example.test");
    vi.stubEnv("STORYTIME_STATUS_URL", statusUrl);
    expect(renderSupport()).toContain(`href="${statusUrl}"`);
    expect(renderSupport()).toContain("Online support contact is currently unavailable");
  });
});
