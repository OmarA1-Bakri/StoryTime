import { chromium, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "vitest";
import type { ChapterTurnsView } from "../app/app/calls/chapter-turns";

type Outcome = "webp" | "broken" | "wrong-type" | 403 | 404 | 503;
type RequestRecord = { path: string; init: RequestInit; respond(outcome: Outcome): void };

declare global {
  interface Window {
    illustrationFixture: {
      view: ChapterTurnsView;
      requests: RequestRecord[];
      cancelled: number[];
      created: string[];
      revoked: string[];
      authority(current: boolean): void;
      mount(sessionId?: string, participantSid?: string): void;
      unmount(): void;
    };
  }
}

const origin = "https://illustration.invalid/";
const callId = "call_fixture";
const participantSid = "PA_fixture";
const caption = "A lantern lights the path.";

// Mount the real panel and stub its server actions in an intercepted browser document.
async function panelBundle() {
  const require = createRequire(import.meta.url);
  const fromVitest = createRequire(require.resolve("vitest/package.json"));
  const vitePath = join(dirname(fromVitest.resolve("vite/package.json")), "dist/node/index.js");
  const vite = (await import(
    /* @vite-ignore */ pathToFileURL(vitePath).href
  )) as typeof import("vitest/node").Vite;
  const panel = fileURLToPath(
    new URL("../app/app/calls/chapter-turns-panel.tsx", import.meta.url),
  ).replaceAll("\\", "/");
  const entry = "\0chapter-illustration-fixture";
  const actions = "\0chapter-illustration-actions";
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
          if (warning.code !== "MODULE_LEVEL_DIRECTIVE" && warning.code !== "SOURCEMAP_ERROR") {
            warn(warning);
          }
        },
      },
    },
    plugins: [
      {
        name: "chapter-illustration-fixture",
        enforce: "pre",
        resolveId(id, importer) {
          if (id === entry) return entry;
          if (id === "./actions" && importer?.endsWith("/app/app/calls/chapter-turns-panel.tsx")) {
            return actions;
          }
        },
        load(id) {
          if (id === actions) {
            return `export async function loadChapterTurns() {
              return { ok: true, value: window.illustrationFixture.view };
            }
            export async function changeChapterTurn() { throw Error("Unexpected baton command"); }`;
          }
          if (id !== entry) return;
          return `import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ChapterTurnsPanel } from ${JSON.stringify(panel)};
const fixture = window.illustrationFixture;
const { callId, authorityRevision, role } = fixture.view;
const root = createRoot(document.getElementById("root"));
const subscribers = new Set();
const handle = {};
let state;
const room = {
  subscribe(listener) {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  },
  getState: () => state,
  getRoom: () => handle,
};
fixture.authority = (current) => {
  state = {
    ...state,
    access: current
      ? { kind: "available", view: { callId, authorityRevision, role, stage: "ready" } }
      : { kind: "denied" },
  };
  for (const notify of subscribers) notify();
};
fixture.mount = (sessionId = "session_fixture", participantSid = ${JSON.stringify(participantSid)}) => {
  state = { participantSid, connection: "connected", media: { connection: "connected" } };
  fixture.authority(true);
  root.render(createElement(ChapterTurnsPanel, {
    key: JSON.stringify([sessionId, participantSid]),
    locked: { callId, authorityRevision, role, version: 1, chapterVersion: 1, batonVersion: 1, choices: [] },
    sessionId, participantSid, room, focusOnLock: false,
  }));
};
fixture.unmount = () => root.unmount();`;
        },
      },
    ],
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected one panel bundle");
  const script = result.output.find((file) => file.type === "chunk");
  if (!script || script.type !== "chunk") throw new Error("Missing panel test bundle");
  return script.code;
}

let browser: Browser | undefined;
let context: BrowserContext;
let page: Page;
let script: string;

beforeAll(async () => {
  script = await panelBundle();
  browser = await chromium.launch({ args: ["--disable-background-networking"] });
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

beforeEach(async () => {
  context = await browser!.newContext();
  page = await context.newPage();
  const time = Date.UTC(2026, 0, 1);
  await page.clock.install({ time });
  await page.clock.pauseAt(time + 10_000);
  await page.route("**/*", (route) =>
    route.request().url() === origin
      ? route.fulfill({ contentType: "text/html", body: '<main id="root"></main>' })
      : route.abort(),
  );
  await page.goto(origin);
  await page.evaluate(
    ({ callId, caption }) => {
      const notMounted = () => {
        throw new Error("The panel fixture has not loaded");
      };
      const fixture: Window["illustrationFixture"] = {
        view: {
          callId,
          version: 1,
          authorityRevision: 1,
          chapterVersion: 1,
          role: "remote",
          holder: "remote",
          batonVersion: 1,
          phase: "open",
          serverNow: 1_000,
          expiresAt: 60_000,
          checkpointAt: null,
          hardEndAt: 120_000,
          scene: { version: 1, art: "garden", caption, fallback: false },
        },
        requests: [],
        cancelled: [],
        created: [],
        revoked: [],
        authority: notMounted,
        mount: notMounted,
        unmount: notMounted,
      };
      window.illustrationFixture = fixture;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 2;
      const pixels = canvas.getContext("2d")!;
      pixels.fillStyle = "orange";
      pixels.fillRect(0, 0, 2, 2);
      const webp = Uint8Array.from(atob(canvas.toDataURL("image/webp").split(",")[1]!), (byte) =>
        byte.charCodeAt(0),
      );
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        const url = create(blob);
        fixture.created.push(url);
        return url;
      };
      URL.revokeObjectURL = (url) => {
        fixture.revoked.push(url);
        revoke(url);
      };
      window.fetch = (input, init = {}) =>
        new Promise<Response>((resolve) => {
          const index = fixture.requests.length;
          fixture.requests.push({
            path: String(input),
            init,
            // A response can arrive after abort even if the transport ignored the signal.
            respond(outcome) {
              const bits = outcome === "broken" ? new Uint8Array([1, 2, 3]) : webp;
              const response = new Response(bits, {
                status: typeof outcome === "number" ? outcome : 200,
                headers: { "Content-Type": outcome === "wrong-type" ? "image/png" : "image/webp" },
              });
              const cancel = response.body!.cancel.bind(response.body);
              response.body!.cancel = () => {
                fixture.cancelled.push(index);
                return cancel();
              };
              resolve(response);
            },
          });
        });
    },
    { callId, caption },
  );
  await page.addScriptTag({ content: script });
});

afterEach(async () => {
  await context?.close();
});

const requestCount = () => page.evaluate(() => window.illustrationFixture.requests.length);
const art = () => page.locator(".calls-turn-private-art");
const catalogue = () => page.locator(".calls-turn-art");
const respond = (index: number, outcome: Outcome) =>
  page.evaluate(
    ([index, outcome]) => window.illustrationFixture.requests[index]!.respond(outcome),
    [index, outcome] as const,
  );
const mount = () => page.evaluate(() => window.illustrationFixture.mount());

async function projectScene(scene: ChapterTurnsView["scene"]) {
  await page.evaluate((next) => {
    window.illustrationFixture.view.scene = next;
  }, scene);
  await page.clock.runFor(1_500);
}

describe("private chapter illustration on the mounted web call panel", () => {
  it("keeps catalogue and caption during the POST, then shows the decoded private WebP", async () => {
    await mount();
    await expect.poll(requestCount).toBe(1);
    await expect(catalogue()).toHaveAttribute("data-art", "garden");
    await expect(page.getByText(caption)).toBeVisible();
    await expect(page.getByRole("button", { name: "Start speaking" })).toBeVisible();
    await expect(art()).toHaveCount(0);
    expect(
      await page.evaluate(() => {
        const { path, init } = window.illustrationFixture.requests[0]!;
        const { signal, ...options } = init;
        return { path, options, aborted: signal?.aborted };
      }),
    ).toEqual({
      path: "/api/chapter-illustration",
      options: {
        method: "POST",
        mode: "same-origin",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callId, participantSid, sceneVersion: 1 }),
      },
      aborted: false,
    });

    await respond(0, "webp");
    await expect(art()).toBeVisible();
    expect(await art().evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(2);
    await expect(art()).toHaveAttribute("src", /^blob:/);
    await expect(page.getByText(caption)).toBeVisible();
    await expect(page.getByText("The lantern garden")).toHaveCount(0);
    await page.clock.runFor(3_000);
    expect(await requestCount()).toBe(1);

    await page.evaluate(() => window.illustrationFixture.unmount());
    await expect(art()).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.illustrationFixture.revoked.length)).toBe(1);
    expect(
      await page.evaluate(() => window.illustrationFixture.requests[0]!.init.signal!.aborted),
    ).toBe(true);
  });

  it.each([403, 404, "wrong-type"] as const)(
    "keeps the approved catalogue on %s",
    async (outcome) => {
      await mount();
      await expect.poll(requestCount).toBe(1);
      await respond(0, outcome);
      await expect
        .poll(() => page.evaluate(() => window.illustrationFixture.cancelled))
        .toEqual([0]);
      await expect(catalogue()).toBeVisible();
      await expect(page.getByText(caption)).toBeVisible();
      await expect(art()).toHaveCount(0);
      expect(await page.evaluate(() => window.illustrationFixture.created)).toEqual([]);
    },
  );

  it("recovers from native image decode failure and releases the unusable URL", async () => {
    await mount();
    await expect.poll(requestCount).toBe(1);
    await respond(0, "broken");
    await expect.poll(() => page.evaluate(() => window.illustrationFixture.revoked.length)).toBe(1);
    await expect(art()).toHaveCount(0);
    await expect(catalogue()).toBeVisible();
    await expect(page.getByText(caption)).toBeVisible();
  });

  it("aborts a superseded scene and discards its late bytes after the next WebP is visible", async () => {
    await mount();
    await expect.poll(requestCount).toBe(1);
    await projectScene({
      version: 2,
      art: "ocean",
      caption: "A moonbeam crosses the cove.",
      fallback: false,
    });
    await expect.poll(requestCount).toBe(2);
    expect(
      await page.evaluate(() => window.illustrationFixture.requests[0]!.init.signal!.aborted),
    ).toBe(true);
    await expect(catalogue()).toHaveAttribute("data-art", "ocean");
    await expect(page.getByText(caption)).toHaveCount(0);
    await respond(1, "webp");
    await expect(art()).toBeVisible();
    const currentUrl = await art().getAttribute("src");

    await respond(0, "webp");
    await expect.poll(() => page.evaluate(() => window.illustrationFixture.cancelled)).toEqual([0]);
    await expect(art()).toHaveAttribute("src", currentUrl!);
    expect(await page.evaluate(() => window.illustrationFixture.created)).toEqual([currentUrl]);

    await projectScene({
      version: 3,
      art: "stars",
      caption: "A star guides the way.",
      fallback: true,
    });
    await expect(page.getByText("Showing a backup sample illustration.")).toBeVisible();
    await expect(art()).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => window.illustrationFixture.revoked))
      .toEqual([currentUrl]);
    expect(await requestCount()).toBe(2);
  });

  it("aborts delivery at terminal lock and keeps the last approved caption with catalogue art", async () => {
    await mount();
    await expect.poll(requestCount).toBe(1);
    await page.evaluate(() => {
      const view = window.illustrationFixture.view;
      window.illustrationFixture.view = { ...view, phase: "locked", batonVersion: 2 };
    });
    await page.clock.runFor(1_500);
    await expect(page.getByText("Story turns are closed.")).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.illustrationFixture.requests[0]!.init.signal!.aborted))
      .toBe(true);
    await respond(0, "webp");
    await expect.poll(() => page.evaluate(() => window.illustrationFixture.cancelled)).toEqual([0]);
    await expect(catalogue()).toBeVisible();
    await expect(page.getByText(caption)).toBeVisible();
    expect(await page.evaluate(() => window.illustrationFixture.created)).toEqual([]);
    expect(await requestCount()).toBe(1);
  });

  it("drops private art on room authority loss and retries only after authority is restored", async () => {
    await mount();
    await expect.poll(requestCount).toBe(1);
    await respond(0, 503);
    await expect.poll(() => page.evaluate(() => window.illustrationFixture.cancelled)).toEqual([0]);
    await page.clock.runFor(3_000);
    expect(await requestCount()).toBe(1);

    await page.evaluate(() => window.illustrationFixture.authority(false));
    await expect
      .poll(() => page.evaluate(() => window.illustrationFixture.requests[0]!.init.signal!.aborted))
      .toBe(true);
    await page.evaluate(() => window.illustrationFixture.authority(true));
    await expect.poll(requestCount).toBe(2);
    await respond(1, "webp");
    await expect(art()).toBeVisible();
    const url = await art().getAttribute("src");

    await page.evaluate(() => window.illustrationFixture.authority(false));
    await expect(art()).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.illustrationFixture.revoked)).toEqual([url]);
    await expect(catalogue()).toBeVisible();
    await expect(page.getByText(caption)).toBeVisible();
  });

  it("starts fresh for a replaced login and participant even when the scene version is unchanged", async () => {
    await mount();
    await expect.poll(requestCount).toBe(1);
    await respond(0, "webp");
    await expect(art()).toBeVisible();
    const firstUrl = await art().getAttribute("src");

    await page.evaluate(() =>
      window.illustrationFixture.mount("session_replacement", "PA_replacement"),
    );
    await expect.poll(requestCount).toBe(2);
    await expect(art()).toHaveCount(0);
    await expect(catalogue()).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.illustrationFixture.revoked))
      .toEqual([firstUrl]);
    expect(await page.evaluate(() => window.illustrationFixture.requests[1]!.init.body)).toBe(
      JSON.stringify({ callId, participantSid: "PA_replacement", sceneVersion: 1 }),
    );
  });
});
