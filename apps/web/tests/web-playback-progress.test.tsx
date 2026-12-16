import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

type Media = {
  currentTime: number;
  paused: boolean;
  seeking: boolean;
  ended: boolean;
  readyState: number;
  ranges: Array<[number, number]>;
};

declare global {
  interface Window {
    mountReplay(): void;
    unmountReplay(): void;
    playbackTest: {
      video?: HTMLVideoElement;
      media: Media;
      visible: boolean;
      failures: boolean[];
      sessions: number;
      sessionStartedAt: number;
      holdSession: boolean;
      releaseSession?: () => void;
      reports: Array<{
        url: string;
        method?: string;
        credentials?: string;
        cache?: string;
        redirect?: string;
        body: string | null;
        headers: string[][];
        signal?: AbortSignal | null;
      }>;
      outcome: "success" | "unavailable" | "network-error" | "pending";
    };
  }
}

// Bundle the actual player and mount into an intercepted document without an app server.
async function playerBundle() {
  const require = createRequire(import.meta.url);
  const fromVitest = createRequire(require.resolve("vitest/package.json"));
  const vitePath = join(dirname(fromVitest.resolve("vite/package.json")), "dist/node/index.js");
  const viteUrl = pathToFileURL(vitePath).href;
  const vite = (await import(/* @vite-ignore */ viteUrl)) as typeof import("vitest/node").Vite;
  const player = fileURLToPath(new URL("../app/app/library/player.tsx", import.meta.url));
  const entry = "\0playback-progress-test";
  const result = await vite.build({
    configFile: false,
    envFile: false,
    esbuild: { jsx: "automatic" },
    logLevel: "error",
    build: {
      write: false,
      rollupOptions: {
        input: entry,
        output: { format: "iife" },
        onwarn(warning, warn) {
          if (
            warning.id?.endsWith("/library/player.tsx") &&
            (warning.code === "MODULE_LEVEL_DIRECTIVE" || warning.code === "SOURCEMAP_ERROR")
          ) {
            return;
          }
          warn(warning);
        },
      },
    },
    plugins: [
      {
        name: "playback-progress-fixture",
        resolveId: (id) => (id === entry ? entry : undefined),
        load: (id) =>
          id === entry
            ? `import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Player } from ${JSON.stringify(player.replaceAll("\\", "/"))};
const root = createRoot(document.getElementById("root"));
window.mountReplay = () => root.render(createElement(Player, {
  chapterId: "chapter_fixture", captions: false,
  onFailure: (denied) => window.playbackTest.failures.push(denied),
}));
window.unmountReplay = () => root.unmount();`
            : undefined,
      },
    ],
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected one test bundle");
  const script = result.output.find((file) => file.type === "chunk");
  if (!script || script.type !== "chunk") throw new Error("Missing playback test bundle");
  return script.code;
}

const origin = "https://replay.invalid/";
const grantTime = Date.UTC(2026, 0, 1);
const replay = "/api/replay/chapter_fixture";
let browser: Browser | undefined;
let context: BrowserContext;
let page: Page;
let script: string;

beforeAll(async () => {
  script = await playerBundle();
  browser = await chromium.launch({ args: ["--disable-background-networking"] });
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

beforeEach(async () => {
  context = await browser!.newContext();
  page = await context.newPage();
  await page.clock.install({ time: grantTime });
  await page.clock.pauseAt(grantTime + 10_000);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.href === origin) {
      await route.fulfill({ contentType: "text/html", body: '<main id="root"></main>' });
    } else if (url.pathname !== replay + "/video") {
      await route.abort();
    }
    // Keep the media request pending. Each test controls media samples on the actual element.
  });
  await page.goto(origin);
  await page.evaluate(
    ({ grantTime, replay }) => {
      const fixture = (window.playbackTest = {
        media: {
          currentTime: 0,
          paused: true,
          seeking: false,
          ended: false,
          readyState: 1,
          ranges: [],
        },
        visible: true,
        failures: [],
        sessions: 0,
        sessionStartedAt: 0,
        holdSession: false,
        reports: [],
        outcome: "success",
      } as Window["playbackTest"]);
      Object.defineProperty(document, "visibilityState", {
        get: () => (fixture.visible ? "visible" : "hidden"),
      });
      window.fetch = async (url, options) => {
        if (url === replay + "/session") {
          fixture.sessions++;
          fixture.sessionStartedAt = performance.now();
          if (fixture.holdSession) {
            await new Promise<void>((resolve) => (fixture.releaseSession = resolve));
          }
          return Response.json(
            { expiresAt: grantTime + 60_000 },
            { headers: { Date: new Date(grantTime).toUTCString() } },
          );
        }
        fixture.reports.push({
          url: String(url),
          method: options?.method,
          credentials: options?.credentials,
          cache: options?.cache,
          redirect: options?.redirect,
          body: options?.body == null ? null : String(options.body),
          headers: Array.from(new Headers(options?.headers)),
          signal: options?.signal,
        });
        if (fixture.outcome === "pending") {
          await new Promise<void>((_, reject) => {
            options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
              once: true,
            });
          });
        }
        if (fixture.outcome === "network-error") throw new TypeError("Synthetic network failure");
        return new Response(null, { status: fixture.outcome === "unavailable" ? 503 : 204 });
      };
    },
    { grantTime, replay },
  );
  await page.addScriptTag({ content: script });
  await page.evaluate(() => window.mountReplay());
  await page.locator("video").waitFor({ state: "attached" });
  await page.locator("video").evaluate((el: HTMLVideoElement) => {
    const fixture = window.playbackTest;
    fixture.video = el;
    for (const key of ["currentTime", "paused", "seeking", "ended", "readyState"] as const) {
      Object.defineProperty(el, key, { get: () => fixture.media[key] });
    }
    Object.defineProperty(el, "played", {
      get: () => ({
        length: fixture.media.ranges.length,
        start: (i: number) => fixture.media.ranges[i][0],
        end: (i: number) => fixture.media.ranges[i][1],
      }),
    });
  });
});

afterEach(async () => {
  await context?.close();
});

async function update(media: Partial<Media>, event = "timeupdate", elapsed = 100) {
  if (elapsed) await page.clock.runFor(elapsed);
  await page.evaluate(
    ({ media, event }) => {
      Object.assign(window.playbackTest.media, media);
      window.playbackTest.video!.dispatchEvent(new Event(event));
    },
    { media, event },
  );
}

function sample(position: number, start = 0) {
  return update({ currentTime: position, ranges: [[start, position]] });
}

function reports() {
  return page.evaluate(() => window.playbackTest.reports.map(({ signal, ...request }) => request));
}

async function play(position = 0) {
  await update({ currentTime: position, paused: false, readyState: 3, ended: false }, "playing");
}

describe("mounted Library replay reporting", () => {
  it("ignores metadata preload, a paused seek and end alone, then reports two played advances once", async () => {
    expect(await page.locator("video").getAttribute("preload")).toBe("metadata");
    await update({}, "loadedmetadata");
    await update({ seeking: true, currentTime: 2 }, "seeking");
    await update({ seeking: false }, "seeked");
    await update({ readyState: 3 });
    await update({ currentTime: 5, ended: true }, "ended");
    expect(await reports()).toEqual([]);

    await play(2);
    await sample(2.1, 2);
    await sample(2.2, 2);
    expect(await reports()).toEqual([]);
    await sample(2.3, 2);
    await update({}, "timeupdate", 0);
    await sample(2.4, 2);
    expect(await reports()).toEqual([
      {
        url: replay + "/played",
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        body: null,
        headers: [],
      },
    ]);
  });

  it("rejects unplayed, discontinuous and implausibly timed positions", async () => {
    await play();
    await update({ currentTime: 0.1 });
    await update({ currentTime: 0.2 });
    await update({ currentTime: 0.3, ranges: [[0, 0.1]] });
    expect(await reports()).toEqual([]);
    await sample(0.4);
    await sample(2);
    await sample(2.1);
    await update({ currentTime: 2.2, ranges: [[0, 2.2]] }, "timeupdate", 0);
    await sample(2.3);
    await update({ currentTime: 2.34, ranges: [[0, 2.34]] }, "timeupdate", 1);
    await update({ currentTime: 2.4, ranges: [[0, 2.4]] }, "timeupdate", 2001);
    await sample(2.3);
    await sample(2.4);
    expect(await reports()).toEqual([]);
    await sample(2.5);
    expect(await reports()).toHaveLength(1);
  });

  it.each(["seek", "pause", "background"])("requires fresh samples after %s", async (change) => {
    await play();
    await sample(0.1);
    await sample(0.2);
    if (change === "seek") {
      await update({ seeking: true, currentTime: 0.25 }, "seeking");
      await update({ seeking: false }, "seeked");
    } else if (change === "pause") {
      await update({ paused: true }, "pause");
      await play(0.25);
    } else {
      await page.evaluate(() => {
        window.playbackTest.visible = false;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await sample(0.23);
      await sample(0.24);
      await sample(0.25);
      expect(await reports()).toEqual([]);
      await page.evaluate(() => {
        window.playbackTest.visible = true;
        document.dispatchEvent(new Event("visibilitychange"));
      });
    }
    await sample(0.3);
    await sample(0.4);
    expect(await reports()).toEqual([]);
    await sample(0.5);
    expect(await reports()).toHaveLength(1);
  });

  it("suspends samples during renewal and starts fresh in the same player", async () => {
    await play();
    await sample(0.1);
    await sample(0.2);
    await page.evaluate(() => (window.playbackTest.holdSession = true));
    await page.clock.fastForward(44_000);
    expect(await page.evaluate(() => window.playbackTest.sessions)).toBe(2);
    await sample(0.3);
    await sample(0.4);
    await sample(0.5);
    expect(await reports()).toEqual([]);
    await page.evaluate(() => {
      window.playbackTest.holdSession = false;
      window.playbackTest.releaseSession!();
    });
    await sample(0.6);
    await sample(0.7);
    expect(await reports()).toEqual([]);
    await sample(0.8);
    expect(await reports()).toHaveLength(1);
    await page.clock.fastForward(44_000);
    expect(await page.evaluate(() => window.playbackTest.sessions)).toBe(3);
    await sample(0.9);
    await sample(1);
    await sample(1.1);
    expect(
      await page.evaluate(() => document.querySelector("video") === window.playbackTest.video),
    ).toBe(true);
    expect(await reports()).toHaveLength(1);
  });

  it("ignores progress at the conservative grant deadline before a delayed timer runs", async () => {
    await play();
    await page.evaluate(() => {
      const now = performance.now.bind(performance);
      const start = now();
      const almostExpired = window.playbackTest.sessionStartedAt + 58_700;
      Object.defineProperty(performance, "now", { value: () => almostExpired + now() - start });
    });
    await sample(0.1);
    await sample(0.2);
    expect(await reports()).toEqual([]);
    await sample(0.3);
    await sample(0.4);
    expect(await page.evaluate(() => window.playbackTest.sessions)).toBe(1);
    expect(await reports()).toEqual([]);
  });

  it.each(["unavailable", "network-error"] as const)(
    "keeps playback mounted after a reporting %s",
    async (outcome) => {
      await page.evaluate((value) => (window.playbackTest.outcome = value), outcome);
      await play();
      await sample(0.1);
      await sample(0.2);
      await sample(0.3);
      await sample(0.4);
      expect(await reports()).toHaveLength(1);
      expect(await page.evaluate(() => window.playbackTest.failures)).toEqual([]);
      expect(await page.locator("video").count()).toBe(1);
    },
  );

  it("stops reporting on a media error and keeps the original failure callback", async () => {
    await play();
    await sample(0.1);
    await sample(0.2);
    await update({}, "error");
    await sample(0.3);
    await sample(0.4);
    await sample(0.5);
    expect(await reports()).toEqual([]);
    expect(await page.evaluate(() => window.playbackTest.failures)).toEqual([false]);
  });

  it("aborts an outstanding report and unloads the player on unmount", async () => {
    await page.evaluate(() => (window.playbackTest.outcome = "pending"));
    await play();
    await sample(0.1);
    await sample(0.2);
    await sample(0.3);
    expect(await page.evaluate(() => window.playbackTest.reports[0].signal?.aborted)).toBe(false);
    await page.evaluate(() => window.unmountReplay());
    expect(await page.evaluate(() => window.playbackTest.reports[0].signal?.aborted)).toBe(true);
    expect(await page.evaluate(() => window.playbackTest.video?.hasAttribute("src"))).toBe(false);
    await sample(0.4);
    expect(await reports()).toHaveLength(1);
  });

  it("does not observe further updates on a detached video", async () => {
    await play();
    await sample(0.1);
    await sample(0.2);
    await page.evaluate(() => window.unmountReplay());
    await sample(0.3);
    await sample(0.4);
    await sample(0.5);
    expect(await reports()).toEqual([]);
  });
});
