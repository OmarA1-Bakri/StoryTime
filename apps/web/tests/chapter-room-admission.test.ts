import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterRoomAdmissionRequest } from "@storytime/validators/src/chapterRoomAdmission";
import { POST as webRoom } from "../app/api/internal/chapter-room/route";
import { PHONE_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, ISSUED_AT, type TestContext } from "./fixtures/invitationDb";
import {
  lobby,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: convex.httpActionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

const provider = vi.hoisted(() => ({
  prepareRoom: vi.fn(),
  verifyRoom: vi.fn(),
  discardRoom: vi.fn(),
}));

vi.mock("../app/api/livekit/chapter/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app/api/livekit/chapter/provider")>()),
  readLiveKitChapterRoomConfig: () => ({ environment: "test" }),
  createLiveKitChapterRoomProvider: () => provider,
}));

type Handler<A, R = unknown> = {
  _handler: (ctx: TestContext, args: A) => Promise<R>;
};
type Context = {
  runMutation: (ref: FunctionReference<"mutation">, args: never) => Promise<unknown>;
};
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type Verify = ReturnType<typeof verificationArgs>;
type Wire = { operation: "prepare" } & ChapterRoomAdmissionRequest;

const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const provision = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  dispatchPrepare: Handler<Lease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<never>;
  settlePrepare: Handler<never>;
  process: { _handler: (ctx: Context, args: Job) => Promise<void> };
  heartbeat: Handler<never>;
  complete: Handler<never>;
}>("../../../convex/chapterProvision");
const closure = await vi.importActual<{
  claim: Handler<Job, Lease>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/handoffClosure");
const recording = await vi.importActual<{
  accept: Handler<Omit<Verify, "callerConfirmed"> & { noticeVersion: string }>;
  confirmHandoff: Handler<Verify, { callId: string }>;
}>("../../../convex/recordingOps");
const childMode = await vi.importActual<{
  stop: Handler<{ callId: string }>;
}>("../../../convex/childMode");

const secret = "synthetic-chapter-room-secret-0123456789";
const site = "https://synthetic.convex.site";
const web = "https://storytime.example";
const roomSid = "RM_synthetic_chapter";
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
let stop: () => Promise<unknown>;
let wire: Wire | undefined;
let forwardPrepare: (request: Request) => Promise<Response>;

const invoke = <A, R>(handler: Handler<A, R>, args: A) =>
  fixture.invoke(handler, fixture.internal, args);
const row = () => fixture.db.tables.chapterProvisionIntents[0];
const job = () => ({ intentId: row()._id });

async function dispatch() {
  const lease = await invoke(provision.claim, job());
  if (!lease) throw new Error("Expected a prepare lease");
  const result = await invoke(provision.dispatchPrepare, { ...job(), attempt: lease.attempt });
  if (!result) throw new Error("Expected a prepared dispatch");
  return result;
}

function context(): Context {
  return {
    runMutation(ref, args) {
      const name = getFunctionName(ref).split(":")[1];
      const handler = provision[name as keyof typeof provision] as Handler<never> | undefined;
      if (!handler) throw new Error(`Unexpected mutation ${name}`);
      return invoke(handler, args);
    },
  };
}

async function registered(request: Request) {
  const path = new URL(request.url).pathname;
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing registered handler ${path}`);
  const action = match[0] as unknown as {
    _handler: (ctx: Context, request: Request) => Promise<Response>;
  };
  return action._handler(context(), request);
}

function callback(operation: "admit" | "settle", body: unknown, credential = secret) {
  return registered(
    new Request(`${site}/internal/chapter-room/${operation}`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("STORYTIME_WEB_ORIGIN", web);
  vi.stubEnv("CONVEX_SITE_URL", site);
  vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", secret);
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", undefined);
  vi.resetAllMocks();
  wire = undefined;
  forwardPrepare = webRoom;
  provider.prepareRoom.mockImplementation(async (binding: Wire["binding"]) => ({
    chapterRoomName: binding.chapterRoomName,
    roomSid,
    participantIdentities: [],
  }));
  provider.verifyRoom.mockImplementation(async (binding: Wire["binding"]) => ({
    chapterRoomName: binding.chapterRoomName,
    roomSid,
  }));
  vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit) => {
    const target = new Request(input, init);
    const destination = new URL(target.url);
    if (destination.origin === site) return registered(target);
    if (destination.origin !== web || destination.pathname !== "/api/internal/chapter-room") {
      throw new Error("Unexpected synthetic destination");
    }
    const value = (await target.clone().json()) as Wire;
    if (value.operation === "prepare") {
      wire = value;
      return forwardPrepare(target);
    }
    return webRoom(target);
  });

  const { db, invoke: call, join, claim } = fixture;
  const joined = await join(await claim());
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const verified = await call(lobby.verify, nearby, verificationArgs(joined));
  const command = verificationArgs({ ...joined, ...verified }, request(481));
  const notice = {
    callId: command.callId,
    expectedCallVersion: command.expectedCallVersion,
    expectedAuthorityRevision: command.expectedAuthorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await call(recording.accept, db.caller, { ...notice, requestId: request(482) });
  await call(recording.accept, nearby, { ...notice, requestId: request(483) });
  const { callId } = await call(recording.confirmHandoff, nearby, command);
  const lease = await invoke(closure.claim, {
    intentId: db.tables.handoffClosureIntents[0]._id,
  });
  await invoke(closure.settle, { ...lease, roomAbsent: true });
  stop = () => call(childMode.stop, nearby, { callId });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("single-use chapter-room admission", () => {
  it("sends the durable binding through both registered boundaries and settles one exact SID", async () => {
    await provision.process._handler(context(), job());
    expect(wire).toMatchObject({ ...job(), attempt: 1, roomGeneration: expect.any(String) });
    expect(provider.prepareRoom).toHaveBeenCalledTimes(1);
    expect(provider.verifyRoom).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({ status: "COMPLETED", roomSid });
    const { operation: _operation, ...admission } = wire!;
    expect(await (await callback("admit", admission)).json()).toEqual({ admitted: false });
    expect(await (await callback("settle", { ...admission, roomSid })).json()).toEqual({
      settled: true,
    });
    expect((await callback("settle", { ...admission, roomSid: "RM_other" })).status).toBe(409);
  });

  it("fences the exact delayed request when stop commits before admission", async () => {
    const arrived = deferred<Request>();
    const release = deferred<void>();
    forwardPrepare = async (request) => {
      arrived.resolve(request);
      await release.promise;
      return webRoom(request);
    };
    const processing = provision.process._handler(context(), job());
    try {
      await Promise.race([arrived.promise, processing]);
      expect(wire?.operation).toBe("prepare");
      await stop();
    } finally {
      release.resolve();
      await processing;
    }
    expect(provider.prepareRoom).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: "DEAD_LETTER", operation: "prepare" });
    expect(row().roomSid).toBeUndefined();
  });

  it("accepts only one exact admission, rejects pre-admission settlement, and never retries ambiguity", async () => {
    const admission = await dispatch();
    expect((await callback("admit", admission, "synthetic-invalid-credential-value")).status).toBe(
      401,
    );
    expect((await callback("settle", { ...admission, roomSid })).status).toBe(409);
    expect(
      await (await callback("admit", { ...admission, roomGeneration: "another" })).json(),
    ).toEqual({ admitted: false });
    const replies = await Promise.all([
      callback("admit", admission).then((reply) => reply.json()),
      callback("admit", admission).then((reply) => reply.json()),
    ]);
    expect(replies).toEqual(expect.arrayContaining([{ admitted: true }, { admitted: false }]));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Number(row().leaseExpiresAt) + 1);
    try {
      expect(await invoke(provision.claim, job())).toBeNull();
    } finally {
      clock.mockRestore();
    }
    await provision.process._handler(context(), job());
    expect(wire).toBeUndefined();
    expect(row()).toMatchObject({
      status: "DEAD_LETTER",
      operation: "prepare",
      fenceReason: "prepare_outcome_uncertain",
    });
    expect(await (await callback("settle", { ...admission, roomSid })).json()).toEqual({
      settled: true,
    });
    expect(row()).toMatchObject({ operation: "discard", roomSid });
    expect(row().completedAt).toBeUndefined();
  });

  it("rotates the room name only after an expired request is fenced before admission", async () => {
    const stale = await dispatch();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Number(row().leaseExpiresAt) + 1);
    try {
      expect(await invoke(provision.claim, job())).toBeNull();
      expect(await (await callback("admit", stale)).json()).toEqual({ admitted: false });
      clock.mockReturnValue(Number(row().notBefore));
      const next = await dispatch();
      expect(next.roomGeneration).not.toBe(stale.roomGeneration);
      expect(next.binding.chapterRoomName).not.toBe(stale.binding.chapterRoomName);
      expect(await (await callback("admit", stale)).json()).toEqual({ admitted: false });
      expect(await (await callback("admit", next)).json()).toEqual({ admitted: true });
    } finally {
      clock.mockRestore();
    }
  });

  it("reconciles a provider result after stop and loss of the Web response", async () => {
    const enteredProvider = deferred<void>();
    const continueProvider = deferred<void>();
    provider.prepareRoom.mockImplementation(async (binding: Wire["binding"]) => {
      enteredProvider.resolve();
      await continueProvider.promise;
      return { chapterRoomName: binding.chapterRoomName, roomSid, participantIdentities: [] };
    });
    forwardPrepare = async (request) => {
      expect((await webRoom(request)).status).toBe(200);
      throw new Error("Synthetic lost Web response");
    };
    const stopped = provision.process._handler(context(), job());
    try {
      await Promise.race([enteredProvider.promise, stopped]);
      expect(provider.prepareRoom).toHaveBeenCalledTimes(1);
      await stop();
      expect(row().roomSid).toBeUndefined();
    } finally {
      continueProvider.resolve();
      await stopped;
    }
    // A fenced settlement may schedule its own cleanup instead of using the old action lease.
    if (row().status === "PENDING") await provision.process._handler(context(), job());
    expect(provider.prepareRoom).toHaveBeenCalledTimes(1);
    expect(provider.verifyRoom).not.toHaveBeenCalled();
    expect(provider.discardRoom).toHaveBeenCalledWith(expect.objectContaining({ roomSid }));
    expect(row()).toMatchObject({ status: "DEAD_LETTER", operation: "discard", roomSid });
    expect(row().reconciledAt).toEqual(expect.any(Number));
  });
});
