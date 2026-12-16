import {
  chromium,
  expect as browserExpect,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { UsageEconomicsPage } from "@storytime/validators";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FamilyResult, PageResult } from "../app/app/metrics/actions";

type Fixture = {
  families: Array<{ session: string; resolve: (result: FamilyResult) => void }>;
  pages: Array<{
    session: string;
    family: string;
    cursor: string | null;
    resolve: (result: PageResult) => void;
    reject: () => void;
  }>;
  changeSession(session: string): void;
};

declare global {
  interface Window {
    metricsFixture: Fixture;
  }
}

const sessionId = "sess_metrics";
const families: FamilyResult = {
  kind: "families",
  families: [
    { _id: "family_fixture_a", createdAt: Date.UTC(2026, 0, 1) },
    { _id: "family_fixture_b", createdAt: Date.UTC(2026, 0, 2) },
  ],
  selectedFamilyId: "family_fixture_a",
};
const usagePage: UsageEconomicsPage = {
  chapters: [
    {
      createdAt: Date.UTC(2026, 1, 9),
      egressUsage: {
        measuredRecordings: 2,
        unmeasuredRecordings: 3,
        observedRuntimeNs: "1125000000",
      },
      participantUsage: {
        measuredConnections: 2,
        unmeasuredConnections: 1,
        observedParticipantMs: 78_125,
      },
      compositionUsage: {
        attempts: 2,
        sealedAttempts: 1,
        measuredChildren: 7,
        unmeasuredChildren: 6,
        observedCpuMicros: 1_455_000,
      },
      deliveryUsage: {
        videoBytes: 1_048_576,
        captionsBytes: 0,
        thumbnailBytes: 8192,
        tickets: 8,
        providerAccepted: 3,
        providerRejected: 2,
        unregistered: 1,
        unavailable: 0,
        foregroundAcks: 4,
      },
      summary: {
        attempts: 3,
        failedAttempts: 1,
        retries: 1,
        unmeasuredAttempts: 1,
        stages: [
          {
            stage: "stt",
            provider: "fixture",
            unit: "audio_ms",
            units: 1750,
            failed: 0,
            blocked: 0,
          },
          { stage: "image", provider: "fixture", unit: "request", units: 2, failed: 1, blocked: 0 },
        ],
        estimatedUsd: null,
        reconciledUsd: null,
      },
    },
    {
      createdAt: Date.UTC(2026, 1, 8),
      summary: {
        attempts: 2,
        failedAttempts: 0,
        retries: 0,
        unmeasuredAttempts: 0,
        stages: [
          {
            stage: "stt",
            provider: "fixture",
            unit: "audio_ms",
            units: 450,
            failed: 0,
            blocked: 0,
          },
          { stage: "image", provider: "fixture", unit: "request", units: 1, failed: 0, blocked: 1 },
        ],
        estimatedUsd: null,
        reconciledUsd: null,
      },
    },
  ],
  nextCursor: "opaque-page-2",
};

// Compile the real workspace in memory with controlled auth and actions. Serve only a blank
// document through Playwright's intercept so there is no app server, Next build or network.
async function dashboardBundle() {
  const require = createRequire(import.meta.url);
  const fromVitest = createRequire(require.resolve("vitest/package.json"));
  const viteRoot = dirname(fromVitest.resolve("vite/package.json"));
  const viteUrl = pathToFileURL(join(viteRoot, "dist/node/index.js")).href;
  const vite = (await import(/* @vite-ignore */ viteUrl)) as typeof import("vitest/node").Vite;
  const source = fileURLToPath(new URL("../app/app/metrics/dashboard.tsx", import.meta.url));
  const entry = "virtual:metrics-test";
  const auth = "virtual:metrics-auth";
  const actions = "virtual:metrics-actions";
  const result = await vite.build({
    configFile: false,
    envFile: false,
    esbuild: { jsx: "automatic" },
    logLevel: "error",
    build: {
      write: false,
      minify: false,
      rollupOptions: {
        input: entry,
        output: { format: "iife" },
        onwarn(warning, warn) {
          if (warning.code === "MODULE_LEVEL_DIRECTIVE" && warning.id?.endsWith("/dashboard.tsx")) {
            return;
          }
          warn(warning);
        },
      },
    },
    plugins: [
      {
        name: "metrics-fixture",
        enforce: "pre",
        resolveId(id, importer) {
          if (id === entry) return "\0" + entry;
          if (id === "@clerk/nextjs") return "\0" + auth;
          if (id === "./actions" && importer?.endsWith("/metrics/dashboard.tsx")) {
            return "\0" + actions;
          }
        },
        load(id) {
          switch (id) {
            case "\0" + entry:
              return [
                'import { createElement } from "react";',
                'import { createRoot } from "react-dom/client";',
                'import { init } from "@clerk/nextjs";',
                "import { MetricsDashboard } from " +
                  JSON.stringify(source.replaceAll("\\", "/")) +
                  ";",
                "init(" + JSON.stringify(sessionId) + ");",
                'createRoot(document.getElementById("root")).render(createElement(MetricsDashboard, {sessionId: ' +
                  JSON.stringify(sessionId) +
                  "}));",
              ].join("\n");
            case "\0" + auth:
              return [
                'import { useSyncExternalStore } from "react";',
                "let session;",
                "const changes = new EventTarget();",
                "export function init(initial) {",
                "  session = initial;",
                "  window.metricsFixture = { families: [], pages: [], changeSession(next) {",
                '    session = next; changes.dispatchEvent(new Event("change"));',
                "  }};",
                "}",
                "export function useAuth() {",
                "  const id = useSyncExternalStore((notify) => {",
                '    changes.addEventListener("change", notify);',
                '    return () => changes.removeEventListener("change", notify);',
                "  }, () => session);",
                "  return { isLoaded: true, sessionId: id };",
                "}",
              ].join("\n");
            case "\0" + actions:
              return [
                "export const readMetricsFamilies = (session) => new Promise((resolve) =>",
                "  window.metricsFixture.families.push({ session, resolve }));",
                "export const readMetricsPage = (session, family, cursor) => new Promise((resolve, reject) =>",
                "  window.metricsFixture.pages.push({ session, family, cursor, resolve, reject }));",
              ].join("\n");
          }
        },
      },
    ],
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected one test bundle");
  const script = result.output.find((file) => file.type === "chunk");
  if (!script || script.type !== "chunk") throw new Error("Missing metrics dashboard bundle");
  return {
    script: script.code,
    style: await readFile(new URL("../app/app/metrics/metrics.css", import.meta.url), "utf8"),
  };
}

let browser: Browser | undefined;
let browserContext: BrowserContext;
let browserPage: Page;
let bundle: Awaited<ReturnType<typeof dashboardBundle>>;

beforeAll(async () => {
  bundle = await dashboardBundle();
  browser = await chromium.launch({ args: ["--disable-background-networking"] });
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

beforeEach(async () => {
  browserContext = await browser!.newContext();
  browserPage = await browserContext.newPage();
  await browserPage.route("**/*", (route) =>
    route.request().url() === "https://metrics.invalid/"
      ? route.fulfill({
          contentType: "text/html",
          body: '<a href="#root">Dashboard link</a><main id="root" class="metrics-page"></main>',
        })
      : route.abort(),
  );
  await browserPage.goto("https://metrics.invalid/");
  await browserPage.addStyleTag({ content: bundle.style });
  await browserPage.addScriptTag({ content: bundle.script });
});

afterEach(async () => {
  await browserContext?.close();
});

async function allowFamilies(result: FamilyResult = families) {
  await browserPage.waitForFunction(() => window.metricsFixture.families.length === 1);
  await browserPage.evaluate((value) => window.metricsFixture.families[0].resolve(value), result);
}

async function settlePage(index: number, result: PageResult) {
  await browserPage.waitForFunction((i) => window.metricsFixture.pages.length > i, index);
  await browserPage.evaluate(
    ({ index, result }) => window.metricsFixture.pages[index].resolve(result),
    { index, result },
  );
}

async function activateByKeyboard(control: ReturnType<Page["getByRole"]>) {
  await control.focus();
  await browserPage.keyboard.press("Enter");
}

async function startHandoffInAnotherTab() {
  const otherTab = await browserPage.context().newPage();
  try {
    await otherTab.route("**/*", (route) => route.fulfill({ body: "", contentType: "text/html" }));
    await otherTab.goto("https://metrics.invalid/");
    await otherTab.evaluate((key) => {
      const value = "call.00000000-0000-4000-8000-000000000001";
      document.cookie = `${key}=${value}; Path=/`;
      localStorage.setItem(key, value);
    }, `storytime_handoff_${sessionId}`);
  } finally {
    await otherTab.close();
  }
}

describe("mounted chapter activity dashboard", () => {
  it("shows only measured page totals, units, stage outcomes and chapter dates", async () => {
    await browserExpect(browserPage.getByRole("status")).toHaveText("Loading families…");
    await allowFamilies();
    await browserExpect(browserPage.getByRole("status")).toHaveText("Loading chapter activity…");
    await settlePage(0, { kind: "page", page: usagePage });
    await browserExpect(browserPage.getByRole("region", { name: "Page totals" })).toContainText(
      "2 chapters",
    );
    const totals = browserPage.getByRole("region", { name: "Page totals" });
    await browserExpect(totals).toContainText("Attempts5");
    await browserExpect(totals).toContainText("Failed attempts1");
    await browserExpect(totals).toContainText("Retries1");
    await browserExpect(totals).toContainText("Unmeasured attempts1");
    await browserExpect(browserPage.getByRole("row", { name: /Transcription/ })).toContainText(
      "2,200 ms",
    );
    await browserExpect(browserPage.getByRole("row", { name: /Image generation/ })).toContainText(
      "3 requests",
    );
    await browserExpect(browserPage.getByText("Synthetic fixture", { exact: true })).toBeVisible();
    await browserExpect(browserPage.getByText("Feb 9, 2026")).toBeVisible();
    await browserExpect(browserPage.getByRole("region", { name: "Rates and costs" })).toContainText(
      "Unavailable",
    );
    await browserExpect(browserPage.locator("main")).not.toContainText(
      /\$|\bReady\b|family_fixture/,
    );
  });

  it("replaces page-scoped totals, carries empty cursored pages and supports previous page", async () => {
    await allowFamilies();
    await settlePage(0, { kind: "page", page: usagePage });
    await activateByKeyboard(browserPage.getByRole("button", { name: "Next page" }));
    await browserExpect(browserPage.getByText("Feb 9, 2026")).toHaveCount(0);
    await browserExpect(browserPage.getByRole("status")).toBeFocused();
    await settlePage(1, { kind: "page", page: { chapters: [], nextCursor: "opaque-page-3" } });
    await browserExpect(browserPage.getByRole("status")).toHaveText("No chapters on this page.");
    await browserExpect(browserPage.getByRole("button", { name: "Next page" })).toBeEnabled();
    await activateByKeyboard(browserPage.getByRole("button", { name: "Previous page" }));
    await browserExpect(browserPage.getByRole("status")).toBeFocused();
    await settlePage(2, { kind: "page", page: { chapters: [], nextCursor: null } });
    await browserExpect(browserPage.getByRole("status")).toHaveText("No chapters to show.");
    await browserExpect(
      browserPage.getByRole("region", { name: "Chapter connections", includeHidden: true }),
    ).toHaveCount(0);
    expect(
      await browserPage.evaluate(() => window.metricsFixture.pages.map(({ cursor }) => cursor)),
    ).toEqual([null, "opaque-page-2", null]);
  });

  it("distinguishes observed resource and notification counts from unavailable history at 200% zoom", async () => {
    await browserPage.setViewportSize({ width: 640, height: 900 });
    await browserPage.locator("html").evaluate((html) => {
      html.style.zoom = "200%";
    });
    await allowFamilies();
    await settlePage(0, { kind: "page", page: usagePage });

    const current = browserPage.locator("details").filter({ hasText: "Feb 9, 2026" });
    const currentToggle = current.locator("summary");
    await activateByKeyboard(currentToggle);
    await browserExpect(currentToggle).toBeFocused();
    const replay = current.getByRole("region", { name: "Replay stream" });
    const notifications = current.getByRole("region", { name: "Call notifications" });
    await browserExpect(replay).toContainText("Bytes enqueued by the replay gateway");
    await browserExpect(replay.locator("dl > div")).toHaveText([
      "Video1,048,576 bytes",
      "Captions0 bytes",
      "Thumbnail8,192 bytes",
    ]);
    await browserExpect(notifications.locator("dl > div")).toHaveText([
      "Saved provider tickets8",
      "Provider accepted3",
      "Provider rejected2",
      "Device unregistered1",
      "Provider outcome unavailable0",
      "Foreground app acknowledgements4",
    ]);
    await browserExpect(notifications).toContainText(
      "Device delivery and OS display are unmeasured",
    );

    const legacy = browserPage.locator("details").filter({ hasText: "Feb 8, 2026" });
    await activateByKeyboard(legacy.locator("summary"));
    await browserExpect(
      legacy.getByText("Replay and notification counts are unavailable."),
    ).toBeVisible();
    await browserExpect(legacy.getByRole("region", { name: "Replay stream" })).toHaveCount(0);
    await browserExpect(legacy.getByRole("region", { name: "Call notifications" })).toHaveCount(0);
    expect(
      await browserPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  it("shows partial replay measurements, finalized reports with gaps, and missing history at 200% zoom", async () => {
    await browserPage.setViewportSize({ width: 640, height: 900 });
    await browserPage.locator("html").evaluate((html) => {
      html.style.zoom = "200%";
    });
    const legacy = usagePage.chapters[1];
    await allowFamilies();
    await settlePage(0, {
      kind: "page",
      page: {
        nextCursor: null,
        chapters: [
          ...usagePage.chapters,
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 7),
            compositionUsage: {
              attempts: 1,
              sealedAttempts: 1,
              measuredChildren: 1,
              unmeasuredChildren: 1,
              observedCpuMicros: 0,
            },
          },
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 6),
            compositionUsage: {
              attempts: 1,
              sealedAttempts: 1,
              measuredChildren: 0,
              unmeasuredChildren: 1,
              observedCpuMicros: null,
            },
          },
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 5),
            compositionUsage: {
              attempts: 1,
              sealedAttempts: 0,
              measuredChildren: 1,
              unmeasuredChildren: 0,
              observedCpuMicros: 1,
            },
          },
        ],
      },
    });

    const cases = [
      {
        day: 9,
        status: "Reports finalized for 1 of 2 attempts. Other reports may be partial or missing.",
        rows: ["2", "1.455 s", "7", "6"],
      },
      {
        day: 8,
        status: "Replay processing history is unavailable for this chapter.",
        rows: [],
      },
      { day: 7, status: "Reports finalized for 1 of 1 attempt.", rows: ["1", "0 s", "1", "1"] },
      {
        day: 6,
        status: "Reports finalized for 1 of 1 attempt.",
        rows: ["1", "Unavailable", "0", "1"],
      },
      {
        day: 5,
        status: "Reports finalized for 0 of 1 attempt. Other reports may be partial or missing.",
        rows: ["1", "0.000001 s", "1", "0"],
      },
    ];

    for (const { day, status, rows } of cases) {
      const chapter = browserPage.locator("details").filter({ hasText: `Feb ${day}, 2026` });
      const toggle = chapter.locator("summary");
      await activateByKeyboard(toggle);
      await browserExpect(toggle).toBeFocused();
      await browserExpect(toggle).toHaveCSS("outline-width", "3px");
      const processing = chapter.getByRole("region", { name: "Replay processing" });
      await browserExpect(processing).toBeVisible();
      await browserExpect(processing.getByText(status, { exact: true })).toBeVisible();
      await browserExpect(processing).toContainText(
        "Total CPU time and GPU usage are unavailable.",
      );
      if (rows.length) {
        await browserExpect(processing.locator("dt")).toHaveText([
          "Attempts including retries",
          "Observed FFmpeg CPU time",
          "Processes with CPU measurements",
          "Reported processes without CPU measurements",
        ]);
        await browserExpect(processing.locator("dd")).toHaveText(rows);
      } else {
        await browserExpect(processing.locator("dl")).toHaveCount(0);
      }
    }
    expect(
      await browserPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  it("distinguishes exact recording totals from unavailable durations and history", async () => {
    await browserPage.setViewportSize({ width: 320, height: 900 });
    const legacy = usagePage.chapters[1];
    await allowFamilies();
    await settlePage(0, {
      kind: "page",
      page: {
        nextCursor: null,
        chapters: [
          ...usagePage.chapters,
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 7),
            egressUsage: {
              measuredRecordings: 1,
              unmeasuredRecordings: 0,
              observedRuntimeNs: "0",
            },
          },
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 6),
            egressUsage: {
              measuredRecordings: 0,
              unmeasuredRecordings: 2,
              observedRuntimeNs: null,
            },
          },
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 5),
            egressUsage: {
              measuredRecordings: 1,
              unmeasuredRecordings: 0,
              observedRuntimeNs: "1",
            },
          },
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 4),
            egressUsage: {
              measuredRecordings: 2,
              unmeasuredRecordings: 0,
              observedRuntimeNs: "18446744073709551614",
            },
          },
        ],
      },
    });

    const cases = [
      { day: 9, rows: ["1.125 s", "2", "3"] },
      { day: 8, rows: [] },
      { day: 7, rows: ["0 s", "1", "0"] },
      { day: 6, rows: ["Unavailable", "0", "2"] },
      { day: 5, rows: ["0.000000001 s", "1", "0"] },
      { day: 4, rows: ["18,446,744,073.709551614 s", "2", "0"] },
    ];
    for (const { day, rows } of cases) {
      const chapter = browserPage.locator("details").filter({ hasText: `Feb ${day}, 2026` });
      const toggle = chapter.locator("summary");
      await activateByKeyboard(toggle);
      await browserExpect(toggle).toBeFocused();
      await browserExpect(toggle).toHaveCSS("outline-width", "3px");
      const recording = chapter.getByRole("region", { name: "Track recording" });
      await browserExpect(recording).toBeVisible();
      if (rows.length) {
        await browserExpect(recording.locator("dt")).toHaveText([
          "Total observed track recording time",
          "Recordings with a measured duration",
          "Recordings with an unavailable duration",
        ]);
        await browserExpect(recording.locator("dd")).toHaveText(rows);
        await browserExpect(recording).toContainText("even when tracks overlap");
        await browserExpect(recording).toContainText("excluded from the total");
      } else {
        await browserExpect(recording).toContainText(
          "Track recording measurements are unavailable for this chapter.",
        );
        await browserExpect(recording.locator("dl")).toHaveCount(0);
      }
    }

    for (const { width, zoom } of [
      { width: 320, zoom: "100%" },
      { width: 640, zoom: "200%" },
    ]) {
      await browserPage.setViewportSize({ width, height: 900 });
      await browserPage.locator("html").evaluate((html, value) => {
        html.style.zoom = value;
      }, zoom);
      expect(
        await browserPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
  });

  it("shows exact participant time and distinguishes unavailable durations from missing history", async () => {
    await browserPage.setViewportSize({ width: 320, height: 900 });
    const legacy = usagePage.chapters[1];
    await allowFamilies();
    await settlePage(0, {
      kind: "page",
      page: {
        nextCursor: null,
        chapters: [
          ...usagePage.chapters,
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 7),
            participantUsage: {
              measuredConnections: 1,
              unmeasuredConnections: 0,
              observedParticipantMs: 0,
            },
          },
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 6),
            participantUsage: {
              measuredConnections: 0,
              unmeasuredConnections: 2,
              observedParticipantMs: null,
            },
          },
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 5),
            participantUsage: {
              measuredConnections: 1,
              unmeasuredConnections: 0,
              observedParticipantMs: 1,
            },
          },
          {
            ...legacy,
            createdAt: Date.UTC(2026, 1, 4),
            participantUsage: {
              measuredConnections: 2,
              unmeasuredConnections: 0,
              observedParticipantMs: Number.MAX_SAFE_INTEGER,
            },
          },
        ],
      },
    });

    const cases = [
      { day: 9, rows: ["78.125 s", "2", "1"] },
      { day: 8, rows: [] },
      { day: 7, rows: ["0 s", "1", "0"] },
      { day: 6, rows: ["Unavailable", "0", "2"] },
      { day: 5, rows: ["0.001 s", "1", "0"] },
      { day: 4, rows: ["9,007,199,254,740.991 s", "2", "0"] },
    ];
    for (const { day, rows } of cases) {
      const chapter = browserPage.locator("details").filter({ hasText: `Feb ${day}, 2026` });
      const toggle = chapter.locator("summary");
      await activateByKeyboard(toggle);
      await browserExpect(toggle).toBeFocused();
      await browserExpect(toggle).toHaveCSS("outline-width", "3px");
      const connections = chapter.getByRole("region", { name: "Chapter connections" });
      await browserExpect(connections).toBeVisible();
      if (rows.length) {
        await browserExpect(connections.locator("dt")).toHaveText([
          "Total observed participant time",
          "Connections with a measured duration",
          "Connections with an unavailable duration",
        ]);
        await browserExpect(connections.locator("dd")).toHaveText(rows);
        await browserExpect(connections).toContainText("even when connections overlap");
        await browserExpect(connections).toContainText(
          "The total excludes lobby time and connections without a measured join-to-departure duration.",
        );
      } else {
        await browserExpect(connections).toContainText(
          "Chapter connection history is unavailable.",
        );
        await browserExpect(connections.locator("dl")).toHaveCount(0);
      }
    }

    for (const { width, zoom } of [
      { width: 320, zoom: "100%" },
      { width: 640, zoom: "200%" },
    ]) {
      await browserPage.setViewportSize({ width, height: 900 });
      await browserPage.locator("html").evaluate((html, value) => {
        html.style.zoom = value;
      }, zoom);
      expect(
        await browserPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
  });

  it("discards a late response after family selection and clears data on session replacement", async () => {
    await allowFamilies();
    await settlePage(0, { kind: "page", page: usagePage });
    await browserPage.getByRole("button", { name: "Next page" }).click();
    await browserPage
      .getByLabel("Family")
      .selectOption({ label: "Family 2 · Created Jan 2, 2026" });
    await settlePage(2, {
      kind: "page",
      page: { chapters: usagePage.chapters.slice(1), nextCursor: null },
    });
    await settlePage(1, { kind: "page", page: usagePage });
    await browserExpect(browserPage.getByText("Feb 8, 2026")).toBeVisible();
    await browserExpect(browserPage.getByText("Feb 9, 2026")).toHaveCount(0);
    expect(
      await browserPage.evaluate(() => window.metricsFixture.pages.map(({ family }) => family)),
    ).toEqual(["family_fixture_a", "family_fixture_a", "family_fixture_b"]);
    await browserPage.evaluate(() => window.metricsFixture.changeSession("sess_replaced"));
    await browserExpect(browserPage.getByRole("alert")).toContainText("Your adult session changed");
    await browserExpect(browserPage.getByText("Feb 8, 2026")).toHaveCount(0);
  });

  it("retries a failed action and exposes a safe denial or child lock", async () => {
    await allowFamilies();
    await browserPage.waitForFunction(() => window.metricsFixture.pages.length === 1);
    await browserPage.evaluate(() => window.metricsFixture.pages[0].reject());
    await browserExpect(browserPage.getByRole("alert")).toContainText(
      "couldn’t load chapter activity",
    );
    await activateByKeyboard(browserPage.getByRole("button", { name: "Retry chapter activity" }));
    await settlePage(1, { kind: "denied" });
    const alert = browserPage.getByRole("alert");
    await browserExpect(alert).toContainText("Family owners");
    await browserExpect(alert).toBeFocused();
    const family = browserPage.getByLabel("Family");
    await family.focus();
    await family.selectOption({ label: "Family 2 · Created Jan 2, 2026" });
    await settlePage(2, { kind: "locked" });
    await browserExpect(alert).toContainText("locked during child mode");
    await browserExpect(alert).toBeFocused();
    await browserExpect(family).toHaveCount(0);
  });

  it("removes already displayed usage when another flow starts a handoff", async () => {
    await allowFamilies();
    await settlePage(0, { kind: "page", page: usagePage });
    await browserExpect(browserPage.getByText("Feb 9, 2026")).toBeVisible();
    await activateByKeyboard(browserPage.locator("summary").filter({ hasText: "Feb 9, 2026" }));
    const replay = browserPage.getByRole("region", { name: "Replay stream" });
    const processing = browserPage.getByRole("region", { name: "Replay processing" });
    const recording = browserPage.getByRole("region", { name: "Track recording" });
    await browserExpect(replay).toBeVisible();
    await browserExpect(processing).toBeVisible();
    await browserExpect(recording.getByText("1.125 s", { exact: true })).toBeVisible();
    const connections = browserPage.getByRole("region", {
      name: "Chapter connections",
      includeHidden: true,
    });
    await browserExpect(connections.getByText("78.125 s", { exact: true })).toBeVisible();
    await browserPage.evaluate(() => {
      document.cookie = "storytime_handoff_sess_metrics=call.00000000-0000-4000-8000-000000000001";
      window.dispatchEvent(new Event("storytime:handoff"));
    });
    await browserExpect(browserPage.getByRole("alert")).toContainText("locked during child mode");
    await browserExpect(browserPage.getByText("Feb 9, 2026")).toHaveCount(0);
    await browserExpect(replay).toHaveCount(0);
    await browserExpect(processing).toHaveCount(0);
    await browserExpect(connections).toHaveCount(0);
    await browserExpect(
      browserPage.getByRole("region", { name: "Track recording", includeHidden: true }),
    ).toHaveCount(0);
  });

  it("retries the family list and makes no usage request when there is no active family", async () => {
    await allowFamilies({ kind: "unavailable" });
    await browserExpect(browserPage.getByRole("alert")).toContainText(
      "couldn’t load your families",
    );
    await browserPage.getByRole("button", { name: "Retry family list" }).click();
    await browserPage.waitForFunction(() => window.metricsFixture.families.length === 2);
    await browserPage.evaluate(() =>
      window.metricsFixture.families[1].resolve({
        kind: "families",
        families: [],
        selectedFamilyId: null,
      }),
    );
    await browserExpect(browserPage.getByRole("status")).toHaveText(
      "No active family spaces to show.",
    );
    expect(await browserPage.evaluate(() => window.metricsFixture.pages.length)).toBe(0);
  });

  it("keeps keyboard focus through family retry failure, loading and success", async () => {
    const status = browserPage.getByRole("status");
    const retry = browserPage.getByRole("button", { name: "Retry family list" });
    await browserExpect(status).toHaveText("Loading families…");
    expect(await browserPage.evaluate(() => document.activeElement === document.body)).toBe(true);
    await allowFamilies({ kind: "unavailable" });

    await activateByKeyboard(retry);
    await browserExpect(status).toHaveText("Loading families…");
    await browserExpect(status).toBeFocused({ timeout: 1_000 });
    await browserExpect(status).toHaveCSS("outline-width", "3px");
    await browserPage.waitForFunction(() => window.metricsFixture.families.length === 2);
    await browserPage.evaluate(() =>
      window.metricsFixture.families[1].resolve({ kind: "unavailable" }),
    );
    await browserExpect(retry).toBeFocused();

    await browserPage.keyboard.press("Enter");
    await browserExpect(status).toBeFocused();
    await browserPage.waitForFunction(() => window.metricsFixture.families.length === 3);
    await browserPage.evaluate(
      (value) => window.metricsFixture.families[2].resolve(value),
      families,
    );
    await browserExpect(browserPage.getByLabel("Family")).toBeFocused();
    await settlePage(0, { kind: "page", page: usagePage });
    await browserExpect(browserPage.getByText("Feb 9, 2026")).toBeVisible();
    await browserExpect(browserPage.getByLabel("Family")).toBeFocused();
  });

  it("keeps keyboard focus through chapter retry failure, loading and success", async () => {
    await allowFamilies();
    await settlePage(0, { kind: "unavailable" });
    const retry = browserPage.getByRole("button", { name: "Retry chapter activity" });
    const status = browserPage.getByRole("status");
    await activateByKeyboard(retry);
    await browserExpect(status).toHaveText("Loading chapter activity…");
    await browserExpect(status).toBeFocused({ timeout: 1_000 });
    await settlePage(1, { kind: "unavailable" });
    await browserExpect(retry).toBeFocused();

    await browserPage.keyboard.press("Enter");
    await browserExpect(status).toBeFocused();
    await settlePage(2, { kind: "page", page: usagePage });
    await browserExpect(browserPage.getByRole("heading", { name: "Page totals" })).toBeFocused();

    await activateByKeyboard(browserPage.getByRole("button", { name: "Next page" }));
    await browserExpect(status).toBeFocused();
    await settlePage(3, { kind: "locked" });
    const locked = browserPage.getByRole("alert");
    await browserExpect(locked).toHaveText("Chapter activity is locked during child mode.");
    await browserExpect(locked).toBeFocused();
  });

  it("moves pagination focus to the cross-tab lock and ignores the late page", async () => {
    await allowFamilies();
    await settlePage(0, { kind: "page", page: usagePage });
    await activateByKeyboard(browserPage.getByRole("button", { name: "Next page" }));
    const status = browserPage.getByRole("status");
    await browserExpect(status).toHaveText("Loading chapter activity…");
    await browserExpect(status).toBeFocused();
    await browserPage.waitForFunction(() => window.metricsFixture.pages.length === 2);
    const previous = browserPage.getByRole("button", { name: "Previous page" });
    await browserPage.keyboard.press("Tab");
    await browserExpect(previous).toBeFocused();
    await startHandoffInAnotherTab();
    const locked = browserPage.getByRole("alert");
    await browserExpect(locked).toHaveText("Chapter activity is locked during child mode.");
    await browserExpect(locked).toBeFocused({ timeout: 1_000 });
    await browserExpect(locked).toHaveCSS("outline-width", "3px");
    await settlePage(1, { kind: "page", page: usagePage });
    await browserPage.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        }),
    );
    await browserExpect(locked).toBeFocused();
    await browserExpect(browserPage.getByText("Feb 9, 2026")).toHaveCount(0);
    await browserExpect(browserPage.getByText("1.125 s", { exact: true })).toHaveCount(0);
    await browserExpect(browserPage.getByText("78.125 s", { exact: true })).toHaveCount(0);
  });

  it("keeps focus on a link the adult chooses during retry and handoff", async () => {
    await allowFamilies();
    await settlePage(0, { kind: "unavailable" });
    await activateByKeyboard(browserPage.getByRole("button", { name: "Retry chapter activity" }));
    await browserExpect(browserPage.getByRole("status")).toHaveText("Loading chapter activity…");
    const link = browserPage.getByRole("link", { name: "Dashboard link" });
    await link.focus();
    await settlePage(1, { kind: "page", page: usagePage });
    await browserExpect(browserPage.getByText("Feb 9, 2026")).toBeVisible();
    await browserExpect(link).toBeFocused();
    await startHandoffInAnotherTab();
    await browserExpect(browserPage.getByRole("alert")).toContainText("locked during child mode");
    await browserExpect(link).toBeFocused();
  });
});
