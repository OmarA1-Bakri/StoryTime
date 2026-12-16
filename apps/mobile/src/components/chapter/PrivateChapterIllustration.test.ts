import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const localRequire = createRequire(import.meta.url);
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url));
type Page = {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  evaluate<T, P = undefined>(fn: (arg: P) => T, arg?: P): Promise<Awaited<T>>;
};
type BrowserContext = { newPage(): Promise<Page>; close(): Promise<void> };
type Browser = {
  newContext(options: { offline: boolean }): Promise<BrowserContext>;
  close(): Promise<void>;
};
const { chromium } = webRequire("@playwright/test") as {
  chromium: { launch(options: { args: string[] }): Promise<Browser> };
};
const image = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==";
const entry = "virtual:private-illustration-fixture";
const fixture = `
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { PrivateChapterIllustration } from "native-illustration";
import { AppState } from "react-native";

window.IS_REACT_ACT_ENVIRONMENT = true;
const root = createRoot(document.getElementById("root"));
const pending = [];
const calls = [];
const cancelled = [];
const tokens = [];
const getToken = async (options) => {
  tokens.push(options);
  return tokenHeld ? await new Promise((resolve) => { releaseToken = resolve; }) : 'synthetic.token';
};
let tokenHeld = false;
let releaseToken;
window.illustrationBridge = {
  fetchIllustration(...args) {
    calls.push(args);
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  },
  cancel(id) { cancelled.push(id); }
};
const initial = {
  callId: "call_fixture", role: "child", authorityRevision: 5, phase: "open",
  scene: { version: 2, art: "ocean", caption: "A synthetic caption", fallback: false }
};
let auth = { sessionId: "sess_fixture", userId: "adult_fixture", getToken };
let view = initial;
let participantSid = "PA_fixture";
function render(patch = {}) {
  if (patch.scene !== undefined) view = { ...view, scene: patch.scene };
  if (patch.phase) view = { ...view, phase: patch.phase };
  if (patch.revision) view = { ...view, authorityRevision: patch.revision };
  if (patch.sessionId !== undefined) auth = { ...auth, sessionId: patch.sessionId };
  if (patch.userId !== undefined) auth = { ...auth, userId: patch.userId };
  if (patch.participantSid) participantSid = patch.participantSid;
  if (patch.noBridge) window.illustrationBridge = null;
  if (patch.tokenHeld) tokenHeld = true;
  root.render(createElement(PrivateChapterIllustration, { view, auth, participantSid }, "A synthetic caption"));
}
window.illustrationFixture = {
  render: (patch) => act(async () => render(patch)),
  resolve: (index, raw) => act(async () => pending[index].resolve(raw)),
  oversize: () => act(async () => pending[0].resolve('AAAA'.repeat(1398102))),
  reject: () => act(async () => pending[0].reject(new Error('synthetic transport failure'))),
  releaseToken: () => act(async () => releaseToken('synthetic.token')),
  emit: (state) => act(async () => AppState.emit(state)),
  decode: (event) => act(async () => document.querySelector('[data-webp]').dispatchEvent(new Event(event))),
  unmount: () => act(async () => root.unmount()),
  state() {
    const img = document.querySelector('[data-webp]');
    return {
      calls, cancelled, tokens,
      catalogue: document.querySelector('[data-art]')?.dataset.art ?? null,
      picture: img?.getAttribute('data-webp') ?? null,
      hidden: img?.style.opacity === '0',
      text: document.getElementById('root').textContent,
    };
  }
};`;

const stubs: Record<string, string> = {
  expo: `export const requireOptionalNativeModule = () => window.illustrationBridge;`,
  "./ChapterTurnIllustration": `import { createElement } from 'react';
    export const ChapterTurnIllustration = ({ art }) => createElement('div', { 'data-art': art });`,
  "../ui/Text": `import { createElement } from 'react';
    export const Text = ({ children }) => createElement('span', null, children);`,
  "react-native": `import { createElement } from 'react';
    const listeners = new Map();
    export const AppState = {
      currentState: 'active',
      addEventListener(name, listener) {
        const list = listeners.get(name) ?? new Set();
        listeners.set(name, list);
        list.add(listener);
        return { remove: () => list.delete(listener) };
      },
      emit(state) {
        if (state === 'blur' || state === 'focus') {
          listeners.get(state)?.forEach(listener => listener());
        } else {
          this.currentState = state;
          listeners.get('change')?.forEach(listener => listener(state));
        }
      }
    };
    export const Platform = { OS: 'android' };
    export const StyleSheet = { create: value => value, absoluteFill: {} };
    export const View = ({ children }) => createElement('div', null, children);
    export const Image = ({ source, style, onLoad, onError }) => createElement('img', {
      'data-webp': source.uri, style: Object.assign({}, ...style), onLoad, onError,
    });`,
};

async function bundle() {
  const fromVitest = createRequire(localRequire.resolve("vitest/package.json"));
  const vitePath = join(dirname(fromVitest.resolve("vite/package.json")), "dist/node/index.js");
  const vite = (await import(
    /* @vite-ignore */ pathToFileURL(vitePath).href
  )) as typeof import("vitest/node").Vite;
  const component = fileURLToPath(new URL("./PrivateChapterIllustration.tsx", import.meta.url));
  const build = await vite.build({
    configFile: false,
    envFile: false,
    esbuild: { jsx: "automatic" },
    define: {
      "process.env.NODE_ENV": JSON.stringify("development"),
      "process.env.EXPO_PUBLIC_STORYTIME_API_URL": "window.illustrationOrigin",
    },
    resolve: { alias: { "react-dom/client": webRequire.resolve("react-dom/client") } },
    logLevel: "error",
    build: {
      write: false,
      minify: false,
      rollupOptions: { input: entry, output: { format: "iife", inlineDynamicImports: true } },
    },
    plugins: [
      {
        name: "private-illustration-fixtures",
        enforce: "pre",
        resolveId(source) {
          if (source === entry) return `\0${entry}`;
          if (source === "native-illustration") return component;
          if (Object.hasOwn(stubs, source)) return `\0illustration-stub:${source}`;
        },
        load(id) {
          if (id === `\0${entry}`) return fixture;
          if (id.startsWith("\0illustration-stub:"))
            return stubs[id.slice("\0illustration-stub:".length)];
        },
      },
    ],
  });
  if (Array.isArray(build) || !("output" in build)) throw new Error("Expected one fixture bundle");
  const output = build.output.find((part) => part.type === "chunk");
  if (!output) throw new Error("Missing illustration fixture bundle");
  return output.code;
}

type Patch = {
  scene?: { version: number; art: string; caption: string; fallback: boolean } | null;
  phase?: string;
  revision?: number;
  sessionId?: string | null;
  userId?: string | null;
  participantSid?: string;
  noBridge?: boolean;
  tokenHeld?: boolean;
};
declare global {
  interface Window {
    illustrationOrigin: string | undefined;
    illustrationFixture: {
      render: (patch?: Patch) => Promise<void>;
      resolve: (index: number, raw: string | null) => Promise<void>;
      oversize: () => Promise<void>;
      reject: () => Promise<void>;
      releaseToken: () => Promise<void>;
      emit: (state: string) => Promise<void>;
      decode: (event: string) => Promise<void>;
      unmount: () => Promise<void>;
      state: () => {
        calls: string[][];
        cancelled: string[];
        tokens: { skipCache: boolean }[];
        catalogue: string | null;
        picture: string | null;
        hidden: boolean;
        text: string;
      };
    };
  }
}

let browser: Browser;
let context: BrowserContext;
let page: Page;
let script: string;
const snapshot = () => page.evaluate(() => window.illustrationFixture.state());
const render = (patch?: Patch) =>
  page.evaluate((value) => window.illustrationFixture.render(value), patch);
const reply = (index = 0, raw: string | null = image) =>
  page.evaluate(([index, raw]) => window.illustrationFixture.resolve(index, raw), [
    index,
    raw,
  ] as const);
const decode = (event = "load") =>
  page.evaluate((event) => window.illustrationFixture.decode(event), event);
const emit = (event: string) =>
  page.evaluate((state) => window.illustrationFixture.emit(state), event);
const nextScene = {
  version: 3,
  art: "stars",
  caption: "Another synthetic caption",
  fallback: false,
};

beforeAll(async () => {
  script = await bundle();
  browser = await chromium.launch({ args: ["--disable-background-networking"] });
}, 30_000);
beforeEach(async () => {
  context = await browser.newContext({ offline: true });
  page = await context.newPage();
  await page.setContent('<div id="root"></div>');
  await page.evaluate(() => {
    window.illustrationOrigin = "https://fixture.storytime.test/";
  });
  await page.addScriptTag({ content: script });
});
afterEach(async () => context?.close());
afterAll(async () => browser?.close());

describe("mounted Expo chapter illustration", () => {
  it("sends the exact bridge request and keeps the catalogue until the image decodes", async () => {
    await render();
    const loading = await snapshot();
    expect(loading.calls).toEqual([
      [
        expect.stringMatching(/^illustration_\d+$/),
        "https://fixture.storytime.test/api/chapter-illustration",
        "Bearer synthetic.token",
        "call_fixture",
        "PA_fixture",
        "2",
      ],
    ]);
    expect(loading.tokens).toEqual([{ skipCache: true }]);
    expect(loading).toMatchObject({ catalogue: "ocean", picture: null });
    await reply();
    expect(await snapshot()).toMatchObject({
      catalogue: "ocean",
      picture: `data:image/webp;base64,${image}`,
      hidden: true,
    });
    await decode();
    expect(await snapshot()).toMatchObject({
      catalogue: null,
      hidden: false,
      text: "A synthetic caption",
    });
    await decode("error");
    expect(await snapshot()).toMatchObject({ catalogue: "ocean", picture: null });
  });

  it("cancels the old scene and ignores its late response", async () => {
    await render();
    const [first] = (await snapshot()).calls;
    await render({ scene: nextScene });
    const current = await snapshot();
    expect(current.cancelled).toEqual([first[0]]);
    expect(current.calls[1].at(-1)).toBe("3");
    await reply(1);
    await decode();
    await reply(0, "UklGRgAAAABXRUJQ");
    expect(await snapshot()).toMatchObject({
      catalogue: null,
      hidden: false,
      picture: `data:image/webp;base64,${image}`,
    });
  });

  it.each<Patch>([
    { revision: 6 },
    { sessionId: "sess_other" },
    { userId: "adult_other" },
    { participantSid: "PA_other" },
    { scene: nextScene },
  ])("clears rendered bytes on a changed binding %j", async (patch) => {
    await render();
    await reply();
    await decode();
    await render(patch);
    expect(await snapshot()).toMatchObject({
      picture: null,
      catalogue: patch.scene?.art ?? "ocean",
      calls: [expect.any(Array), expect.any(Array)],
    });
  });

  it.each<Patch>([
    { sessionId: null },
    { phase: "locked" },
    { scene: null },
    { scene: { ...nextScene, fallback: true } },
  ])("cancels and keeps the catalogue when the scene loses eligibility %j", async (patch) => {
    await render();
    const [first] = (await snapshot()).calls;
    await render(patch);
    await reply();
    expect(await snapshot()).toMatchObject({
      picture: null,
      cancelled: [first[0]],
      calls: [first],
    });
  });

  it("hides decoded bytes on Android blur, retries on focus, and cancels on background and unmount", async () => {
    await render();
    await reply();
    await decode();
    await emit("blur");
    expect(await snapshot()).toMatchObject({ picture: null, catalogue: "ocean" });
    await emit("focus");
    const second = (await snapshot()).calls[1];
    await emit("background");
    await reply(1);
    expect(await snapshot()).toMatchObject({ picture: null, cancelled: [second[0]] });
    await emit("active");
    const third = (await snapshot()).calls[2];
    await page.evaluate(() => window.illustrationFixture.unmount());
    await reply(2);
    expect(await snapshot()).toMatchObject({
      picture: null,
      catalogue: null,
      cancelled: [second[0], third[0]],
    });
  });

  it("does not send the request when the deferred bearer arrives after backgrounding", async () => {
    await render({ tokenHeld: true });
    expect((await snapshot()).tokens).toHaveLength(1);
    await emit("background");
    await page.evaluate(() => window.illustrationFixture.releaseToken());
    expect(await snapshot()).toMatchObject({ picture: null, catalogue: "ocean", calls: [] });
  });

  it("uses the catalogue with no bridge and does not request a bearer", async () => {
    await render({ noBridge: true });
    expect(await snapshot()).toMatchObject({
      picture: null,
      catalogue: "ocean",
      tokens: [],
      calls: [],
    });
  });

  it.each([
    undefined,
    "http://fixture.storytime.test",
    "https://caller@fixture.storytime.test",
    "https://fixture.storytime.test/path",
  ])("does not request a bearer for a missing or invalid configured origin %s", async (origin) => {
    await page.evaluate((value) => {
      window.illustrationOrigin = value;
    }, origin);
    await render();
    expect(await snapshot()).toMatchObject({
      picture: null,
      catalogue: "ocean",
      tokens: [],
      calls: [],
    });
  });

  it.each([null, "", "data:image/webp;base64,AAAA"])(
    "keeps catalogue for an empty or invalid reply %j",
    async (raw) => {
      await render();
      await reply(0, raw);
      expect(await snapshot()).toMatchObject({ picture: null, catalogue: "ocean" });
    },
  );

  it.each(["oversize", "reject"] as const)("keeps catalogue on %s", async (method) => {
    await render();
    await page.evaluate((method) => window.illustrationFixture[method](), method);
    expect(await snapshot()).toMatchObject({ picture: null, catalogue: "ocean" });
  });
});
