import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { createHash } from "node:crypto";
import { expect, vi } from "vitest";
import { GRANT_ID } from "./callDb";
import { GUARDIAN_ID, type Database, type TestContext } from "./invitationDb";
import {
  lobby,
  presenceEvent,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
} from "./recordingDb";
import { routeWorkerRequests, type Handlers } from "./illustrationReplayChain";

type Args = Record<string, unknown>;
type Role = "remote" | "nearby";
type Query = ReturnType<Database["query"]>;
type IndexRange = Parameters<Parameters<Query["withIndex"]>[1]>[0];
export const origin = "https://capture-replay.test";
export const cloud = "https://capture-replay.convex.cloud";
export const roomSid = "RM_capture_replay";
export const mediaSecret = "synthetic-capture-replay-media-secret";
export const roomSecret = "synthetic-capture-replay-room-secret";

export const participant = (role: Role) => "PA_capture_" + role;
const roles = ["remote", "nearby"] as const;
const sources = ["camera", "microphone"] as const;

function indexedFixtureQuery(query: Query): Query {
  return {
    ...query,
    withIndex(index, build) {
      const filters: { field: string; matches: (value: unknown) => boolean }[] = [];
      const selected = query.withIndex(index, (range) => {
        function compare(
          op: "lt" | "lte" | "gt" | "gte",
          field: string,
          value: number,
          predicate: (actual: number) => boolean,
        ) {
          if (field.includes("."))
            filters.push({
              field,
              matches: (actual) => typeof actual === "number" && predicate(actual),
            });
          else range[op](field, value);
          return wrapped;
        }
        const wrapped: IndexRange = {
          eq(field: string, value: unknown) {
            if (field.includes(".")) filters.push({ field, matches: (actual) => actual === value });
            else range.eq(field, value);
            return wrapped;
          },
          lt: (field, value) => compare("lt", field, value, (actual) => actual < value),
          lte: (field, value) => compare("lte", field, value, (actual) => actual <= value),
          gt: (field, value) => compare("gt", field, value, (actual) => actual > value),
          gte: (field, value) => compare("gte", field, value, (actual) => actual >= value),
        };
        return build(wrapped);
      });
      const sequence = index === "by_chapter_sequence";
      if (!sequence && filters.length === 0) return selected;
      function wrap(source: Query, descending = false): Query {
        const collect = async () => {
          const rows = (await source.collect()).filter((row) =>
            filters.every(({ field, matches }) =>
              matches(
                field
                  .split(".")
                  .reduce<unknown>(
                    (part, key) =>
                      part && typeof part === "object" ? Reflect.get(part, key) : undefined,
                    row,
                  ),
              ),
            ),
          );
          if (sequence)
            rows.sort((a, b) => (Number(a.sequence) - Number(b.sequence)) * (descending ? -1 : 1));
          return rows;
        };
        return {
          ...source,
          collect,
          order: (direction) => wrap(source.order(direction), direction === "desc"),
          take: async (limit) => (await collect()).slice(0, limit),
          first: async () => (await collect())[0] ?? null,
          paginate: async ({ cursor, numItems }) => {
            const rows = await collect();
            const offset = cursor ? Number(cursor) : 0;
            const page = rows.slice(offset, offset + numItems);
            return {
              page,
              isDone: offset + page.length >= rows.length,
              continueCursor: String(offset + page.length),
            };
          },
        };
      }
      return wrap(selected);
    },
  };
}

export async function createCaptureReplayFixture(
  router: HttpRouter,
  modules: Record<string, Handlers>,
) {
  const fixture = await setupRecordingTest();
  const { db, tables, runMutation } = fixture.db;
  const { caller, recipient } = fixture.db;
  const scheduledContext = (ctx: TestContext) => ({
    ...ctx,
    scheduler: {
      ...fixture.internal.scheduler,
      runAfter: (delay: number, ref: FunctionReference<"action">, args: Args) =>
        db.insert("scheduledCallJobs", {
          timestamp: Date.now() + delay,
          functionName: getFunctionName(ref),
          args,
        }),
    },
  });
  const get = db.get;
  db.get = async (id) => structuredClone(await get(id));
  const query = db.query;
  db.query = (table) => indexedFixtureQuery(query(table));
  Object.assign(db, {
    normalizeId: (table: string, id: string) =>
      tables[table]?.some((row) => row._id === id) ? id : null,
  });
  await db.patch(GRANT_ID, {
    scopes: ["child_session", "chapter_capture", "private_replay", "submitted_turn_processing"],
  });

  const rows = (table: string) => tables[table] ?? [];
  function row(table: string) {
    const values = rows(table);
    expect(values, table).toHaveLength(1);
    return values[0];
  }
  function resolve(name: string) {
    const [module, method] = name.split(":");
    const handler = modules[module]?.[method];
    if (!handler) throw new Error("Unexpected registered function " + name);
    return handler;
  }
  function invoke<T = unknown>(name: string, args: Args, ctx = fixture.internal) {
    return runMutation(() => resolve(name)._handler(scheduledContext(ctx), args)) as Promise<T>;
  }
  async function action(name: string, args: Args) {
    type Dispatch = (ref: FunctionReference<"mutation">, args: Args) => Promise<unknown>;
    const handler = resolve(name) as unknown as {
      _handler(ctx: { runMutation: Dispatch }, args: Args): Promise<unknown>;
    };
    await handler._handler(
      { runMutation: (ref, input) => invoke(getFunctionName(ref), input) },
      args,
    );
  }

  const workerTransport = routeWorkerRequests(router, modules, (handler, args) =>
    runMutation(() => handler._handler(scheduledContext(fixture.internal), args)),
  );
  function gatewayTransport(req: Request) {
    const path = new URL(req.url).pathname;
    const registered = router.lookup(path, "POST");
    if (!registered) throw new Error("Unexpected replay ingress " + path);
    type Dispatch = (ref: FunctionReference<"query" | "mutation">, args: Args) => Promise<unknown>;
    const { auth } = caller;
    const handler = registered[0] as unknown as {
      _handler(
        ctx: { auth: typeof auth; runQuery: Dispatch; runMutation: Dispatch },
        req: Request,
      ): Promise<Response>;
    };
    const dispatch: Dispatch = (ref, args) => invoke(getFunctionName(ref), args, caller);
    return handler._handler({ auth, runQuery: dispatch, runMutation: dispatch }, req);
  }

  function binding() {
    const call = row("callSessions");
    return {
      callId: call._id,
      expectedCallVersion: call.version,
      expectedAuthorityRevision: call.authorityRevision,
    };
  }
  const context = (role: Role) => (role === "remote" ? caller : recipient);
  const commandBinding = (role: Role) => ({ ...binding(), participantSid: participant(role) });

  async function open() {
    const lobbyRoom = await fixture.begin(await fixture.claim());
    await fixture.invoke(
      lobby.recordPresence,
      fixture.internal,
      presenceEvent(lobbyRoom, "remote"),
    );
    const joined = await fixture.invoke(
      lobby.recordPresence,
      fixture.internal,
      presenceEvent(lobbyRoom, "nearby"),
    );
    const { sid } = (await recipient.auth.getUserIdentity())!;
    const nearby = fixture.db.asAdult(GUARDIAN_ID, {
      issuer: "https://synthetic.example",
      sid,
      storytime_reauthenticated_at: Date.now(),
    });
    const verified = await fixture.invoke(lobby.verify, nearby, verificationArgs(joined));
    for (const [index, adult] of [caller, nearby].entries()) {
      await invoke(
        "recordingOps:accept",
        { ...binding(), requestId: request(201 + index), noticeVersion: RECORDING_NOTICE_VERSION },
        adult,
      );
    }
    await invoke("recordingOps:confirmHandoff", verificationArgs(verified, request(203)), nearby);
    const closure = await invoke<Args>("handoffClosure:claim", {
      intentId: row("handoffClosureIntents")._id,
    });
    expect(closure).not.toBeNull();
    await invoke("handoffClosure:settle", { ...closure, roomAbsent: true });

    const intentId = row("chapterProvisionIntents")._id;
    const lease = await invoke<Args>("chapterProvision:claim", { intentId });
    expect(lease).not.toBeNull();
    const fence = { intentId, attempt: lease.attempt };
    const work = await invoke<Args>("chapterProvision:dispatchPrepare", fence);
    const prepare = { ...fence, roomGeneration: work.roomGeneration, binding: work.binding };
    expect(await invoke("chapterProvision:admitPrepare", prepare)).toMatchObject({
      admitted: true,
    });
    expect(await invoke("chapterProvision:settlePrepare", { ...prepare, roomSid })).toBe(true);
    await invoke("chapterProvision:complete", fence);
    const media = row("chapterMedia");
    for (const role of roles) {
      const command = { ...binding(), handoffId: row("recordingHandoffs")._id };
      const candidate = await invoke<{ identity: string }>(
        "chapterAccess:probe",
        command,
        context(role),
      );
      expect(
        await invoke(
          "chapterAccess:confirm",
          {
            ...command,
            verifiedRoomName: media.chapterRoomName,
            verifiedRoomSid: roomSid,
          },
          context(role),
        ),
      ).toMatchObject({ identity: candidate.identity });
      expect(
        await invoke("chapterPresence:ingest", {
          roomName: media.chapterRoomName,
          roomSid,
          identity: candidate.identity,
          connectionId: participant(role),
          eventId: "capture-join-" + role,
          occurredAt: Date.now(),
          kind: "joined",
        }),
      ).toBe(true);
    }
    for (const [index, role] of (["remote", "remote", "nearby"] as const).entries()) {
      expect(
        await invoke(
          "chapterBoundary:command",
          {
            ...commandBinding(role),
            expectedBoundaryVersion: index === 0 ? 0 : 1,
            requestId: request(210 + index),
            command: index === 0 ? "begin" : "acknowledge",
          },
          context(role),
        ),
      ).toMatchObject({ phase: index === 2 ? "acknowledged" : "announcing" });
    }
    await recordingCommand("start");
    const recordingId = row("chapterRecordings")._id;
    await action("chapterRecording:activate", { recordingId });
    expect(row("chapterRecordings").activation).toMatchObject({ status: "confirmed" });
    for (const role of roles) {
      for (const source of sources) {
        expect(
          await invoke("chapterSegments:ingest", {
            roomName: media.chapterRoomName,
            roomSid,
            identity: role === "remote" ? media.remoteParticipantId : media.childParticipantId,
            participantSid: participant(role),
            source,
            trackSid: "TR_capture_" + role + "_" + source,
            eventId: "capture-publish-" + role + "-" + source,
            occurredAt: Date.now(),
            kind: "published",
          }),
        ).toBe(true);
      }
    }
    for (const segment of rows("chapterSegments")) {
      await action("chapterSegments:process", { segmentId: segment._id });
    }
    await invoke("chapterRecording:refresh", { recordingId });
    expect(row("chapterRecordings").phase).toBe("recording");
    await lockSetup();
    return { recordingId, startedAt: Number(row("chapterRecordings").startedAt) };
  }

  async function recordingCommand(command: "start" | "stop") {
    const cmd = commandBinding("remote");
    const view = await invoke<{ boundaryVersion: number }>(
      "chapterRecording:read",
      { callId: cmd.callId, participantSid: cmd.participantSid },
      caller,
    );
    expect(
      await invoke(
        "chapterRecording:command",
        {
          ...cmd,
          command,
          expectedBoundaryVersion: view.boundaryVersion,
          requestId: request(command === "start" ? 204 : 205),
        },
        caller,
      ),
    ).toMatchObject({ phase: command === "start" ? "starting" : "stopping" });
  }

  async function lockSetup() {
    type View = { actor: "remote" | "child"; options: { id: string }[]; chapterVersion: number };
    let role: Role = "remote";
    for (let index = 0; index <= 5; index++) {
      const read = (role: Role) =>
        invoke<View>(
          "chapterSetup:read",
          {
            callId: binding().callId,
            participantSid: participant(role),
          },
          context(role),
        );
      let view = await read(role);
      const actor = view.actor === "remote" ? "remote" : "nearby";
      if (actor !== role) {
        role = actor;
        view = await read(role);
      }
      const command = index === 5 ? "lock" : "choose";
      expect(
        await invoke(
          "chapterSetup:command",
          {
            ...commandBinding(role),
            expectedChapterVersion: view.chapterVersion,
            command,
            requestId: request(300 + index),
            ...(command === "choose" && { optionId: view.options[0].id }),
          },
          context(role),
        ),
      ).not.toBeNull();
    }
    expect(row("chapters").status).toBe("STORY_ACTIVE");
  }

  async function turn(command: "start" | "submit") {
    const chapter = row("chapters");
    const baton = row("chapterBatons");
    const role = baton.holderRole === "remote" ? "remote" : "nearby";
    return invoke(
      "chapterTurns:command",
      {
        ...commandBinding(role),
        expectedChapterVersion: chapter.version,
        expectedBatonVersion: baton.version,
        command,
        requestId: request(command === "start" ? 400 : 401),
      },
      context(role),
    );
  }

  return {
    db,
    rows,
    row,
    caller,
    invoke,
    action,
    workerTransport,
    gatewayTransport,
    open,
    recordingCommand,
    turn,
  };
}

export type CaptureReplayFixture = Awaited<ReturnType<typeof createCaptureReplayFixture>>;

export function installOfflineTransport(
  fixture: CaptureReplayFixture,
  { onShutdown }: { onShutdown(): boolean },
) {
  const unexpected: string[] = [];
  const files = new Map<string, { sizeBytes: number; durationMs: number }>();
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const req = new Request(input, init);
    const { origin: destination, pathname } = new URL(req.url);
    const bearer = req.headers.get("authorization");
    if (destination === origin && pathname === "/api/internal/chapter-media") {
      expect(bearer).toBe("Bearer " + mediaSecret);
      const { operation, input, egressId: requestedEgressId } = await req.json();
      if (operation === "start" || operation === "stop") {
        const { chapter, role, source, participantSid, trackSid, segmentIndex } = input;
        expect(chapter.roomSid).toBe(roomSid);
        // Model the provider's file naming contract at the transport boundary. The registered
        // action independently validates the seed, path, egress identity, and file facts.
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
        const outputPath = objectKeyPrefix + "-{time}.mp4";
        const egressId = "EG_" + trackSid;
        const stopped = operation === "stop";
        const file = stopped ? files.get(trackSid) : null;
        if (stopped) {
          expect(requestedEgressId).toBe(egressId);
          expect(file).toBeDefined();
        }
        return Response.json({
          operation,
          result: {
            chapterRoomName: chapter.chapterRoomName,
            roomSid,
            role,
            source,
            participantSid,
            trackSid,
            segmentIndex,
            egressId,
            objectKeyPrefix,
            outputPath,
            media: "unverified",
            phase: stopped ? "stopped" : "active",
            objectKey: stopped ? objectKeyPrefix + "-output.mp4" : null,
            file,
          },
        });
      }
      expect(input.binding).toMatchObject({ roomSid });
      expect(["activate", "revoke"]).toContain(operation);
      const participants = (["remote", "child"] as const).map((role) => {
        const sid = role === "remote" ? input.remoteParticipantSid : input.childParticipantSid;
        return operation === "activate"
          ? {
              role,
              sid,
              canPublish: true,
              canSubscribe: true,
              canPublishSources: ["camera", "microphone"],
            }
          : { role, present: false, sid: null, sidMatched: false };
      });
      return Response.json({
        ok: true,
        operation,
        result: {
          chapterRoomName: input.binding.chapterRoomName,
          roomSid,
          participants,
          ...(operation === "revoke" && { roomState: "absent" }),
        },
      });
    }
    if (destination === origin && pathname === "/api/internal/chapter-shutdown") {
      expect(bearer).toBe("Bearer " + roomSecret);
      const { operation, binding } = await req.json();
      expect(binding).toMatchObject({ roomSid });
      expect(operation).toBe("shutdown");
      if (!onShutdown()) return new Response(null, { status: 503 });
      return Response.json({
        operation,
        chapterRoomName: binding.chapterRoomName,
        roomSid,
        roomAbsent: true,
      });
    }
    if (bearer === "Bearer capture.server.jwt") {
      if (destination === cloud && pathname === "/api/mutation") {
        const {
          path,
          args: [args],
        } = await req.json();
        expect(path).toBe("chapterVault:issuePlaybackGrant");
        return Response.json({
          status: "success",
          value: await fixture.invoke(path, args, fixture.caller),
        });
      }
      if (
        pathname.startsWith("/internal/chapter-vault/") &&
        destination === "http://127.0.0.1:3211"
      )
        return fixture.gatewayTransport(req);
    }
    unexpected.push(pathname);
    throw new Error("Unexpected offline transport " + pathname);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { files, unexpected };
}
