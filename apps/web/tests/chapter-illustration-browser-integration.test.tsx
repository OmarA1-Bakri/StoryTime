import { chromium, expect as browserExpect, type Page } from "@playwright/test";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { chapterTurnStages } from "../../../packages/validators/src/chapterTurnProcessing";
import { preparePrivateChapterIllustration } from "../../worker/src/jobs/privateChapterIllustration";
import {
  createChapterIllustrationClient,
  createChapterTurnClient,
} from "../../worker/src/providers/chapterTurnClient";
import { PrivateIllustrationStore } from "../../worker/src/providers/storage/PrivateIllustrationStore";
import { LocalPrivateReplayStorage } from "../../worker/src/providers/storage/PrivateReplayStorage";
import { POST } from "../app/api/chapter-illustration/route";
import { chapterTurnsViewSchema, type ChapterTurnsView } from "../app/app/calls/chapter-turns";
import { CALLER_SESSION, GRANT_ID } from "./fixtures/callDb";
import { FAMILY_ID, ISSUED_AT, PROFILE_ID, type TestContext } from "./fixtures/invitationDb";
import { createRecordingFixture, devices, request } from "./fixtures/recordingDb";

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

const setupAuthority = vi.hoisted(() => ({ live: vi.fn(), participant: vi.fn(), locked: vi.fn() }));
vi.mock("../../../convex/lib/chapterSetup", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readLiveSetupAuthority: setupAuthority.live,
  readSetupAuthority: setupAuthority.participant,
  readLockedSetup: setupAuthority.locked,
}));

const clerk = vi.hoisted(() => ({ verifyToken: vi.fn(), getToken: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({
  verifyToken: clerk.verifyToken,
  clerkClient: async () => ({ sessions: { getToken: clerk.getToken } }),
}));

type Handler = { _handler: (ctx: TestContext, args: unknown) => Promise<unknown> };
type RunFunction = (
  ref: FunctionReference<"query" | "mutation">,
  args: unknown,
) => Promise<unknown>;
type HttpAction = {
  _handler(
    ctx: { auth: TestContext["auth"]; runQuery: RunFunction; runMutation: RunFunction },
    request: Request,
  ): Promise<Response>;
};
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const turnHandlers = await vi.importActual<Record<string, Handler>>("../../../convex/chapterTurns");

declare global {
  interface Window {
    illustrationChain: {
      view: ChapterTurnsView;
      revoked: number;
      authority(active: boolean): void;
      mount(sessionId?: string): void;
    };
  }
}

const callId = "call";
const participantSid = "PA_remote_fixture";
const caption = "The stars are gone, but one little sparkle is waiting by the path.";
const submittedAt = ISSUED_AT + 500;
const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA", "base64");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const convexSite = "http://127.0.0.1:3211";
const turnSecret = "synthetic-browser-chain-turn-credential";
const gatewayKey = "synthetic-browser-chain-gateway-credential";
const browserPath = "/api/chapter-illustration";
const resolverPath = "/internal/chapter-turn/resolve-illustration";

function registeredAction(path: string) {
  const matched = http.lookup(path, "POST");
  if (!matched) throw new Error("Missing registered Convex route");
  return matched[0] as unknown as HttpAction;
}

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
              return { ok: true, value: window.illustrationChain.view };
            }
            export async function changeChapterTurn() { throw Error("Unexpected baton command"); }`;
          }
          if (id !== entry) return;
          return `import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ChapterTurnsPanel } from ${JSON.stringify(panel)};
const fixture = window.illustrationChain;
const { callId, authorityRevision, role, version, chapterVersion, batonVersion } = fixture.view;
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
    locked: { callId, authorityRevision, role, version, chapterVersion, batonVersion, choices: [] },
    sessionId, participantSid, room, focusOnLock: false,
  }));
};`;
        },
      },
    ],
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected one panel bundle");
  const script = result.output.find((file) => file.type === "chunk");
  if (!script || script.type !== "chunk") throw new Error("Missing panel test bundle");
  return script.code;
}

async function submitTurn() {
  const fixture = createRecordingFixture();
  const { deviceId } = await fixture.runMutation(() =>
    devices.register._handler(fixture.caller, { environment: "test", platform: "ios" }),
  );
  const call = {
    _id: callId,
    version: 8,
    authorityRevision: 4,
    environment: "test",
    chapterId: "chapter",
    profileId: PROFILE_ID,
    familyId: FAMILY_ID,
    open: true,
    status: "ACTIVE",
    consentGrantId: GRANT_ID,
    consentGrantVersion: 2,
  };
  const chapter = { _id: call.chapterId, version: 6, status: "STORY_ACTIVE" };
  const binding = {
    environment: "test",
    callId: call._id,
    chapterId: chapter._id,
    authorityRevision: 3,
    chapterRoomName: "room-chapter",
    roomSid: "RM_fixture",
    remoteParticipantId: "confirmed-remote",
    childParticipantId: "confirmed-child",
    supervisorParticipantId: "confirmed-supervisor",
  };
  const recording = {
    _id: "recording",
    callId: call._id,
    chapterId: chapter._id,
    version: 3,
    startedAt: ISSUED_AT - 1000,
    binding,
  };
  const connections = { remote: participantSid, child: "PA_child_fixture" };
  const setup = {
    _id: "setup",
    callId: call._id,
    recordingId: recording._id,
    choices: [
      { category: "character", optionId: "character-moon-cat" },
      { category: "setting", optionId: "setting-cloud-garden" },
      { category: "problem", optionId: "problem-lost-stars" },
      { category: "tone", optionId: "tone-cozy" },
      { category: "visualFormat", optionId: "visual-format-picture-book" },
    ],
  };
  const baton = {
    _id: "baton",
    schemaVersion: 1,
    setupId: setup._id,
    callId: call._id,
    callVersion: call.version,
    chapterId: chapter._id,
    chapterVersion: chapter.version,
    authorityRevision: call.authorityRevision,
    holderRole: "remote",
    holderParticipantId: binding.remoteParticipantId,
    status: "OPEN",
    openedAt: ISSUED_AT,
    expiresAt: ISSUED_AT + 120_000,
    version: 1,
  };
  const segment = {
    _id: "microphone-segment",
    chapter: binding,
    recordingId: recording._id,
    role: "remote",
    source: "microphone",
    participantSid: connections.remote,
    trackSid: "TR_microphone_fixture",
    publishedAt: ISSUED_AT - 100,
    confirmedAt: ISSUED_AT - 100,
    open: true,
    stopRequested: false,
  };
  Object.assign(fixture.tables, {
    callSessions: [call],
    chapters: [chapter],
    chapterRecordings: [recording],
    chapterSetups: [setup],
    chapterBatons: [baton],
    chapterSegments: [segment],
  });
  await fixture.db.patch(GRANT_ID, {
    scopes: ["child_session", "chapter_capture", "submitted_turn_processing"],
  });
  setupAuthority.locked.mockReturnValue(setup);
  const authority = {
    environment: "test",
    call,
    chapter,
    recording,
    connections,
    role: "remote",
    profile: { ageBand: "6-8" },
    room: {
      binding,
      media: binding,
      provision: {
        roomSid: binding.roomSid,
        handoffRevision: binding.authorityRevision,
        authorityRevision: call.authorityRevision,
      },
    },
  };
  setupAuthority.live.mockImplementation((_ctx, environment, requestedCall) =>
    environment === "test" && requestedCall === callId ? authority : null,
  );
  setupAuthority.participant.mockImplementation((_ctx, environment, device, requestedCall, sid) =>
    environment === "test" &&
    device._id === deviceId &&
    requestedCall === callId &&
    sid === participantSid
      ? authority
      : null,
  );
  const internal = fixture.asAdult(null);
  const scheduler = { runAt: async () => "scheduled" };
  Object.assign(internal, { scheduler });
  Object.assign(fixture.caller, { scheduler });
  const command = (kind: "start" | "submit", requestId: string) =>
    fixture.runMutation(() =>
      turnHandlers.command._handler(fixture.caller, {
        callId: call._id,
        participantSid: connections.remote,
        command: kind,
        requestId,
        expectedCallVersion: call.version,
        expectedAuthorityRevision: call.authorityRevision,
        expectedChapterVersion: chapter.version,
        expectedBatonVersion: baton.version,
      }),
    );
  expect(await command("start", request(301))).toMatchObject({ phase: "capturing" });
  vi.setSystemTime(submittedAt);
  expect(await command("submit", request(302))).toMatchObject({ phase: "processing" });
  expect(fixture.tables.chapterTurnJobs).toHaveLength(1);

  const invoke: RunFunction = (ref, args) => {
    const [module, name] = getFunctionName(ref).split(":");
    if (module !== "chapterTurns" || !Object.hasOwn(turnHandlers, name)) {
      throw new Error("Unexpected synthetic Convex function");
    }
    return fixture.runMutation(() => turnHandlers[name]._handler(internal, args));
  };
  // The in-memory query fixture treats indexed fields as flat property names.
  const [job] = fixture.tables.chapterTurnJobs;
  Object.defineProperty(job, "illustration.key", {
    get: () => (job.illustration as { key?: string } | undefined)?.key,
  });
  Object.assign(fixture.caller.db, {
    normalizeId: (table: string, id: string) =>
      table === "callSessions" && id === callId ? id : null,
  });
  return { fixture, invoke };
}

async function publish(root: string) {
  const { fixture, invoke } = await submitTurn();
  const transport: typeof fetch = (input, init) => {
    const incoming = new Request(input, init);
    const { origin, pathname } = new URL(incoming.url);
    expect(origin).toBe(convexSite);
    expect(pathname).toMatch(/^\/internal\/chapter-turn\//);
    return registeredAction(pathname)._handler(
      { auth: fixture.asAdult(null).auth, runQuery: invoke, runMutation: invoke },
      incoming,
    );
  };
  const signal = new AbortController().signal;
  const turns = createChapterTurnClient(convexSite, turnSecret, transport);
  const [job] = fixture.tables.chapterTurnJobs;
  const { job: lease } = await turns.claim({ jobId: job._id, workerId: "browser-worker" }, signal);
  if (!lease) throw new Error("Could not claim synthetic turn");
  const { jobId, workerId, leaseToken, seal } = lease;
  const fence = { jobId, workerId, leaseToken };
  const storage = new LocalPrivateReplayStorage({ rootDirectory: root });
  const review = vi.fn(async ({ bytes, sha256: digest }: { bytes: Buffer; sha256: string }) => {
    expect(bytes).toEqual(webp);
    return { sha256: digest, flagged: false, categories: [] };
  });
  const prepared = await preparePrivateChapterIllustration(
    {
      scope: {
        status: seal.status,
        environment: seal.track.environment,
        chapterId: seal.track.chapterId,
        turnId: seal.turnId,
      },
      imagePrompt: "A synthetic paper lantern",
    },
    {
      image: {
        generate: async () => ({
          bytes: Buffer.from(webp),
          contentType: "image/webp",
          width: 16,
          height: 12,
        }),
      },
      safety: { moderateImage: review },
      storage: new PrivateIllustrationStore(storage, storage),
      authorize: async (_scope, active) => (await turns.heartbeat(fence, active)).job !== null,
      ...createChapterIllustrationClient(convexSite, turnSecret, lease, transport),
    },
    signal,
  );
  const image = await prepared.persist(signal);
  expect(review).toHaveBeenCalledTimes(1);
  expect(image).toMatchObject({
    sha256: sha256(webp),
    byteLength: webp.length,
    width: 16,
    height: 12,
  });
  expect(
    await turns.finish(
      {
        ...fence,
        output: {
          kind: "approved",
          caption,
          storyBeat: "A lantern lights up.",
          nextTurnPrompt: "Where does the path lead?",
          image: { art: "stars", illustration: { sha256: image.sha256, version: image.version } },
          usage: chapterTurnStages.map((stage, index) => ({
            stage,
            status: "succeeded",
            provider: "fixture",
            model: "synthetic",
            units: index === 0 ? 500 : 1,
            unit: index === 0 ? "audio_ms" : "request",
            costMicros: 0,
          })),
        },
      },
      signal,
    ),
  ).toEqual({ accepted: true });

  const view = chapterTurnsViewSchema.parse(
    await turnHandlers.read._handler(fixture.caller, { callId, participantSid }),
  );
  expect(view.scene).toEqual({ version: 1, art: "stars", caption, fallback: false });
  expect(fixture.snapshot().chapterTurnJobs[0]).toMatchObject({
    status: "published",
    illustration: image,
    settlements: [{ outcome: "finished" }],
  });
  expect(fixture.tables.chapterTurnScenes).toEqual([
    expect.objectContaining({
      turnId: seal.turnId,
      illustrationJobId: jobId,
      source: "reviewed_sample",
      fallback: false,
    }),
  ]);
  expect(fixture.tables.chapterSetupEvents.slice(-3).map(({ kind }) => kind)).toEqual([
    "scene_published",
    "baton_passed",
    "baton_open",
  ]);
  return { fixture, view, image };
}

function deferred() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (release = resolve));
  return { release, reached };
}

async function removeScratch(root: string, prefix: string) {
  if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith(prefix)) {
    throw new Error("Unexpected synthetic storage directory");
  }
  await rm(root, { recursive: true, force: true });
}

const art = (page: Page) => page.locator(".calls-turn-private-art");

async function expectCatalogue(page: Page) {
  await browserExpect(art(page)).toHaveCount(0);
  await browserExpect(page.locator(".calls-turn-art")).toHaveAttribute("data-art", "stars");
  await browserExpect(page.getByText(caption, { exact: true })).toBeVisible();
}

async function mount(page: Page, origin: string, script: string, view: ChapterTurnsView) {
  await page.goto(origin);
  await page.clock.install({ time: submittedAt });
  await page.clock.pauseAt(submittedAt + 1);
  await page.evaluate((view) => {
    const notMounted = () => {
      throw new Error("The panel fixture has not loaded");
    };
    const fixture = { view, revoked: 0, authority: notMounted, mount: notMounted };
    window.illustrationChain = fixture;
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url) => {
      fixture.revoked++;
      revoke(url);
    };
  }, view);
  await page.addScriptTag({ content: script });
}

it("delivers the saved approved WebP to Chromium and rechecks a withdrawn grant before delivery", async () => {
  const prefix = "storytime-illustration-browser-";
  const root = await mkdtemp(join(tmpdir(), prefix));
  const readOpened = deferred();
  const continueRead = deferred();
  const timeline: string[] = [];
  const bridgeErrors: unknown[] = [];
  const browserReplies: { status: number; length: number; type: string | null }[] = [];
  let origin = "";
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      if (incoming.url === "/" && incoming.method === "GET") {
        outgoing.writeHead(200, { "content-type": "text/html" });
        outgoing.end('<main id="root"></main>');
        return;
      }
      if (incoming.url !== browserPath || incoming.method !== "POST") {
        outgoing.writeHead(404).end();
        return;
      }
      expect(incoming.headers).toMatchObject({
        origin,
        "sec-fetch-site": "same-origin",
        cookie: "__session=browser.jwt",
      });
      expect(incoming.headers.authorization).toBeUndefined();
      const response = await POST(
        new Request(origin + browserPath, {
          method: "POST",
          headers: incoming.rawHeaders.flatMap((name, index, headers) =>
            index % 2 === 0 ? [[name, headers[index + 1]!]] : [],
          ),
          body: new Uint8Array(await buffer(incoming)),
        }),
      );
      const bytes = Buffer.from(await response.arrayBuffer());
      const type = response.headers.get("content-type");
      expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
      for (const name of ["location", "etag", "content-range", "set-cookie"]) {
        expect(response.headers.has(name)).toBe(false);
      }
      if (response.ok) expect(bytes).toEqual(webp);
      browserReplies.push({ status: response.status, length: bytes.length, type });
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(bytes);
    })().catch((error: unknown) => {
      bridgeErrors.push(error);
      outgoing.writeHead(500).end();
    });
  });

  try {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ISSUED_AT);
    for (const [name, value] of Object.entries({
      NODE_ENV: "test",
      APP_ENV: "test",
      CHAPTER_TURN_PROCESSING: "synthetic",
      CHAPTER_TURN_WORKER_SECRET: turnSecret,
      STORYTIME_SYNTHETIC_PROCESSOR_RETENTION: undefined,
      STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE: undefined,
      STORYTIME_REPLAY_ROOT: root,
      CONVEX_SITE_URL: convexSite,
      REPLAY_GATEWAY_KEY: gatewayKey,
      CLERK_SECRET_KEY: "synthetic",
      CLERK_JWT_ISSUER_DOMAIN: "https://issuer.invalid",
      VPC_PROVIDER: "mock",
      STORYTIME_CONSENT_NOTICE_VERSION: "notice-call",
      STORYTIME_CONSENT_TERMS_VERSION: "terms-call",
      STORYTIME_CONSENT_PRIVACY_VERSION: "privacy-call",
    })) {
      vi.stubEnv(name, value);
    }
    const outbound = vi.fn<typeof fetch>(async () => {
      throw new Error("Unexpected external fetch");
    });
    vi.stubGlobal("fetch", outbound);
    const { fixture, view, image } = await publish(root);
    const published = fixture.snapshot().chapterTurnJobs;
    const command = { callId, participantSid, sceneVersion: view.scene!.version };

    await new Promise<void>((listen, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", listen);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback address");
    origin = "http://127.0.0.1:" + address.port;
    vi.stubEnv("STORYTIME_WEB_ORIGINS", origin);
    const actor = await fixture.caller.auth.getUserIdentity();
    if (!actor) throw new Error("Missing synthetic caller");
    clerk.verifyToken.mockImplementation(async (jwt: string) => {
      expect(["browser.jwt", "convex.jwt"]).toContain(jwt);
      return {
        iss: "https://issuer.invalid",
        sub: actor.subject,
        sid: CALLER_SESSION,
        azp: origin,
        aud: jwt === "convex.jwt" ? "convex" : undefined,
        iat: Math.floor(submittedAt / 1000) - 1,
        exp: Math.floor(submittedAt / 1000) + 30,
      };
    });
    clerk.getToken.mockResolvedValue({ jwt: "convex.jwt" });

    const query = vi.fn<RunFunction>((ref, args) => {
      expect(getFunctionName(ref)).toBe("chapterTurns:resolveIllustration");
      expect(args).toEqual(command);
      return turnHandlers.resolveIllustration._handler(fixture.caller, args);
    });
    outbound.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(convexSite + resolverPath);
      expect(request.method).toBe("POST");
      expect(request.cache).toBe("no-store");
      expect(request.redirect).toBe("error");
      expect(request.headers.get("authorization")).toBe("Bearer convex.jwt");
      expect(request.headers.get("x-storytime-replay-gateway-key")).toBe(gatewayKey);
      expect(request.headers.has("cookie")).toBe(false);
      const response = await registeredAction(resolverPath)._handler(
        { auth: fixture.caller.auth, runQuery: query, runMutation: invokeUnexpectedMutation },
        request,
      );
      timeline.push(`resolve:${response.status}`);
      if (response.ok) expect(await response.clone().json()).toEqual({ image });
      return response;
    });

    const readPinned = LocalPrivateReplayStorage.prototype.readPinned;
    const reads = vi
      .spyOn(LocalPrivateReplayStorage.prototype, "readPinned")
      .mockImplementation(async function (this: LocalPrivateReplayStorage, reference, options) {
        expect(reference).toEqual(image);
        const stream = await readPinned.call(this, reference, options);
        timeline.push("pinned-read");
        if (reads.mock.calls.length === 2) {
          readOpened.release();
          await continueRead.reached;
        }
        return stream;
      });

    const script = await panelBundle();
    browser = await chromium.launch({ args: ["--disable-background-networking"] });
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.addCookies([
      { name: "__session", value: "browser.jwt", url: origin, httpOnly: true },
    ]);
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const shown = await context.newPage();
    await mount(shown, origin, script, view);
    await shown.evaluate(() => window.illustrationChain.mount());
    await browserExpect(art(shown)).toBeVisible();
    await browserExpect(art(shown)).toHaveAttribute("src", /^blob:/);
    await browserExpect(shown.getByText(caption, { exact: true })).toBeVisible();
    expect(timeline).toEqual(["resolve:200", "pinned-read", "resolve:200"]);
    expect(
      await art(shown).evaluate(async (node: HTMLImageElement) => {
        const bytes = await (await fetch(node.src)).arrayBuffer();
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        return {
          width: node.naturalWidth,
          height: node.naturalHeight,
          digest: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
        };
      }),
    ).toEqual({ width: 16, height: 12, digest: sha256(webp) });

    const delayed = await context.newPage();
    await mount(delayed, origin, script, view);
    const responseFor = () =>
      delayed.waitForResponse((response) => response.url() === origin + browserPath, {
        timeout: 12_000,
      });
    const pending = responseFor();
    await delayed.evaluate(() => window.illustrationChain.mount());
    await Promise.race([
      readOpened.reached,
      pending.then(() => {
        throw new Error("The browser response finished before the pinned-read barrier");
      }),
    ]);
    await expectCatalogue(delayed);
    expect(timeline).toEqual([
      "resolve:200",
      "pinned-read",
      "resolve:200",
      "resolve:200",
      "pinned-read",
    ]);

    await fixture.runMutation(() =>
      fixture.db.patch(GRANT_ID, { status: "REVOKED", withdrawnAt: Date.now() }),
    );
    expect(await fixture.db.get(GRANT_ID)).toMatchObject({
      status: "REVOKED",
      withdrawnAt: submittedAt,
    });
    timeline.push("withdrawn");
    await shown.evaluate(() => window.illustrationChain.authority(false));
    await expectCatalogue(shown);
    await browserExpect.poll(() => shown.evaluate(() => window.illustrationChain.revoked)).toBe(1);

    continueRead.release();
    expect((await pending).status()).toBe(403);
    await expectCatalogue(delayed);

    // Simulate a new client session with a stale scene projection after withdrawal.
    const retry = responseFor();
    await delayed.evaluate(() => window.illustrationChain.mount("session_retry"));
    expect((await retry).status()).toBe(403);
    await expectCatalogue(delayed);
    expect(bridgeErrors).toEqual([]);
    expect(browserReplies).toEqual([
      { status: 200, length: webp.length, type: "image/webp" },
      { status: 403, length: 0, type: null },
      { status: 403, length: 0, type: null },
    ]);
    expect(timeline.slice(-4)).toEqual(["pinned-read", "withdrawn", "resolve:403", "resolve:403"]);
    expect(query).toHaveBeenCalledTimes(5);
    expect(outbound).toHaveBeenCalledTimes(5);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(clerk.getToken.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [CALLER_SESSION, "convex"]),
    );
    expect(fixture.snapshot().chapterTurnJobs).toEqual(published);
  } finally {
    continueRead.release();
    await browser?.close();
    await new Promise<void>((closed) => server.close(() => closed()));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await removeScratch(root, prefix);
  }
}, 45_000);

const invokeUnexpectedMutation: RunFunction = async () => {
  throw new Error("Unexpected mutation from the illustration resolver");
};
