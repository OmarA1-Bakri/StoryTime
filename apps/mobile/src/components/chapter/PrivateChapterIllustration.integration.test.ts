import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { expect, it, vi } from "vitest";
import { chapterIllustrationKey } from "../../../../../packages/validators/src/chapterIllustration";
import { LocalPrivateReplayStorage } from "../../../../worker/src/providers/storage/PrivateReplayStorage";
import type { ChapterTurnView } from "../../lib/chapterTurns";

vi.mock("./_generated/server", async () => {
  const server = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: server.httpActionGeneric,
    action: server.actionGeneric,
    internalAction: server.internalActionGeneric,
    internalMutation: server.internalMutationGeneric,
    internalQuery: server.internalQueryGeneric,
    mutation: server.mutationGeneric,
    query: server.queryGeneric,
  };
});
vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});
const setup = vi.hoisted(() => ({ authority: vi.fn(), locked: vi.fn() }));
vi.mock("../../../../../convex/lib/chapterSetup", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSetupAuthority: setup.authority,
  readLockedSetup: setup.locked,
}));
const clerk = vi.hoisted(() => ({ verifyToken: vi.fn(), getToken: vi.fn() }));
// The server SDK is installed in the web workspace. Match the gateway's ESM module.
vi.mock("../../../../web/node_modules/@clerk/nextjs/dist/esm/server/index.js", () => ({
  verifyToken: clerk.verifyToken,
  clerkClient: async () => ({ sessions: { getToken: clerk.getToken } }),
}));

type Row = { _id: string } & Record<string, unknown>;
type TestContext = {
  auth: { getUserIdentity(): Promise<{ subject: string; sid?: string; issuer?: string } | null> };
  db: { get(id: string): Promise<Row | null> };
};
type RecordingFixture = {
  caller: TestContext;
  db: TestContext["db"] & { patch(id: string, fields: Record<string, unknown>): Promise<void> };
  tables: Record<string, Row[]>;
  runMutation<T>(mutation: () => Promise<T>): Promise<T>;
};
// Load the shared recording fixture at runtime so Expo's tsc does not compile the
// fixture's web workspace package graph under the mobile tsconfig.
const { CALLER_SESSION, GRANT_ID } = await vi.importActual<
  Record<"CALLER_SESSION" | "GRANT_ID", string>
>("../../../../web/tests/fixtures/callDb");
const { FAMILY_ID, ISSUED_AT, PROFILE_ID } = await vi.importActual<{
  FAMILY_ID: string;
  ISSUED_AT: number;
  PROFILE_ID: string;
}>("../../../../web/tests/fixtures/invitationDb");
const { setupRecordingTest } = await vi.importActual<{
  setupRecordingTest(): Promise<{ db: RecordingFixture; callerDeviceId: string }>;
}>("../../../../web/tests/fixtures/recordingDb");
const { POST } = await vi.importActual<{ POST(req: Request): Promise<Response> }>(
  "../../../../web/app/api/chapter-illustration/route",
);

const { default: router } = await vi.importActual<{ default: HttpRouter }>(
  "../../../../../convex/http",
);
const turns = await vi.importActual<
  Record<
    "resolveIllustration" | "read",
    { _handler(ctx: TestContext, args: unknown): Promise<unknown> }
  >
>("../../../../../convex/chapterTurns");

const require = createRequire(import.meta.url);
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url));
type Page = {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  exposeFunction(name: string, binding: Fixture["post"]): Promise<void>;
  evaluate<T, P = undefined>(fn: (arg: P) => T, arg?: P): Promise<Awaited<T>>;
};
type Browser = {
  newContext(options: {
    offline: boolean;
    serviceWorkers: "block";
  }): Promise<{ newPage(): Promise<Page> }>;
  close(): Promise<void>;
};
const { chromium } = webRequire("@playwright/test") as {
  chromium: { launch(options: { args: string[] }): Promise<Browser> };
};
const origin = "https://expo-fixture.storytime.test";
const endpoint = origin + "/api/chapter-illustration";
const resolverUrl = "http://127.0.0.1:3211/internal/chapter-turn/resolve-illustration";
const gatewayKey = "synthetic-expo-chain-gateway-credential";
const command = { callId: "call", participantSid: "PA_remote_fixture", sceneVersion: 1 };
const caption = "A synthetic lantern lights the path.";
const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA", "base64");
const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function seed(root: string) {
  const { db, callerDeviceId } = await setupRecordingTest();
  const stored = await new LocalPrivateReplayStorage({ rootDirectory: root }).createImmutable(
    chapterIllustrationKey(digest(JSON.stringify(["test", "chapter", "published-turn"]))),
    Readable.from([webp]),
    { byteLength: webp.length, sha256: digest(webp) },
  );
  const image = { ...stored, contentType: "image/webp", width: 16, height: 12 };
  const call = {
    _id: command.callId,
    chapterId: "chapter",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    version: 8,
    authorityRevision: 4,
    consentGrantId: GRANT_ID,
    consentGrantVersion: 2,
  };
  const chapter = { _id: call.chapterId, version: 6, status: "STORY_ACTIVE" };
  const recording = { _id: "recording", startedAt: ISSUED_AT - 1000 };
  const scene = {
    _id: "scene",
    schemaVersion: 1,
    sampleVersion: 1,
    chapterId: chapter._id,
    turnId: "published-turn",
    illustrationJobId: "job",
    source: "reviewed_sample",
    version: command.sceneVersion,
    publishedAt: ISSUED_AT,
    art: "stars",
    caption,
    fallback: false,
  };
  const baton = {
    _id: "baton",
    schemaVersion: 1,
    setupId: "setup",
    callId: call._id,
    callVersion: call.version,
    chapterId: chapter._id,
    chapterVersion: chapter.version,
    authorityRevision: call.authorityRevision,
    holderParticipantId: "confirmed-remote",
    holderRole: "remote",
    status: "OPEN",
    currentTurnId: "open-turn",
    sceneId: scene._id,
    version: 4,
    expiresAt: ISSUED_AT + 60_000,
  };
  const turn = {
    schemaVersion: 1,
    callId: call._id,
    chapterId: chapter._id,
    batonId: baton._id,
    recordingId: recording._id,
  };
  const job = {
    _id: scene.illustrationJobId,
    schemaVersion: 1,
    environment: "test",
    processingMode: "synthetic",
    status: "published",
    callId: call._id,
    chapterId: chapter._id,
    turnId: scene.turnId,
    terminalAt: scene.publishedAt,
    batonVersion: 3,
    attempt: 1,
    illustration: image,
    "illustration.key": image.key,
    settlements: [
      {
        attempt: 1,
        outcome: "finished",
        sceneDigest: digest(
          JSON.stringify([scene.art, caption, false, [image.sha256, image.version]]),
        ),
      },
    ],
  };
  Object.assign(db.tables, {
    callSessions: [call],
    chapters: [chapter],
    chapterRecordings: [recording],
    chapterBatons: [baton],
    chapterTurnScenes: [scene],
    chapterTurnJobs: [job],
    chapterTurns: [
      {
        ...turn,
        _id: scene.turnId,
        openedBatonVersion: 1,
        state: { kind: "published", sceneId: scene._id, publishedAt: scene.publishedAt },
      },
      {
        ...turn,
        _id: baton.currentTurnId,
        role: baton.holderRole,
        speakerId: baton.holderParticipantId,
        state: { kind: "open" },
      },
    ],
  });
  await db.runMutation(() =>
    db.db.patch(GRANT_ID, {
      scopes: ["child_session", "chapter_capture", "submitted_turn_processing"],
    }),
  );
  Object.assign(db.caller.db, {
    normalizeId: (table: string, id: string) =>
      table === "callSessions" && id === call._id ? id : null,
  });
  setup.locked.mockReturnValue({ _id: baton.setupId });
  setup.authority.mockImplementation((_ctx, environment, device, callId, sid) =>
    environment === "test" &&
    device._id === callerDeviceId &&
    callId === call._id &&
    sid === command.participantSid
      ? {
          environment,
          call,
          chapter,
          recording,
          role: "remote",
          room: { binding: { remoteParticipantId: baton.holderParticipantId } },
        }
      : null,
  );
  const view = (await turns.read._handler(db.caller, command)) as ChapterTurnView;
  expect(view).toMatchObject({
    callId: call._id,
    phase: "open",
    role: "remote",
    scene: { version: scene.version, art: scene.art, caption, fallback: false },
  });
  return { db, view, image, scene, job };
}

type BridgeRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
};
type Fixture = {
  view: ChapterTurnView;
  participantSid: string;
  subject: string;
  post(request: BridgeRequest): Promise<string | null>;
  mount(): Promise<void>;
  emit(next: string): Promise<void>;
  response(index: number): Promise<string | null>;
  deliver(index: number): Promise<void>;
  decode(): Promise<number[]>;
  snapshot(): {
    art: string | null;
    uri: string | null;
    opacity: string | null;
    caption: string | null;
    cancelled: string[];
    requests: string[][];
    tokenOptions: unknown[];
  };
};
declare global {
  interface Window {
    expoChain: Fixture;
    expoChainSeed: Pick<Fixture, "view" | "participantSid" | "subject" | "post">;
    postIllustration: Fixture["post"];
  }
}

const entry = "virtual:expo-illustration-chain";
const stubs: Record<string, string> = {
  expo: `export function requireOptionalNativeModule(name) {
    if (name !== "StoryTimeThumbnail") throw Error("Unexpected native module");
    return window.expoBridge;
  }`,
  "./ChapterTurnIllustration": `import { createElement } from "react";
    export const ChapterTurnIllustration = ({ art }) => createElement("div", { "data-art": art });`,
  "../ui/Text": `import { createElement } from "react";
    export const Text = ({ children }) => createElement("span", null, children);`,
  "react-native": `import { createElement } from "react";
    const change = new Set();
    export const AppState = {
      currentState: "active",
      emit(next) { this.currentState = next; change.forEach(listener => listener(next)); },
      addEventListener(name, listener) {
        if (name === "change") change.add(listener);
        return { remove: () => change.delete(listener) };
      }
    };
    export const Platform = { OS: "android" };
    export const StyleSheet = { create: value => value, absoluteFill: {} };
    export const View = ({ children }) => createElement("div", null, children);
    export const Image = ({ source, style, onLoad }) => createElement("img", {
      "data-webp": source.uri, style: Object.assign({}, ...style), onLoad,
    });`,
};
const browserFixture = `
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { PrivateChapterIllustration } from "native-illustration";
import { AppState } from "react-native";
window.IS_REACT_ACT_ENVIRONMENT = true;
const fixture = window.expoChain = { ...window.expoChainSeed };
const root = createRoot(document.getElementById("root"));
const pending = [];
const requests = [];
const cancelled = [];
const tokenOptions = [];
const auth = { sessionId: "${CALLER_SESSION}", userId: fixture.subject, getToken: async options => {
  tokenOptions.push(options);
  return "expo.jwt";
} };
window.expoBridge = {
  fetchIllustration(id, url, authorization, callId, participantSid, sceneVersion) {
    requests.push([id, url, authorization, callId, participantSid, sceneVersion]);
    if (!/^[1-9][0-9]*$/.test(sceneVersion) || !Number.isSafeInteger(Number(sceneVersion))) {
      throw new Error("Expected a canonical scene version");
    }
    const response = fixture.post({
      url,
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ callId, participantSid, sceneVersion: Number(sceneVersion) }),
    });
    return new Promise(resolve => pending.push({ response, resolve }));
  },
  // Cancellation is observed but deliberately cannot stop an already completed reply.
  cancel(id) { cancelled.push(id); }
};
fixture.mount = () => act(async () => root.render(createElement(PrivateChapterIllustration, {
  view: fixture.view, auth, participantSid: fixture.participantSid,
}, createElement("p", { id: "caption" }, fixture.view.scene.caption))));
fixture.emit = next => act(async () => AppState.emit(next));
fixture.response = index => pending[index].response;
fixture.deliver = index => act(async () => pending[index].resolve(await fixture.response(index)));
fixture.decode = async () => {
  const source = document.querySelector("[data-webp]");
  const image = new Image();
  image.src = source.dataset.webp;
  await image.decode();
  await act(async () => source.dispatchEvent(new Event("load")));
  return [image.naturalWidth, image.naturalHeight];
};
fixture.snapshot = () => {
  const image = document.querySelector("[data-webp]");
  return {
    art: document.querySelector("[data-art]")?.dataset.art ?? null,
    uri: image?.dataset.webp ?? null,
    opacity: image?.style.opacity ?? null,
    caption: document.querySelector("#caption")?.textContent ?? null,
    requests, cancelled, tokenOptions,
  };
};`;

async function bundle() {
  const fromVitest = createRequire(require.resolve("vitest/package.json"));
  const vitePath = join(dirname(fromVitest.resolve("vite/package.json")), "dist/node/index.js");
  const vite = (await import(
    /* @vite-ignore */ pathToFileURL(vitePath).href
  )) as typeof import("vitest/node").Vite;
  const component = fileURLToPath(new URL("./PrivateChapterIllustration.tsx", import.meta.url));
  const result = await vite.build({
    configFile: false,
    envFile: false,
    esbuild: { jsx: "automatic" },
    define: {
      "process.env.NODE_ENV": JSON.stringify("development"),
      "process.env.EXPO_PUBLIC_STORYTIME_API_URL": JSON.stringify(origin),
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
        name: "expo-illustration-chain",
        enforce: "pre",
        resolveId(id) {
          if (id === entry) return "\0" + entry;
          if (id === "native-illustration") return component;
          if (Object.hasOwn(stubs, id)) return "\0native:" + id;
        },
        load(id) {
          if (id === "\0" + entry) return browserFixture;
          if (id.startsWith("\0native:")) return stubs[id.slice("\0native:".length)];
        },
      },
    ],
  });
  if (Array.isArray(result) || !("output" in result))
    throw new Error("Expected one fixture bundle");
  const script = result.output.find((file) => file.type === "chunk");
  if (!script) throw new Error("Missing mounted Expo fixture bundle");
  return script.code;
}

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

it("delivers pinned artwork only with current consent and ignores a late authorized reply in background", async () => {
  const root = await mkdtemp(join(tmpdir(), "storytime-expo-illustration-"));
  const opened = barrier();
  const proceed = barrier();
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let pendingGateway: Promise<Response> | undefined;
  try {
    for (const [key, value] of Object.entries({
      NODE_ENV: "test",
      CHAPTER_TURN_PROCESSING: "synthetic",
      STORYTIME_REPLAY_ROOT: root,
      CONVEX_SITE_URL: new URL(resolverUrl).origin,
      REPLAY_GATEWAY_KEY: gatewayKey,
      CLERK_SECRET_KEY: "synthetic",
      CLERK_JWT_ISSUER_DOMAIN: "https://synthetic.example",
    }))
      vi.stubEnv(key, value);
    const { db, view, image, scene, job } = await seed(root);
    const identity = await db.caller.auth.getUserIdentity();
    if (identity?.sid !== CALLER_SESSION || identity.issuer !== "https://synthetic.example") {
      throw new Error("Missing synthetic caller identity");
    }
    const before = await db.db.get(GRANT_ID);
    expect(before).toMatchObject({
      status: "VERIFIED",
      version: 2,
      scopes: ["child_session", "chapter_capture", "submitted_turn_processing"],
    });
    clerk.verifyToken.mockImplementation(async (jwt: string) => {
      if (jwt !== "expo.jwt" && jwt !== "convex.jwt")
        throw new Error("Unexpected synthetic bearer");
      return {
        iss: identity.issuer,
        sid: identity.sid,
        sub: identity.subject,
        aud: jwt === "convex.jwt" ? "convex" : undefined,
        iat: ISSUED_AT / 1000 - 1,
        exp: ISSUED_AT / 1000 + 30,
      };
    });
    clerk.getToken.mockResolvedValue({ jwt: "convex.jwt" });

    const route = router.lookup(new URL(resolverUrl).pathname, "POST");
    if (!route) throw new Error("Missing registered Convex resolver");
    const timeline: string[] = [];
    const runQuery = vi.fn((ref: FunctionReference<"query">, args: unknown) => {
      expect(getFunctionName(ref)).toBe("chapterTurns:resolveIllustration");
      expect(args).toEqual(command);
      return turns.resolveIllustration._handler(db.caller, args);
    });
    type ResolverContext = { auth: TestContext["auth"]; runQuery: typeof runQuery };
    const resolver = route[0] as unknown as {
      _handler(ctx: ResolverContext, request: Request): Promise<Response>;
    };
    const outbound = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(resolverUrl);
      expect(request.method).toBe("POST");
      expect(request.headers.get("authorization")).toBe("Bearer convex.jwt");
      expect(request.headers.get("x-storytime-replay-gateway-key")).toBe(gatewayKey);
      const response = await resolver._handler({ auth: db.caller.auth, runQuery }, request);
      if (response.ok) expect(await response.clone().json()).toEqual({ image });
      timeline.push(`resolve:${response.status}`);
      return response;
    });
    vi.stubGlobal("fetch", outbound);

    const readPinned = LocalPrivateReplayStorage.prototype.readPinned;
    const reads = vi
      .spyOn(LocalPrivateReplayStorage.prototype, "readPinned")
      .mockImplementation(async function (this: LocalPrivateReplayStorage, reference, options) {
        expect(reference).toEqual(image);
        const stream = await readPinned.call(this, reference, options);
        timeline.push("pinned");
        if (reads.mock.calls.length !== 3) return stream;
        // Pause consumption after opening the real pinned stream. The gateway will still
        // verify the full content and run its second resolver call once released.
        return Readable.from(
          (async function* () {
            try {
              opened.release();
              await proceed.reached;
              yield* stream;
            } finally {
              stream.destroy();
            }
          })(),
        );
      });

    const script = await bundle();
    browser = await chromium.launch({ args: ["--disable-background-networking"] });
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
    const page = await context.newPage();
    await page.setContent('<main id="root"></main>');
    const responses: { status: number; length: number; type: string | null }[] = [];
    await page.exposeFunction("postIllustration", async ({ url, ...init }: BridgeRequest) => {
      expect({ url, ...init }).toEqual({
        url: endpoint,
        method: "POST",
        headers: { authorization: "Bearer expo.jwt", "content-type": "application/json" },
        body: JSON.stringify(command),
      });
      pendingGateway = POST(new Request(url, init));
      const response = await pendingGateway;
      const type = response.headers.get("content-type");
      const bytes = Buffer.from(await response.arrayBuffer());
      responses.push({ status: response.status, length: bytes.length, type });
      return response.status === 200 &&
        type === "image/webp" &&
        bytes.length > 0 &&
        bytes.length <= 4 * 1024 * 1024
        ? bytes.toString("base64")
        : null;
    });
    await page.evaluate(
      ({ view, participantSid, subject }) => {
        window.expoChainSeed = { view, participantSid, subject, post: window.postIllustration };
      },
      { view, participantSid: command.participantSid, subject: identity.subject },
    );
    await page.addScriptTag({ content: script });

    const actInPage = <K extends "mount" | "emit" | "response" | "deliver" | "decode" | "snapshot">(
      method: K,
      arg?: Parameters<Fixture[K]>[0],
    ) =>
      page.evaluate(
        ({ method, arg }) => {
          const fixture = window.expoChain;
          return (fixture[method] as (value: typeof arg) => ReturnType<Fixture[K]>)(arg);
        },
        { method, arg },
      );
    const fallback = { art: "stars", uri: null, caption };
    const raw = webp.toString("base64");
    const uri = "data:image/webp;base64," + raw;

    await actInPage("mount");
    expect(await actInPage("snapshot")).toMatchObject(fallback);
    await actInPage("deliver", 0);
    expect({ responses, timeline }).toEqual({
      responses: [{ status: 200, length: webp.length, type: "image/webp" }],
      timeline: ["resolve:200", "pinned", "resolve:200"],
    });
    expect(await actInPage("snapshot")).toMatchObject({ ...fallback, uri, opacity: "0" });
    expect(await actInPage("decode")).toEqual([16, 12]);
    expect(await actInPage("snapshot")).toMatchObject({ art: null, uri, opacity: "", caption });

    await actInPage("emit", "background");
    expect(await actInPage("snapshot")).toMatchObject(fallback);
    await actInPage("emit", "active");
    expect(await actInPage("response", 1)).toBe(raw);
    await actInPage("emit", "background");
    await actInPage("deliver", 1);
    expect(await actInPage("snapshot")).toMatchObject({
      ...fallback,
      cancelled: ["illustration_2"],
    });

    await actInPage("emit", "active");
    const delayed = actInPage("response", 2);
    await Promise.race([
      opened.reached,
      delayed.then(() => {
        throw new Error("The gateway replied before consumption of the pinned stream");
      }),
    ]);
    const accepted = ["resolve:200", "pinned", "resolve:200"];
    expect(timeline).toEqual([...accepted, ...accepted, "resolve:200", "pinned"]);
    expect(await actInPage("snapshot")).toMatchObject(fallback);
    await db.runMutation(() =>
      db.db.patch(GRANT_ID, { status: "REVOKED", withdrawnAt: ISSUED_AT }),
    );
    expect(await db.db.get(GRANT_ID)).toEqual({
      ...before,
      status: "REVOKED",
      withdrawnAt: ISSUED_AT,
    });
    timeline.push("withdrawn");
    proceed.release();
    expect(await delayed).toBeNull();
    await actInPage("deliver", 2);
    expect(await actInPage("snapshot")).toMatchObject(fallback);

    await actInPage("emit", "background");
    await actInPage("emit", "active");
    await actInPage("deliver", 3);
    expect(await actInPage("snapshot")).toMatchObject({
      ...fallback,
      cancelled: ["illustration_2"],
      requests: Array.from({ length: 4 }, (_, index) => [
        `illustration_${index + 1}`,
        endpoint,
        "Bearer expo.jwt",
        command.callId,
        command.participantSid,
        String(command.sceneVersion),
      ]),
      tokenOptions: Array.from({ length: 4 }, () => ({ skipCache: true })),
    });
    const success = { status: 200, length: webp.length, type: "image/webp" };
    const denial = { status: 403, length: 0, type: null };
    expect(responses).toEqual([success, success, denial, denial]);
    expect(timeline).toEqual([
      ...accepted,
      ...accepted,
      "resolve:200",
      "pinned",
      "withdrawn",
      "resolve:403",
      "resolve:403",
    ]);
    expect(reads).toHaveBeenCalledTimes(3);
    expect(runQuery).toHaveBeenCalledTimes(7);
    expect(clerk.getToken.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [CALLER_SESSION, "convex"]),
    );
    expect(await db.db.get(scene._id)).toEqual(scene);
    expect(await db.db.get(job._id)).toEqual(job);
  } finally {
    proceed.release();
    await browser?.close();
    await pendingGateway?.catch(() => {});
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
