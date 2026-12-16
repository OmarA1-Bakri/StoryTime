import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { issueRecentAuthProof } from "@storytime/validators";
import type { RecentAuthCommand } from "@storytime/validators";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import type { ChapterEgressSegmentBinding } from "../../../app/api/internal/chapter-egress/provider";
import {
  createCallFixture,
  CALLER_SESSION,
  GRANT_ID,
  PHONE_SESSION,
  TABLET_SESSION,
} from "../../fixtures/callDb";
import {
  GUARDIAN_ID,
  identityFor,
  ISSUED_AT,
  OWNER_ID,
  type Row,
} from "../../fixtures/invitationDb";
import type { ChapterTurnCommand } from "../../../app/app/calls/chapter-turns";
import { composeClaimedChapter } from "../../../../worker/src/jobs/chapterComposition";
import { createTurnWorker, type SyntheticTrack } from "./turn-worker";

export const origin = "https://paired-chapter.test";
export const convexCloud = "https://paired-fixture.convex.cloud";
export const convexSite = "http://127.0.0.1:3211";
const illustrationPath = "/internal/chapter-turn/resolve-illustration";
export const issuer = "https://synthetic.example";
export const proofKey = "paired-chapter-synthetic-proof-key";
export const noticeVersion = "paired-recording-notice";
export { ISSUED_AT };

export type Role = "remote" | "nearby";
export type BrowserRole = Role | "owner";
type Source = "camera" | "microphone";
export const sessions = { remote: CALLER_SESSION, nearby: PHONE_SESSION, owner: TABLET_SESSION };
const sessionRole = new AsyncLocalStorage<BrowserRole>();
const tokenFor = (role: BrowserRole) => `synthetic-token-${role}`;

export function runAs<T>(role: BrowserRole, run: () => T) {
  return sessionRole.run(role, run);
}

export async function auth() {
  const role = sessionRole.getStore();
  if (!role) throw new Error("Missing paired test session");
  return {
    userId: role,
    sessionId: sessions[role],
    sessionClaims: { aud: "convex" },
    getToken: async () => tokenFor(role),
  };
}

export async function verifyToken(token: string) {
  const role = sessionRole.getStore();
  if (!role || (token !== sessions[role] && token !== tokenFor(role))) {
    throw new Error("Invalid synthetic replay session");
  }
  return {
    iss: issuer,
    sid: sessions[role],
    sub: role,
    iat: ISSUED_AT / 1000,
    exp: ISSUED_AT / 1000 + 3600,
    azp: origin,
    ...(token === tokenFor(role) ? { aud: "convex" } : {}),
  };
}

export async function clerkClient() {
  return {
    sessions: {
      async getToken(sessionId: string, template: string) {
        const session = await auth();
        if (sessionId !== session.sessionId || template !== "convex") {
          throw new Error("Invalid synthetic token request");
        }
        return { jwt: await session.getToken() };
      },
    },
  };
}

export async function checkWebActionFreshness({ expectedSession }: { expectedSession: string }) {
  return { ok: (await auth()).sessionId === expectedSession };
}

export async function issueWebActionAuthorization(input: {
  expectedSession: string;
  command: RecentAuthCommand;
}) {
  const session = await auth();
  const authorizedRole =
    input.command.action === "chapterDeletion:requestChapterDeletion" ? "owner" : "nearby";
  if (session.sessionId !== input.expectedSession || session.userId !== authorizedRole) {
    throw new Error("Invalid synthetic challenge session");
  }
  const iat = Math.floor(now / 1000);
  const recentAuthProof = await issueRecentAuthProof({
    key: proofKey,
    environment: "test",
    identity: {
      issuer,
      subject: identityFor(authorizedRole === "owner" ? OWNER_ID : GUARDIAN_ID).subject,
      sid: session.sessionId,
    },
    ...input.command,
    claims: { fva: [0, -1], iat, exp: iat + 120 },
    nowMs: now,
  });
  if (!recentAuthProof) throw new Error("Synthetic proof issuance failed");
  return { ok: true, recentAuthProof, convexToken: await session.getToken() };
}

type Fixture = ReturnType<typeof createCallFixture>;
type Context = Fixture["caller"];
type Handler = { _handler: (ctx: Context, args: Record<string, unknown>) => Promise<unknown> };
type Handlers = Record<string, Handler>;
type Action = (session: string, ...args: unknown[]) => Promise<unknown>;
type Query = ReturnType<Context["db"]["query"]>;

const activeBackend = new AsyncLocalStorage<ReturnType<typeof createBackend>>();

// Injected into the Node bundle. Unknown HTTP destinations fail closed before network I/O.
export const fetch: typeof globalThis.fetch = async (input, init) => {
  const backend = activeBackend.getStore();
  const role = sessionRole.getStore();
  if (
    !backend ||
    !role ||
    new Headers(init?.headers).get("authorization") !== `Bearer ${tokenFor(role)}`
  ) {
    throw new Error("Unexpected synthetic backend request");
  }
  const url = String(input);
  if (url === convexSite + illustrationPath) {
    return backend.illustrationIngress(role, new Request(url, init));
  }
  if (url.startsWith(convexSite + "/internal/chapter-vault/")) {
    return backend.replayIngress(role, new Request(url, init));
  }
  return backend.convex(role, url, init?.body);
};

let now = ISSUED_AT;
export const fixedNow = () => now;

const replayMutations = new Map([
  ["/internal/chapter-vault/authorize-playback", "chapterVault:authorizePlayback"],
  ["/internal/chapter-vault/replay-usage", "replayUsage:apply"],
  ["/internal/chapter-vault/played", "chapterVault:recordPlayback"],
]);
const workerFunctions = new Map([
  ["chapter-turn/list-ready", "chapterTurns:listWorkerReady"],
  ["chapter-turn/claim", "chapterTurns:claimWorker"],
  ["chapter-turn/heartbeat", "chapterTurns:heartbeatWorker"],
  ["chapter-turn/finish", "chapterTurns:finishWorker"],
  ["chapter-turn/fail", "chapterTurns:failWorker"],
  ["chapter-turn/reserve-illustration", "chapterTurns:reserveIllustration"],
  ["chapter-turn/confirm-illustration", "chapterTurns:confirmIllustration"],
  ["chapter-purge/list-ready", "chapterPurge:listReady"],
  ...["claim", "heartbeat", "authorize", "commit", "reconcile"].map(
    (operation) => [`chapter-purge/${operation}`, `chapterPurge:${operation}`] as const,
  ),
]);

export type ReplayEndpoint = "session" | "played" | "video" | "captions" | "thumbnail";
type ReplayHandler = (
  request: Request,
  context: { params: Promise<{ chapterId: string }> },
) => Promise<Response>;
type ReplayReply = { status: number; headers: Headers; bytes: Buffer };

// The shared memory DB handles top-level index fields. Capture indexes also query nested fields.
function nestedIndexQuery(query: Query): Query {
  return {
    ...query,
    withIndex(index, build) {
      const nested: { field: string; value: unknown }[] = [];
      const indexed = query.withIndex(index, (range) => {
        const capture = {
          ...range,
          eq(field: string, value: unknown) {
            if (field.includes(".")) nested.push({ field, value });
            else range.eq(field, value);
            return capture;
          },
        };
        return build(capture);
      });
      if (!nested.length) return indexed;
      const filter = (current: Query): Query => {
        const collect = async () =>
          (await current.collect()).filter((row) =>
            nested.every(
              ({ field, value }) =>
                field
                  .split(".")
                  .reduce<unknown>(
                    (part, key) =>
                      part !== null && typeof part === "object"
                        ? Reflect.get(part, key)
                        : undefined,
                    row,
                  ) === value,
            ),
          );
        return {
          ...current,
          order: (direction) => filter(current.order(direction)),
          collect,
          take: async (limit) => (await collect()).slice(0, limit),
          first: async () => (await collect())[0] ?? null,
          paginate: async ({ numItems, cursor }) => {
            const rows = await collect();
            const offset = Number(cursor ?? 0);
            const page = rows.slice(offset, offset + numItems);
            const next = offset + page.length;
            return { page, isDone: next >= rows.length, continueCursor: String(next) };
          },
        };
      };
      return filter(indexed);
    },
  };
}

export function createBackend() {
  // These modules are bundled with a generic Convex registration shim. The repository does not
  // track generated Convex files, and Playwright's Node loader does not use Vitest module mocks.
  const modules: Record<string, Handlers> = {
    users: require("../../../../../convex/users"),
    families: require("../../../../../convex/families"),
    profiles: require("../../../../../convex/profiles"),
    devices: require("../../../../../convex/devices"),
    calls: require("../../../../../convex/calls"),
    callInbox: require("../../../../../convex/callInbox"),
    adultLobby: require("../../../../../convex/adultLobby"),
    adultLobbyView: require("../../../../../convex/adultLobbyView"),
    recordingOps: require("../../../../../convex/recordingOps"),
    lobbyTransport: require("../../../../../convex/lobbyTransport"),
    childMode: require("../../../../../convex/childMode"),
    chapterView: require("../../../../../convex/chapterView"),
    chapterAccess: require("../../../../../convex/chapterAccess"),
    handoffClosure: require("../../../../../convex/handoffClosure"),
    chapterProvision: require("../../../../../convex/chapterProvision"),
    chapterPresence: require("../../../../../convex/chapterPresence"),
    chapterBoundary: require("../../../../../convex/chapterBoundary"),
    chapterRecording: require("../../../../../convex/chapterRecording"),
    chapterSegments: require("../../../../../convex/chapterSegments"),
    chapterSetup: require("../../../../../convex/chapterSetup"),
    chapterTurns: require("../../../../../convex/chapterTurns"),
    chapterShutdown: require("../../../../../convex/chapterShutdown"),
    chapterFinalization: require("../../../../../convex/chapterFinalization"),
    chapterRetention: require("../../../../../convex/chapterRetention"),
    chapterComposition: require("../../../../../convex/chapterComposition"),
    chapterVault: require("../../../../../convex/chapterVault"),
    chapterDeletion: require("../../../../../convex/chapterDeletion"),
    chapterPurge: require("../../../../../convex/chapterPurge"),
    replayUsage: require("../../../../../convex/replayUsage"),
  };
  const { default: http }: { default: HttpRouter } = require("../../../../../convex/http");
  const {
    stoppedSegmentFile,
  }: {
    stoppedSegmentFile(
      segment: Row,
      recording: Row,
      now: number,
    ): Promise<{ egressId: string; key: string; byteLength: number } | null>;
  } = require("../../../../../convex/lib/chapterSegments");
  const actions: Record<string, Action> = {
    ...require("../../../app/app/calls/actions"),
    ...require("../../../app/app/library/actions"),
  };
  const replayRoutes: Record<ReplayEndpoint, ReplayHandler> = {
    session: require("../../../app/api/replay/[chapterId]/session/route").POST,
    played: require("../../../app/api/replay/[chapterId]/played/route").POST,
    video: require("../../../app/api/replay/[chapterId]/video/route").GET,
    captions: require("../../../app/api/replay/[chapterId]/captions/route").GET,
    thumbnail: require("../../../app/api/replay/[chapterId]/thumbnail/route").GET,
  };
  const illustrationRoute: (request: Request) => Promise<Response> =
    require("../../../app/api/chapter-illustration/route").POST;
  const db = createCallFixture();
  // Convex returns a detached document, so a patch cannot rewrite an earlier read in place.
  const get = db.db.get;
  db.db.get = async (id) => structuredClone(await get(id));
  Object.assign(db.db, {
    normalizeId: (table: string, value: string) =>
      db.tables[table]?.some(({ _id }) => _id === value) ? value : null,
  });
  const baseQuery = db.db.query;
  db.db.query = (table) => {
    const query = baseQuery(table);
    if (table === "chapterSetupEvents") {
      return {
        ...query,
        withIndex(index, build) {
          const indexed = query.withIndex(index, build);
          if (index !== "by_chapter_sequence") return indexed;
          const collect = (direction: "asc" | "desc", source: Query) => async () =>
            (await source.collect()).sort(
              (a, b) => (direction === "desc" ? -1 : 1) * (Number(a.sequence) - Number(b.sequence)),
            );
          const ascending = collect("asc", indexed);
          return {
            ...indexed,
            collect: ascending,
            take: async (limit) => (await ascending()).slice(0, limit),
            order(direction) {
              const ordered = indexed.order(direction);
              const inOrder = collect(direction, ordered);
              return {
                ...ordered,
                collect: inOrder,
                take: async (limit) => (await inOrder()).slice(0, limit),
                first: async () => (await inOrder())[0] ?? null,
              };
            },
          };
        },
      };
    }
    return [
      "chapterRecordings",
      "chapterSegmentEvents",
      "chapterRetentionJobs",
      "chapterSegments",
      "chapterTurnJobs",
    ].includes(table)
      ? nestedIndexQuery(query)
      : query;
  };
  const withScheduler = (context: Context) => ({
    ...context,
    scheduler: {
      ...context.scheduler,
      runAfter: (delay: number, reference: FunctionReference<"action">, args: unknown) =>
        db.db.insert("scheduledCallJobs", {
          timestamp: ISSUED_AT + delay,
          functionName: getFunctionName(reference),
          args,
        }),
    },
  });
  const internal = withScheduler(db.asAdult(null));
  const contexts = {
    remote: withScheduler(db.caller),
    nearby: withScheduler(db.recipient),
    owner: withScheduler(db.bind(OWNER_ID, TABLET_SESSION)),
  };
  const grant = db.tables.consentGrants.find((row) => row._id === GRANT_ID);
  if (!grant) throw new Error("Missing synthetic consent grant");
  grant.scopes = [
    "child_session",
    "chapter_capture",
    "submitted_turn_processing",
    "private_replay",
  ];

  const errors: string[] = [];
  const log: { role: BrowserRole; name: string; args: unknown }[] = [];
  let dropHandoffReply = true;
  let dropSetupReply = true;
  let lostSetupReply: { readBarrier: Promise<void>; release: () => void } | undefined;
  let dropSubmitReply = true;
  let lostSubmitReply: { readBarrier: Promise<void>; release: () => void } | undefined;
  let failLobbyReadiness = true;
  const roomSid = "paired-lobby-room";
  const chapterSid = "paired-chapter-room";

  function row(table: string) {
    const rows = db.tables[table];
    if (rows?.length !== 1) throw new Error(`Expected exactly one saved row in ${table}`);
    return rows[0];
  }

  async function invoke<T>(
    path: string,
    args: Record<string, unknown>,
    role?: BrowserRole,
  ): Promise<T> {
    const [module, name] = path.split(":");
    const handler = modules[module]?.[name];
    if (!handler) throw new Error(`Unexpected registered function ${path}`);
    return db.runMutation(() =>
      handler._handler(role ? contexts[role] : internal, args),
    ) as Promise<T>;
  }

  function compositionIngress(request: Request) {
    const pathname = new URL(request.url).pathname;
    if (pathname !== "/internal/chapter-composition") {
      throw new Error("Unexpected synthetic composition request");
    }
    return ingress(request, pathname, "chapterComposition:execute");
  }

  function replayIngress(role: BrowserRole, request: Request) {
    const pathname = new URL(request.url).pathname;
    const mutation = replayMutations.get(pathname);
    if (!mutation) throw new Error("Unexpected synthetic replay ingress");
    return ingress(request, pathname, mutation, role);
  }

  function illustrationIngress(role: BrowserRole, request: Request) {
    return ingress(request, illustrationPath, "chapterTurns:resolveIllustration", role, "runQuery");
  }

  function workerIngress(request: Request) {
    const url = new URL(request.url);
    const name = workerFunctions.get(url.pathname.slice("/internal/".length));
    if (!name || url.origin !== convexSite || !url.pathname.startsWith("/internal/")) {
      throw new Error("Unexpected synthetic worker ingress");
    }
    const operation = name === "chapterPurge:listReady" ? "runQuery" : "runMutation";
    return ingress(request, url.pathname, name, undefined, operation);
  }

  function ingress(
    request: Request,
    pathname: string,
    expectedFunction: string,
    role?: BrowserRole,
    operation: "runMutation" | "runQuery" = "runMutation",
  ) {
    const route = http.lookup(pathname, "POST");
    if (!route || request.method !== "POST") {
      throw new Error("Unexpected synthetic HTTP ingress");
    }
    const actionContext = {
      auth: role ? contexts[role].auth : internal.auth,
      async [operation](
        reference: FunctionReference<"mutation" | "query">,
        args: Record<string, unknown>,
      ) {
        const name = getFunctionName(reference);
        if (name !== expectedFunction) throw new Error("Unexpected synthetic ingress function");
        const result = await invoke(name, args, role);
        if (operation === "runQuery" && role) log.push({ role, name, args });
        return result;
      },
    };
    const handler = route[0] as unknown as {
      _handler: (ctx: typeof actionContext, request: Request) => Promise<Response>;
    };
    return handler._handler(actionContext, request);
  }

  function illustration(role: BrowserRole, request: Request): Promise<Response> {
    return activeBackend.run(backend, () => runAs(role, () => illustrationRoute(request)));
  }

  function replay(
    role: BrowserRole,
    chapterId: string,
    resource: ReplayEndpoint,
    request: Request,
  ): Promise<ReplayReply> {
    return activeBackend.run(backend, () =>
      runAs(role, async () => {
        const response = await replayRoutes[resource](request, {
          params: Promise.resolve({ chapterId }),
        });
        // The interceptor needs a buffer. Keep stream pulls inside the same offline
        // request context so gateway reauthorization and usage checkpoints can run.
        const bytes = Buffer.from(await response.arrayBuffer());
        return { status: response.status, headers: response.headers, bytes };
      }),
    );
  }

  function binding() {
    const saved = row("callSessions");
    return {
      callId: saved._id,
      expectedCallVersion: saved.version,
      expectedAuthorityRevision: saved.authorityRevision,
    };
  }

  function turnCommand(role: Role, command: ChapterTurnCommand["command"]): ChapterTurnCommand {
    const { callId } = binding();
    return {
      callId,
      participantSid: chapterParticipant(role),
      expectedCallVersion: Number(row("callSessions").version),
      expectedAuthorityRevision: Number(row("callSessions").authorityRevision),
      expectedChapterVersion: Number(row("chapters").version),
      expectedBatonVersion: Number(row("chapterBatons").version),
      requestId: crypto.randomUUID(),
      command,
    };
  }

  function domainCode(error: unknown) {
    if (!(error instanceof Error)) throw error;
    const data: unknown = "data" in error ? error.data : error;
    if (data && typeof data === "object" && "code" in data && typeof data.code === "string")
      return data.code;
    errors.push(error.message);
    throw error;
  }

  async function convex(role: BrowserRole, url: string, body: RequestInit["body"]) {
    if (
      ![`${convexCloud}/api/query`, `${convexCloud}/api/mutation`].includes(url) ||
      typeof body !== "string"
    ) {
      throw new Error("Unexpected Convex transport route");
    }
    const {
      path,
      args: [args],
      format,
    } = JSON.parse(body);
    if (format !== "convex_encoded_json") throw new Error("Unexpected Convex transport format");
    try {
      return Response.json({ status: "success", value: await invoke(path, args, role) });
    } catch (error) {
      return Response.json(
        { status: "error", errorData: { code: domainCode(error) } },
        { status: 560 },
      );
    }
  }

  async function action(role: BrowserRole, name: string, args: unknown[]): Promise<unknown> {
    const handler = Object.hasOwn(actions, name) ? actions[name] : undefined;
    const [claimedSession, ...inputs] = args;
    if (!handler || claimedSession !== sessions[role]) throw new Error("Unexpected browser action");
    log.push({ role, name, args: inputs[0] });
    // Model the same brief response outage for the choosing browser's polls, so a poll cannot
    // reconcile the committed choice before the test exercises the command retry.
    if (role === "nearby" && name === "loadChapterSetup") await lostSetupReply?.readBarrier;
    if (role === "remote" && name === "loadChapterTurns") await lostSubmitReply?.readBarrier;
    const result = await activeBackend.run(backend, () =>
      runAs(role, () => handler(claimedSession, ...inputs)),
    );
    if (
      name === "confirmAdultLobbyHandoff" &&
      dropHandoffReply &&
      db.tables.recordingHandoffs?.length === 1
    ) {
      dropHandoffReply = false;
      return null;
    }
    if (
      name === "changeChapterSetup" &&
      dropSetupReply &&
      db.tables.chapterSetupEvents?.length === 1
    ) {
      dropSetupReply = false;
      let release: () => void = () => undefined;
      const readBarrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      lostSetupReply = { readBarrier, release };
      return null;
    }
    if (role === "nearby" && name === "changeChapterSetup") releaseSetupReads();
    if (
      role === "remote" &&
      name === "changeChapterTurn" &&
      (inputs[0] as ChapterTurnCommand).command === "submit"
    ) {
      if (dropSubmitReply && db.tables.chapterTurnJobs?.length === 1) {
        dropSubmitReply = false;
        let release: () => void = () => undefined;
        const readBarrier = new Promise<void>((resolve) => {
          release = resolve;
        });
        lostSubmitReply = { readBarrier, release };
        return null;
      }
      releaseSubmitReads();
    }
    return result;
  }

  function releaseSetupReads() {
    lostSetupReply?.release();
    lostSetupReply = undefined;
  }

  function releaseSubmitReads() {
    lostSubmitReply?.release();
    lostSubmitReply = undefined;
  }

  const joins: { role: Role; identity: string }[] = [];
  const disconnects: Role[] = [];
  const grants: { role: Role; identity: string; roomName: string }[] = [];
  const chapterJoins: { role: Role; identity: string; participantSid: string }[] = [];
  const chapterParticipant = (role: Role) => `PA_paired_${role}`;

  async function token(role: Role, args: Record<string, unknown>) {
    try {
      if (args.purpose === "chapter") {
        const { purpose: _purpose, ...input } = args;
        type Access = {
          identity: string;
          chapterRoomName: string;
          roomSid: string;
          chapterId: string;
          role: "remote" | "child";
        };
        const candidate = await invoke<Access>("chapterAccess:probe", input, role);
        const view = await invoke<Access>(
          "chapterAccess:confirm",
          {
            ...input,
            verifiedRoomName: row("chapterMedia").chapterRoomName,
            verifiedRoomSid: chapterSid,
          },
          role,
        );
        if (
          view.identity !== candidate.identity ||
          view.chapterRoomName !== candidate.chapterRoomName ||
          view.chapterId !== candidate.chapterId ||
          view.roomSid !== candidate.roomSid ||
          view.role !== (role === "nearby" ? "child" : "remote")
        )
          throw new Error("Synthetic chapter binding changed between authorization checks");
        grants.push({ role, identity: view.identity, roomName: view.chapterRoomName });
        return { status: 200, body: tokenResponse(view.identity) };
      }
      const request = await invoke<{ stage: string }>("lobbyTransport:request", args, role);
      if (role === "nearby" && failLobbyReadiness) {
        failLobbyReadiness = false;
        return { status: 503, body: { error: "media_authorization_unavailable" } };
      }
      if (request.stage === "provision") await invoke("adultLobby:begin", { ...args, roomSid });
      const grant = await invoke<{ identity: string }>("lobbyTransport:authorize", args, role);
      return { status: 200, body: tokenResponse(grant.identity) };
    } catch (error) {
      return { status: 403, body: { error: domainCode(error) } };
    }
  }

  function tokenResponse(identity: string) {
    return {
      token: identity,
      serverUrl: "wss://paired-chapter.test",
      expiresAt: ISSUED_AT + 120_000,
    };
  }

  async function join(role: Role, identity: string) {
    const state = row("callSessions");
    const lobby = state.adultLobby as {
      roomName: string;
      remote: { identity: string };
      nearby: { identity: string };
    };
    if (lobby[role].identity !== identity) throw new Error("Unexpected lobby participant");
    await invoke("adultLobby:recordPresence", {
      callId: state._id,
      expectedAuthorityRevision: state.authorityRevision,
      roomName: lobby.roomName,
      roomSid,
      identity,
      connectionId: `paired-connection-${role}`,
      eventId: `paired-join-${role}`,
      occurredAt: ISSUED_AT,
      kind: "joined",
    });
    joins.push({ role, identity });
  }

  async function joinChapter(role: Role, identity: string) {
    const roomName = row("chapterMedia").chapterRoomName;
    if (
      !grants.some(
        (grant) =>
          grant.role === role && grant.roomName === roomName && grant.identity === identity,
      )
    ) {
      throw new Error("Chapter join lacks a matching grant");
    }
    const participantSid = chapterParticipant(role);
    const accepted = await invoke<boolean>("chapterPresence:ingest", {
      roomName,
      roomSid: chapterSid,
      identity,
      connectionId: participantSid,
      eventId: `paired-chapter-join-${role}`,
      occurredAt: ISSUED_AT,
      kind: "joined",
    });
    if (!accepted) throw new Error("Chapter join evidence was denied");
    chapterJoins.push({ role, identity, participantSid });
    return { participantSid };
  }

  function publication(role: Role, source: Source) {
    const media = row("chapterMedia");
    return {
      roomName: media.chapterRoomName,
      roomSid: chapterSid,
      identity: role === "remote" ? media.remoteParticipantId : media.childParticipantId,
      participantSid: chapterParticipant(role),
      source,
      trackSid: `TR_paired_${role}_${source}`,
      eventId: `paired-publish-${role}-${source}`,
      occurredAt: ISSUED_AT,
      kind: "published",
    };
  }

  async function mediaPermission(role: Role, identity: string) {
    const joined = chapterJoins.find((join) => join.role === role && join.identity === identity);
    if (!joined) throw new Error("Chapter permission lacks a matching connection");
    const view = await invoke<{ canPublish: boolean } | null>(
      "chapterRecording:read",
      {
        callId: binding().callId,
        participantSid: joined.participantSid,
      },
      role,
    );
    return { allowed: view?.canPublish === true };
  }

  async function publishChapter(role: Role, identity: string) {
    if (!(await mediaPermission(role, identity)).allowed) {
      throw new Error("Chapter media publication was attempted without recording permission");
    }
    for (const source of ["camera", "microphone"] as const) {
      if (!(await invoke("chapterSegments:ingest", publication(role, source)))) {
        throw new Error("Chapter track publication evidence was denied");
      }
    }
  }

  async function confirmActivation() {
    const lease = await invoke<{ recordingId: string; attempt: number; requestId: string } | null>(
      "chapterRecording:claimActivationLease",
      { recordingId: row("chapterRecordings")._id },
    );
    if (!lease) throw new Error("Missing recording permission lease");
    const { recordingId, attempt, requestId } = lease;
    await invoke("chapterRecording:settleActivationResult", {
      recordingId,
      attempt,
      requestId,
      outcome: { kind: "confirmed" },
    });
  }

  async function confirmSegment(segmentId: string) {
    const lease = await invoke<{ segmentId: string; attempt: number } | null>(
      "chapterSegments:claim",
      { segmentId },
    );
    if (!lease) throw new Error("Missing chapter segment lease");
    const work = await invoke<{ operation: string; input: ChapterEgressSegmentBinding } | null>(
      "chapterSegments:heartbeat",
      lease,
    );
    if (work?.operation !== "start") throw new Error("Chapter segment start was not dispatched");
    const { chapter, role, source, participantSid, trackSid, segmentIndex } = work.input;
    const egressId = `EG_${trackSid}`;
    // Model the provider's output naming from the dispatched segment binding.
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          "storytime-chapter-track-egress-v1",
          chapter.environment,
          chapter.callId,
          chapter.chapterId,
          chapter.authorityRevision,
          chapter.chapterRoomName,
          chapter.roomSid,
          role,
          source,
          participantSid,
          trackSid,
          segmentIndex,
        ]),
      )
      .digest("hex");
    const objectKeyPrefix = `chapter-egress/v1/${chapter.environment}/${role}-${source}/${digest}`;
    await invoke("chapterSegments:settle", {
      ...lease,
      result: {
        kind: "present",
        observation: {
          egressId,
          phase: "active",
          objectKeyPrefix,
          outputPath: `${objectKeyPrefix}-synthetic-{time}.mp4`,
          objectKey: null,
          file: null,
        },
      },
    });
  }

  async function resolveStoppedTrack(segmentId: string) {
    const segment = db.tables.chapterSegments.find(({ _id }) => _id === segmentId);
    if (!segment) throw new Error("Missing saved paired segment");
    return stoppedSegmentFile(segment, row("chapterRecordings"), fixedNow());
  }

  async function prepareChapter() {
    const { _id: closureId } = row("handoffClosureIntents");
    const closure = await invoke<Record<string, unknown>>("handoffClosure:claim", {
      intentId: closureId,
    });
    await invoke("handoffClosure:settle", { ...closure, roomAbsent: true });
    const { _id: intentId } = row("chapterProvisionIntents");
    const { attempt } = await invoke<{ attempt: number }>("chapterProvision:claim", { intentId });
    const lease = { intentId, attempt };
    const dispatched = await invoke<Record<string, unknown>>(
      "chapterProvision:dispatchPrepare",
      lease,
    );
    const command = {
      ...lease,
      roomGeneration: dispatched.roomGeneration,
      binding: dispatched.binding,
    };
    const admission = await invoke<{ admitted: boolean }>("chapterProvision:admitPrepare", command);
    if (!admission.admitted) throw new Error("Synthetic chapter room was not admitted");
    const settled = await invoke<boolean>("chapterProvision:settlePrepare", {
      ...command,
      roomSid: chapterSid,
    });
    if (!settled) throw new Error("Synthetic chapter room did not settle");
    return invoke<{ kind: string }>("chapterProvision:complete", lease);
  }

  function syntheticTrack(role: Role, firstSampleAtMs: number): SyntheticTrack {
    const speaker = role === "nearby" ? "child" : "remote";
    const segment = db.tables.chapterSegments?.find(
      (row) => row.source === "microphone" && row.role === speaker,
    );
    if (!segment) throw new Error("Missing paired microphone segment");
    return {
      firstSampleAtMs,
      track: {
        environment: "test",
        callId: binding().callId,
        chapterId: row("chapters")._id,
        recordingId: row("chapterRecordings")._id,
        segmentId: segment._id,
        speaker,
        participantSid: chapterParticipant(role),
        trackSid: String(segment.trackSid),
      },
    };
  }

  const backend = {
    action,
    advanceTurnTime: (elapsedMs: number) => {
      now += elapsedMs;
    },
    binding,
    chapterJoins,
    composeClaimedChapter,
    compositionIngress,
    confirmActivation,
    confirmSegment,
    convex,
    db,
    disconnects,
    errors,
    grants,
    illustration,
    illustrationIngress,
    invoke,
    join,
    joinChapter,
    joins,
    log,
    mediaPermission,
    prepareChapter,
    publication,
    publishChapter,
    releaseSetupReads,
    releaseSubmitReads,
    replay,
    replayIngress,
    resolveStoppedTrack,
    row,
    syntheticTrack,
    token,
    turnCommand,
    turnWorker: createTurnWorker(convexSite, workerIngress),
    workerIngress,
    runPurge: require("../../../../worker/src/jobs/chapterPurge")
      .runChapterPurgePass as typeof import("../../../../worker/src/jobs/chapterPurge").runChapterPurgePass,
  };
  return backend;
}
