import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HomePage from "../app/page";
import TrustPage, { metadata } from "../app/trust/page";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

describe("public StoryTime trust and safety", () => {
  it("adds trust and support to the rendered footer while preserving the notice links", () => {
    const markup = renderToStaticMarkup(HomePage());
    const footer = markup.match(/<nav aria-label="Footer navigation">([\s\S]*?)<\/nav>/)?.[1];

    expect(footer).toBeDefined();
    expect(footer).toContain('<a href="/trust">Trust and safety</a>');
    expect(footer).toContain('<a href="/support">Support</a>');
    expect(footer).toContain('<a href="/child-privacy">Child privacy</a>');
    expect(footer).toContain('<a href="/privacy">Privacy</a>');
    expect(footer).toContain('<a href="/terms">Terms</a>');
  });

  it("explains the family, recording, AI, replay, and stop boundaries", () => {
    const markup = renderToStaticMarkup(TrustPage());

    expect(markup).toContain('<main class="family-notice" aria-labelledby="trust-page-title">');
    expect(markup).toContain('<h1 id="trust-page-title">Trust and safety</h1>');
    expect(markup).toContain("Children have no accounts of their own");
    expect(markup).toContain("The adult lobby is unrecorded");
    expect(markup).toContain("verified consent separately from signing in");
    expect(markup).toContain("both adults have accepted the chapter’s recording notice");
    expect(markup).toContain("nearby adult has confirmed the handoff");
    expect(markup).toContain("Both adults see the current recording status");
    expect(markup).toContain("Only the audio from a submitted story turn goes to speech-to-text");
    expect(markup).toContain("checks generated story text and illustrations before showing them");
    expect(markup).toContain("a pre-reviewed scene or caption");
    expect(markup).toContain("checks family permissions each time a device requests replay media");
    expect(markup).toContain("A stop request alerts both adults");
  });

  it("links families to the privacy notices and reporting guidance and sets page metadata", () => {
    const markup = renderToStaticMarkup(TrustPage());

    expect(markup).toContain('<a class="family-notice-brand" href="/">StoryTime</a>');
    expect(markup).toContain('<a href="/child-privacy">Child privacy</a>');
    expect(markup).toContain('<a href="/privacy">Privacy</a>');
    expect(markup).toContain('<a href="/privacy#family-controls">withdrawal and deletion</a>');
    expect(markup).toContain('<a href="/support">Support</a> for reporting guidance');
    expect(metadata.title).toBe("Trust and safety | StoryTime");
    expect(metadata.description).toContain("private replays");
  });
});
