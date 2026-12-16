import { afterEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { changeChapterRecording, loadChapterRecording } from "../app/app/calls/actions";
import {
  initialChapterMediaSnapshot,
  type ChapterMediaSnapshot,
  type ChapterRoom,
} from "../app/app/calls/chapter";
import { clerkCallBackend } from "../app/app/calls/convex";
import { createLiveKitChapterConnector } from "../app/app/calls/livekit";
import { CallServerFailure } from "../app/app/calls/model";
import {
  chapterRecordingBindingSchema,
  chapterRecordingCommandSchema,
  chapterRecordingCopy,
  chapterRecordingPhaseSchema,
  chapterRecordingViewSchema,
  ChapterRecordingController,
} from "../app/app/calls/recording";
import type {
  ChapterRecordingBinding,
  ChapterRecordingCommand,
  ChapterRecordingView,
} from "../app/app/calls/recording";

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  auth.mockReset();
});

const callId = "call_fixture";
const participantSid = "PA_fixture";
const binding = { callId, participantSid };
const requestId = "00000000-0000-4000-8000-000000000001";
const nextRequestId = "00000000-0000-4000-8000-000000000002";
const grant = {
  serverUrl: "wss://fixture.livekit.cloud",
  token: "synthetic-grant",
  expiresAt: 2000,
};
function recordingView(overrides: Partial<ChapterRecordingView> = {}): ChapterRecordingView {
  return {
    callId,
    version: 16,
    authorityRevision: 7,
    boundaryVersion: 1,
    role: "remote",
    phase: "off",
    canPublish: false,
    canStart: true,
    canStop: false,
    activeStreams: 0,
    ...overrides,
  };
}

function commandInput(overrides: Partial<ChapterRecordingCommand> = {}): ChapterRecordingCommand {
  return {
    ...binding,
    expectedCallVersion: 16,
    expectedAuthorityRevision: 7,
    expectedBoundaryVersion: 1,
    requestId,
    command: "start",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type RoomFixture = ReturnType<typeof roomFixture>;

function roomFixture(
  options: {
    sid?: string;
    connection?: ChapterMediaSnapshot["connection"];
    canPublish?: boolean;
    canSubscribe?: boolean;
    remoteParticipants?: number;
  } = {},
) {
  let media: ChapterMediaSnapshot = {
    ...initialChapterMediaSnapshot(),
    connection: options.connection ?? "connected",
    canPublish: options.canPublish ?? false,
    canSubscribe: options.canSubscribe ?? false,
    remoteParticipants: options.remoteParticipants ?? 1,
  };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  const startMedia = vi.fn(async () => {
    media = { ...media, cameraEnabled: true, microphoneEnabled: true };
    emit();
  });
  const stopMedia = vi.fn(async () => {
    media = {
      ...media,
      cameraEnabled: false,
      microphoneEnabled: false,
      localVideo: null,
      remoteVideo: null,
      remoteAudio: null,
    };
    emit();
  });
  const room: ChapterRoom = {
    participantSid: options.sid ?? participantSid,
    getMedia: () => media,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    startMedia,
    stopMedia,
    disconnect: vi.fn(async () => {
      media = { ...media, connection: "disconnected" };
      emit();
    }),
  };
  return {
    room,
    startMedia,
    stopMedia,
    media: () => media,
    setMedia(patch: Partial<ChapterMediaSnapshot>) {
      media = { ...media, ...patch };
      emit();
    },
  };
}

type ReadFn = (input: ChapterRecordingBinding) => Promise<ChapterRecordingView | null>;
type CommandFn = (input: ChapterRecordingCommand) => Promise<ChapterRecordingView | null>;
type ReadMock = Mock<ReadFn>;
type CommandMock = Mock<CommandFn>;

function recordingFixture(
  options: {
    view?: ChapterRecordingView | null;
    read?: ReadMock;
    command?: CommandMock;
    room?: RoomFixture;
    current?: () => boolean;
    uuid?: () => string;
  } = {},
) {
  const room = options.room ?? roomFixture();
  const read =
    options.read ??
    vi.fn<ReadFn>(async () => (options.view === undefined ? recordingView() : options.view));
  const command = options.command ?? vi.fn<CommandFn>(async () => recordingView());
  const controller = new ChapterRecordingController({
    callId,
    participantSid,
    room: room.room,
    isConnectionCurrent: options.current ?? (() => true),
    transport: { read, command },
    uuid: options.uuid ?? (() => requestId),
  });
  return { controller, room, read, command };
}

async function recordingMediaOn(options: { role?: "remote" | "child" } = {}): Promise<{
  controller: ChapterRecordingController;
  room: RoomFixture;
  read: ReadMock;
  command: CommandMock;
}> {
  const active = recordingView({
    version: 17,
    phase: "recording",
    canPublish: true,
    canStart: false,
    canStop: true,
    activeStreams: 4,
    role: options.role ?? "remote",
  });
  const fixture = recordingFixture({
    view: active,
    room: roomFixture({ canPublish: true, canSubscribe: true }),
  });
  await fixture.controller.setEnabled(true);
  return fixture;
}

function waitForMedia(room: ChapterRoom, predicate: (media: ChapterMediaSnapshot) => boolean) {
  return new Promise<void>((resolve) => {
    if (predicate(room.getMedia())) {
      resolve();
      return;
    }
    const unsubscribe = room.subscribe(() => {
      if (!predicate(room.getMedia())) return;
      unsubscribe();
      resolve();
    });
  });
}

function waitForController(
  controller: ChapterRecordingController,
  predicate: (state: ReturnType<ChapterRecordingController["getState"]>) => boolean,
) {
  return new Promise<void>((resolve) => {
    if (predicate(controller.getState())) {
      resolve();
      return;
    }
    const unsubscribe = controller.subscribe(() => {
      if (!predicate(controller.getState())) return;
      unsubscribe();
      resolve();
    });
  });
}

describe("chapter recording contract and transport", () => {
  it("accepts only the exact recording projection and command", () => {
    expect(chapterRecordingViewSchema.safeParse(recordingView()).success).toBe(true);
    for (const malformed of [
      { ...recordingView(), roomName: "unexpected" },
      { ...recordingView(), phase: "RECORDING" },
      { ...recordingView(), phase: "complete" },
      { ...recordingView(), activeStreams: -1 },
      { ...recordingView(), activeStreams: 1.5 },
      { ...recordingView(), canPublish: "yes" },
      { ...recordingView(), role: "nearby" },
      { ...recordingView(), version: 0 },
    ]) {
      expect(chapterRecordingViewSchema.safeParse(malformed).success).toBe(false);
    }
    expect(chapterRecordingBindingSchema.safeParse(binding).success).toBe(true);
    expect(
      chapterRecordingBindingSchema.safeParse({ ...binding, participantSid: "TA_fixture" }).success,
    ).toBe(false);
    expect(
      chapterRecordingBindingSchema.safeParse({ ...binding, callId: "not a call id" }).success,
    ).toBe(false);
    expect(chapterRecordingCommandSchema.safeParse(commandInput()).success).toBe(true);
    expect(
      chapterRecordingCommandSchema.safeParse({ ...commandInput(), extra: true }).success,
    ).toBe(false);
    expect(
      chapterRecordingCommandSchema.safeParse({
        ...commandInput(),
        expectedBoundaryVersion: -1,
      }).success,
    ).toBe(false);
    expect(
      chapterRecordingCommandSchema.safeParse({ ...commandInput(), command: "record" }).success,
    ).toBe(false);
    expect(
      chapterRecordingCommandSchema.safeParse({ ...commandInput(), requestId: "not-a-uuid" })
        .success,
    ).toBe(false);
  });

  it("keeps persistent, age-appropriate status copy for every server phase", () => {
    for (const phase of chapterRecordingPhaseSchema.options) {
      const copy = chapterRecordingCopy(phase);
      expect(copy.label.length).toBeGreaterThan(0);
      expect(copy.adult.length).toBeGreaterThan(0);
      expect(copy.child.length).toBeGreaterThan(0);
    }
    expect(chapterRecordingCopy("off").adult).toMatch(/nothing/i);
    expect(chapterRecordingCopy("starting").adult).toMatch(/starting/i);
    expect(chapterRecordingCopy("recording").adult).toMatch(/saving/i);
    expect(chapterRecordingCopy("degraded").adult).toMatch(/incomplete|interrupted/i);
    expect(chapterRecordingCopy("stopping").adult).toMatch(/stopping/i);
    expect(chapterRecordingCopy("stopped").adult).toMatch(/stopped/i);
    expect(chapterRecordingCopy("stopped").child).toMatch(/stopped/i);
  });

  it("uses the authenticated Convex read and command paths and rejects unexpected shapes", async () => {
    auth.mockResolvedValue({
      userId: "adult",
      sessionId: "session_fixture",
      sessionClaims: { aud: "convex" },
      getToken: async () => "synthetic",
    });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ status: "success", value: recordingView() }))
      .mockResolvedValueOnce(Response.json({ status: "success", value: null }))
      .mockResolvedValueOnce(
        Response.json({ status: "success", value: { ...recordingView(), roomName: "leak" } }),
      );
    vi.stubGlobal("fetch", fetcher);
    const backend = await clerkCallBackend("session_fixture");
    await expect(backend.chapterRecording(binding)).resolves.toEqual(recordingView());
    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      "https://fixture.convex.cloud/api/query",
      expect.objectContaining({
        headers: { Authorization: "Bearer synthetic", "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "chapterRecording:read",
          args: [binding],
          format: "convex_encoded_json",
        }),
        cache: "no-store",
      }),
    );
    await expect(backend.commandChapterRecording(commandInput())).resolves.toBeNull();
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "https://fixture.convex.cloud/api/mutation",
      expect.objectContaining({
        body: JSON.stringify({
          path: "chapterRecording:command",
          args: [commandInput()],
          format: "convex_encoded_json",
        }),
        cache: "no-store",
      }),
    );
    await expect(backend.chapterRecording(binding)).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(() =>
      backend.chapterRecording({ ...binding, participantSid: "TA_fixture" }),
    ).toThrowError(expect.objectContaining({ reason: "invalid" }));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("keeps server actions dev/test-only and validates every input", async () => {
    vi.stubEnv("APP_ENV", "production");
    await expect(loadChapterRecording("session_fixture", binding)).resolves.toEqual({
      ok: true,
      value: null,
    });
    expect(auth).not.toHaveBeenCalled();

    vi.stubEnv("APP_ENV", "test");
    auth.mockResolvedValue({
      userId: "adult",
      sessionId: "session_fixture",
      sessionClaims: { aud: "convex" },
      getToken: async () => "synthetic",
    });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    await expect(
      loadChapterRecording("session_fixture", { ...binding, participantSid: "TA_fixture" }),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(auth).not.toHaveBeenCalled();

    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ status: "success", value: recordingView() }))
      .mockResolvedValueOnce(
        Response.json({
          status: "success",
          value: recordingView({ version: 17, phase: "starting", canPublish: true }),
        }),
      );
    vi.stubGlobal("fetch", fetcher);
    await expect(loadChapterRecording("session_fixture", binding)).resolves.toEqual({
      ok: true,
      value: recordingView(),
    });
    await expect(
      changeChapterRecording("session_fixture", commandInput({ command: "start" })),
    ).resolves.toEqual({
      ok: true,
      value: recordingView({ version: 17, phase: "starting", canPublish: true }),
    });
    expect(auth).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      "https://fixture.convex.cloud/api/query",
      expect.anything(),
    );
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "https://fixture.convex.cloud/api/mutation",
      expect.anything(),
    );
  });
});

describe("chapter recording controller", () => {
  it("reads recording off without touching camera, microphone, subscription or playback", async () => {
    const fixture = recordingFixture({
      view: recordingView({ canStart: true }),
      room: roomFixture({ canPublish: true, canSubscribe: true }),
    });
    await fixture.controller.setEnabled(true);
    const state = fixture.controller.getState();
    expect(state).toMatchObject({
      status: "ready",
      view: { phase: "off" },
      mediaState: "off",
      pending: null,
    });
    expect(fixture.room.startMedia).not.toHaveBeenCalled();
    expect(fixture.command).not.toHaveBeenCalled();
  });

  it("starts only after the remote adult command is accepted with the exact current versions", async () => {
    const accepted = deferred<ChapterRecordingView | null>();
    const command = vi.fn<CommandFn>(() => accepted.promise);
    const fixture = recordingFixture({
      view: recordingView({ canStart: true }),
      command,
      room: roomFixture({ canPublish: true, canSubscribe: true }),
    });
    await fixture.controller.setEnabled(true);
    const starting = fixture.controller.start();
    expect(command).toHaveBeenCalledWith({
      ...binding,
      expectedCallVersion: 16,
      expectedAuthorityRevision: 7,
      expectedBoundaryVersion: 1,
      requestId,
      command: "start",
    });
    expect(fixture.room.startMedia).not.toHaveBeenCalled();
    accepted.resolve(
      recordingView({
        version: 17,
        phase: "starting",
        canPublish: true,
        canStart: false,
        canStop: true,
        activeStreams: 0,
      }),
    );
    await starting;
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
    expect(fixture.controller.getState()).toMatchObject({
      view: { phase: "starting" },
      mediaState: "on",
      lastSuccess: "start",
    });
    expect(fixture.controller.getState().media.cameraEnabled).toBe(true);
    expect(fixture.controller.getState().media.microphoneEnabled).toBe(true);
  });

  it("waits for the SDK permission update without capturing anything", async () => {
    const room = roomFixture({ canPublish: false, canSubscribe: false });
    const view = recordingView({
      version: 17,
      phase: "starting",
      canPublish: true,
      canStart: false,
      canStop: true,
    });
    const fixture = recordingFixture({ view, room });
    await fixture.controller.setEnabled(true);
    expect(fixture.controller.getState()).toMatchObject({ mediaState: "waiting" });
    expect(room.startMedia).not.toHaveBeenCalled();

    const ready = waitForMedia(
      room.room,
      (media) => media.cameraEnabled && media.microphoneEnabled,
    );
    room.setMedia({ canPublish: true, canSubscribe: true });
    await ready;
    expect(room.startMedia).toHaveBeenCalledTimes(1);
    expect(fixture.controller.getState().mediaState).toBe("on");
  });

  it("never starts media without a fresh server canPublish, even when the SDK permits it", async () => {
    const room = roomFixture({ canPublish: true, canSubscribe: true });
    const fixture = recordingFixture({
      view: recordingView({
        version: 17,
        phase: "recording",
        canPublish: false,
        canStart: false,
        canStop: true,
      }),
      room,
    });
    await fixture.controller.setEnabled(true);
    expect(room.startMedia).not.toHaveBeenCalled();
    expect(fixture.controller.getState().mediaState).toBe("off");
  });

  it("does not start media when the chapter connection is no longer current", async () => {
    let current = true;
    const room = roomFixture({ canPublish: false, canSubscribe: false });
    const fixture = recordingFixture({
      view: recordingView({
        version: 17,
        phase: "recording",
        canPublish: true,
        canStart: false,
        canStop: true,
      }),
      room,
      current: () => current,
    });
    await fixture.controller.setEnabled(true);
    expect(fixture.controller.getState().mediaState).toBe("waiting");
    current = false;
    room.setMedia({ canPublish: true, canSubscribe: true });
    expect(room.startMedia).not.toHaveBeenCalled();
    expect(fixture.controller.getState().mediaState).toBe("off");
  });

  it.each(["remote", "child"] as const)(
    "stops %s recording media before the stop command settles and reports the server phase",
    async (role) => {
      const fixture = await recordingMediaOn({ role });
      const stopped = deferred<ChapterRecordingView | null>();
      fixture.command.mockImplementationOnce(() => stopped.promise);
      const stopping = fixture.controller.stop();
      expect(fixture.room.stopMedia).toHaveBeenCalled();
      expect(fixture.controller.getState().mediaState).toBe("off");
      expect(fixture.command).toHaveBeenCalledWith({
        ...binding,
        expectedCallVersion: 17,
        expectedAuthorityRevision: 7,
        expectedBoundaryVersion: 1,
        requestId,
        command: "stop",
      });
      const stopView = recordingView({
        version: 18,
        phase: "stopped",
        canPublish: false,
        canStart: false,
        canStop: false,
      });
      stopped.resolve(stopView);
      await stopping;
      expect(fixture.controller.getState()).toMatchObject({
        view: { phase: "stopped" },
        mediaState: "off",
        lastSuccess: "stop",
      });
      expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores a late start response after the page is hidden and sends one best-effort stop", async () => {
    const accepted = deferred<ChapterRecordingView | null>();
    const command = vi.fn<CommandFn>(() => accepted.promise);
    const fixture = recordingFixture({
      view: recordingView({ canStart: true, canStop: true }),
      command,
      room: roomFixture({ canPublish: true, canSubscribe: true }),
    });
    await fixture.controller.setEnabled(true);
    fixture.command.mockClear();
    const starting = fixture.controller.start();
    fixture.controller.setForeground(false);
    accepted.resolve(
      recordingView({
        version: 17,
        phase: "starting",
        canPublish: true,
        canStart: false,
        canStop: true,
      }),
    );
    await starting;
    expect(fixture.room.startMedia).not.toHaveBeenCalled();
    expect(fixture.controller.getState()).toMatchObject({
      foreground: false,
      mediaState: "off",
      view: { phase: "off" },
    });
    expect(fixture.command).toHaveBeenCalledTimes(1);
    expect(fixture.command.mock.calls[0]?.[0]).toMatchObject({ command: "start" });
  });

  it("stops media on hidden, asks the server to stop once, and resumes only after a fresh read", async () => {
    const fixture = await recordingMediaOn();
    const fresh = deferred<ChapterRecordingView | null>();
    fixture.read.mockImplementationOnce(() => fresh.promise);
    fixture.controller.setForeground(false);
    expect(fixture.room.stopMedia).toHaveBeenCalled();
    expect(fixture.controller.getState().mediaState).toBe("off");
    expect(fixture.command).toHaveBeenCalledTimes(1);
    expect(fixture.command.mock.calls[0]?.[0]).toMatchObject({
      command: "stop",
      expectedCallVersion: 17,
      expectedBoundaryVersion: 1,
    });

    fixture.controller.setForeground(true);
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
    const resumed = waitForController(fixture.controller, (state) => state.mediaState === "on");
    fresh.resolve(
      recordingView({
        version: 18,
        phase: "recording",
        canPublish: true,
        canStart: false,
        canStop: true,
        activeStreams: 4,
      }),
    );
    await resumed;
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(2);
    expect(fixture.controller.getState().mediaState).toBe("on");
  });

  it("ignores stale projections and stops media when the server projection disappears", async () => {
    const fixture = await recordingMediaOn();
    fixture.read.mockResolvedValueOnce(recordingView({ version: 16 }));
    await fixture.controller.refresh();
    expect(fixture.controller.getState().view?.version).toBe(17);
    expect(fixture.controller.getState().mediaState).toBe("on");
    fixture.read.mockResolvedValueOnce(null);
    await fixture.controller.refresh();
    expect(fixture.controller.getState()).toMatchObject({
      status: "empty",
      view: null,
      mediaState: "off",
    });
    expect(fixture.room.stopMedia).toHaveBeenCalled();
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
  });

  it("keeps the settled stopped truth when a closing chapter stops projecting recording", async () => {
    const fixture = recordingFixture({
      view: recordingView({
        version: 18,
        phase: "stopped",
        canPublish: false,
        canStart: false,
        canStop: false,
      }),
    });
    await fixture.controller.setEnabled(true);
    fixture.read.mockResolvedValueOnce(null);
    await fixture.controller.refresh();
    expect(fixture.controller.getState()).toMatchObject({
      status: "ready",
      view: { phase: "stopped" },
      mediaState: "off",
    });
    expect(fixture.room.startMedia).not.toHaveBeenCalled();
  });

  it("stops and never enables media when authority changes before any capture", async () => {
    const read = vi
      .fn<ReadFn>()
      .mockResolvedValueOnce(recordingView({ canStart: true }))
      .mockResolvedValueOnce(
        recordingView({
          version: 17,
          authorityRevision: 8,
          phase: "starting",
          canPublish: true,
          canStart: false,
          canStop: true,
        }),
      )
      .mockResolvedValueOnce(
        recordingView({
          version: 18,
          authorityRevision: 9,
          phase: "recording",
          canPublish: true,
          canStart: false,
          canStop: true,
        }),
      );
    const room = roomFixture({ canPublish: true, canSubscribe: true });
    const fixture = recordingFixture({ read, room });
    await fixture.controller.setEnabled(true);
    await fixture.controller.refresh();
    expect(fixture.controller.getState()).toMatchObject({
      status: "error",
      failure: "authority",
      mediaFailure: "authority",
      mediaState: "off",
    });
    expect(room.startMedia).not.toHaveBeenCalled();
    await fixture.controller.refresh();
    expect(room.startMedia).not.toHaveBeenCalled();
    expect(fixture.controller.getState()).toMatchObject({
      failure: "authority",
      mediaState: "off",
    });
  });

  it("stops media when the exact chapter connection stops being current", async () => {
    let current = true;
    const fixture = recordingFixture({
      view: recordingView({
        version: 17,
        phase: "recording",
        canPublish: true,
        canStart: false,
        canStop: true,
        activeStreams: 4,
      }),
      room: roomFixture({ canPublish: true, canSubscribe: true }),
      current: () => current,
    });
    await fixture.controller.setEnabled(true);
    expect(fixture.controller.getState().mediaState).toBe("on");
    current = false;
    fixture.room.setMedia({ remoteParticipants: 1 });
    expect(fixture.room.stopMedia).toHaveBeenCalled();
    expect(fixture.controller.getState().mediaState).toBe("off");
    fixture.read.mockResolvedValueOnce(
      recordingView({
        version: 18,
        phase: "recording",
        canPublish: true,
        canStop: true,
        activeStreams: 4,
      }),
    );
    await fixture.controller.refresh();
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
    expect(fixture.controller.getState().mediaState).toBe("off");
  });

  it("stops local media immediately when the call ends and never re-enables", async () => {
    const fixture = await recordingMediaOn();
    fixture.controller.halt();
    expect(fixture.room.stopMedia).toHaveBeenCalled();
    expect(fixture.controller.getState().mediaState).toBe("off");
    fixture.room.setMedia({ remoteParticipants: 1 });
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
    fixture.read.mockResolvedValueOnce(
      recordingView({
        version: 18,
        phase: "stopping",
        canPublish: true,
        canStart: false,
        canStop: true,
      }),
    );
    await fixture.controller.refresh();
    expect(fixture.controller.getState().mediaState).toBe("off");
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
  });

  it("stops media immediately when the call authority revision changes", async () => {
    const fixture = await recordingMediaOn();
    fixture.read.mockResolvedValueOnce(
      recordingView({
        version: 18,
        authorityRevision: 8,
        phase: "recording",
        canPublish: true,
        canStop: true,
      }),
    );
    await fixture.controller.refresh();
    expect(fixture.controller.getState()).toMatchObject({
      status: "error",
      failure: "authority",
      mediaFailure: "authority",
      mediaState: "off",
    });
    expect(fixture.room.stopMedia).toHaveBeenCalled();
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
    fixture.read.mockResolvedValueOnce(
      recordingView({ version: 19, phase: "recording", canPublish: true, canStop: true }),
    );
    await fixture.controller.refresh();
    expect(fixture.controller.getState().mediaState).toBe("off");
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
  });

  it("stops media when the SDK permission is revoked and starts again only on explicit retry", async () => {
    const fixture = await recordingMediaOn();
    fixture.room.setMedia({ canPublish: false });
    expect(fixture.controller.getState()).toMatchObject({
      mediaState: "off",
      mediaFailure: "denied",
    });
    expect(fixture.room.stopMedia).toHaveBeenCalled();
    fixture.room.setMedia({ canPublish: true });
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
    const resumed = waitForMedia(
      fixture.room.room,
      (media) => media.cameraEnabled && media.microphoneEnabled,
    );
    fixture.controller.retryMedia();
    await resumed;
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(2);
  });

  it("stops media and blocks start when a second remote participant appears", async () => {
    const fixture = await recordingMediaOn();
    fixture.room.setMedia({ remoteParticipants: 2 });
    expect(fixture.controller.getState()).toMatchObject({
      mediaState: "off",
      mediaFailure: "conflict",
    });
    expect(fixture.room.stopMedia).toHaveBeenCalled();
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
  });

  it("offline stops media and commands, and reconnecting requires a fresh read", async () => {
    const fixture = await recordingMediaOn();
    const fresh = deferred<ChapterRecordingView | null>();
    fixture.read.mockImplementationOnce(() => fresh.promise);
    fixture.controller.setOnline(false);
    expect(fixture.controller.getState().mediaState).toBe("off");
    expect(fixture.room.stopMedia).toHaveBeenCalled();
    await expect(fixture.controller.help()).resolves.toBeNull();
    fixture.controller.setOnline(true);
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(1);
    const resumed = waitForMedia(
      fixture.room.room,
      (media) => media.cameraEnabled && media.microphoneEnabled,
    );
    fresh.resolve(
      recordingView({
        version: 18,
        phase: "recording",
        canPublish: true,
        canStop: true,
        activeStreams: 4,
      }),
    );
    await resumed;
    expect(fixture.room.startMedia).toHaveBeenCalledTimes(2);
  });

  it("offers help to either side during an active recording but never starts for the child", async () => {
    const child = recordingFixture({
      view: recordingView({
        version: 17,
        phase: "recording",
        role: "child",
        canPublish: false,
        canStart: true,
        canStop: true,
        activeStreams: 4,
      }),
      command: vi.fn<CommandFn>(async () =>
        recordingView({
          version: 17,
          phase: "recording",
          role: "child",
          canPublish: false,
          canStart: true,
          canStop: true,
          activeStreams: 4,
        }),
      ),
    });
    await child.controller.setEnabled(true);
    await expect(child.controller.start()).resolves.toBeNull();
    expect(child.command).not.toHaveBeenCalled();
    const assisted = await child.controller.help();
    expect(assisted).not.toBeNull();
    expect(child.command).toHaveBeenCalledWith(
      expect.objectContaining({ command: "help", expectedCallVersion: 17, requestId }),
    );
    expect(child.controller.getState().lastSuccess).toBe("help");

    const remote = recordingFixture({
      view: recordingView({
        version: 17,
        phase: "recording",
        canPublish: false,
        canStart: false,
        canStop: true,
      }),
    });
    await remote.controller.setEnabled(true);
    await expect(remote.controller.help()).resolves.not.toBeNull();
    const refused = recordingFixture({
      view: recordingView({ version: 16, canStart: false }),
    });
    await refused.controller.setEnabled(true);
    await expect(refused.controller.start()).resolves.toBeNull();
    expect(refused.command).not.toHaveBeenCalled();
  });

  it("reports empty, error and retry states without inventing media", async () => {
    const read = vi.fn<ReadFn>(async () => null);
    const empty = recordingFixture({
      read,
      room: roomFixture({ canPublish: true, canSubscribe: true }),
    });
    await empty.controller.setEnabled(true);
    expect(empty.controller.getState()).toMatchObject({ status: "empty", view: null });
    await expect(empty.controller.start()).resolves.toBeNull();
    expect(empty.room.startMedia).not.toHaveBeenCalled();

    const failingRead = vi
      .fn<ReadFn>()
      .mockRejectedValueOnce(new CallServerFailure("unavailable"))
      .mockResolvedValueOnce(recordingView());
    const failed = recordingFixture({ read: failingRead });
    await failed.controller.setEnabled(true);
    expect(failed.controller.getState()).toMatchObject({
      status: "error",
      failure: "unavailable",
    });
    await failed.controller.refresh();
    expect(failed.controller.getState()).toMatchObject({ status: "ready", failure: null });
  });

  it("stops media and blocks commands after the adult account changes", async () => {
    const fixture = await recordingMediaOn();
    fixture.read.mockRejectedValueOnce(new CallServerFailure("account_changed"));
    await fixture.controller.refresh();
    expect(fixture.controller.getState()).toMatchObject({
      accountChanged: true,
      mediaState: "off",
    });
    expect(fixture.room.stopMedia).toHaveBeenCalled();
    await expect(fixture.controller.start()).resolves.toBeNull();
    await expect(fixture.controller.help()).resolves.toBeNull();
  });

  it("reuses one request id after a lost command response", async () => {
    const command = vi
      .fn<CommandFn>()
      .mockRejectedValueOnce(new CallServerFailure("unavailable"))
      .mockResolvedValueOnce(
        recordingView({
          version: 17,
          phase: "starting",
          canPublish: false,
          canStart: false,
          canStop: true,
        }),
      );
    const fixture = recordingFixture({
      view: recordingView({ canStart: true }),
      command,
    });
    await fixture.controller.setEnabled(true);
    await expect(fixture.controller.start()).resolves.toBeNull();
    expect(fixture.controller.getState().commandFailure).toBe("unavailable");
    await fixture.controller.start();
    expect(command).toHaveBeenCalledTimes(2);
    const [first, second] = command.mock.calls;
    expect(first?.[0].requestId).toBe(requestId);
    expect(second?.[0].requestId).toBe(requestId);
    expect(second?.[0].expectedCallVersion).toBe(16);
    expect(fixture.controller.getState().lastSuccess).toBe("start");
  });

  it("rejects a start when the server has not projected canStart", async () => {
    const fixture = recordingFixture({
      view: recordingView({ canStart: false, canStop: true }),
    });
    await fixture.controller.setEnabled(true);
    await expect(fixture.controller.start()).resolves.toBeNull();
    expect(fixture.command).not.toHaveBeenCalled();
  });

  it("uses a new request id when the projected versions changed", async () => {
    const command = vi
      .fn<CommandFn>()
      .mockRejectedValueOnce(new CallServerFailure("unavailable"))
      .mockResolvedValueOnce(
        recordingView({
          version: 18,
          phase: "starting",
          canPublish: false,
          canStart: false,
          canStop: true,
        }),
      );
    let projected = recordingView({ canStart: true });
    const read = vi.fn<ReadFn>(async () => projected);
    const ids = [requestId, nextRequestId];
    const fixture = recordingFixture({
      read,
      command,
      uuid: () => ids.shift() ?? nextRequestId,
    });
    await fixture.controller.setEnabled(true);
    await fixture.controller.start();
    expect(command.mock.calls[0]?.[0].requestId).toBe(requestId);
    projected = recordingView({ version: 17, canStart: true });
    await fixture.controller.refresh();
    await fixture.controller.start();
    expect(command.mock.calls[1]?.[0].requestId).toBe(nextRequestId);
    expect(command.mock.calls[1]?.[0].expectedCallVersion).toBe(17);
    expect(fixture.controller.getState().lastSuccess).toBe("start");
  });
});

describe("livekit chapter recording media", () => {
  function fakeTrack(kind: "video" | "audio", sid = `TR_${kind}`) {
    return {
      sid,
      kind,
      attach: vi.fn(),
      detach: vi.fn(),
      stop: vi.fn(),
    };
  }

  function fakePublication(source: string) {
    return { source, setSubscribed: vi.fn() };
  }

  function fakeRemote(sid = "PA_peer") {
    const camera = fakePublication("camera");
    const microphone = fakePublication("microphone");
    const screen = fakePublication("screen_share");
    return {
      sid,
      camera,
      microphone,
      screen,
      trackPublications: new Map([
        ["camera", camera],
        ["microphone", microphone],
        ["screen", screen],
      ]),
    };
  }

  function fakeChapterSdk() {
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const local = {
      sid: participantSid,
      permissions: {
        canPublish: false,
        canPublishSources: [] as number[],
        canSubscribe: false,
      },
      isCameraEnabled: false,
      isMicrophoneEnabled: false,
      setCameraEnabled: vi.fn(async (enabled: boolean) => {
        local.isCameraEnabled = enabled;
        return enabled ? { track: fakeTrack("video", "TR_local_camera") } : undefined;
      }),
      setMicrophoneEnabled: vi.fn(async (enabled: boolean) => {
        local.isMicrophoneEnabled = enabled;
        return enabled ? { track: fakeTrack("audio", "TR_local_microphone") } : undefined;
      }),
    };
    const startAudio = vi.fn(async () => undefined);
    const disconnect = vi.fn(async () => undefined);
    const peers = new Map<string, unknown>();
    class Room {
      connect = vi.fn(async () => undefined);
      disconnect = disconnect;
      on = vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        return this;
      });
      removeAllListeners = vi.fn(() => handlers.clear());
      localParticipant = local;
      remoteParticipants = peers;
      startAudio = startAudio;
    }
    const sdk = {
      Room,
      RoomEvent: {
        TrackSubscribed: "trackSubscribed",
        TrackUnsubscribed: "trackUnsubscribed",
        TrackPublished: "trackPublished",
        LocalTrackPublished: "localTrackPublished",
        LocalTrackUnpublished: "localTrackUnpublished",
        ParticipantPermissionsChanged: "participantPermissionsChanged",
        ParticipantConnected: "participantConnected",
        ParticipantDisconnected: "participantDisconnected",
        ConnectionStateChanged: "connectionStateChanged",
        Disconnected: "disconnected",
        Reconnecting: "reconnecting",
        SignalReconnecting: "signalReconnecting",
      },
      Track: {
        Kind: { Video: "video", Audio: "audio" },
        Source: { Camera: "camera", Microphone: "microphone", ScreenShare: "screen_share" },
      },
      ConnectionState: {
        Connected: "connected",
        Connecting: "connecting",
        Reconnecting: "reconnecting",
        SignalReconnecting: "signalReconnecting",
        Disconnected: "disconnected",
      },
    } as unknown as typeof import("livekit-client");
    return {
      sdk,
      local,
      peers,
      startAudio,
      disconnect,
      emit(event: string, ...args: unknown[]) {
        for (const handler of handlers.get(event) ?? []) handler(...args);
      },
      setPermissions(input: { canPublish: boolean; canSubscribe: boolean; sources?: number[] }) {
        local.permissions = {
          canPublish: input.canPublish,
          canPublishSources: input.sources ?? [1, 2],
          canSubscribe: input.canSubscribe,
        };
        this.emit("participantPermissionsChanged");
      },
    };
  }

  async function connectChapter(sdk: typeof import("livekit-client"), onDisconnected = vi.fn()) {
    const abort = new AbortController();
    const connect = createLiveKitChapterConnector(
      async () => sdk,
      () => 1000,
    );
    const room = await connect(grant, abort.signal, onDisconnected);
    return { room, abort, onDisconnected };
  }

  it("keeps the joined room media-free and refuses start without SDK permission", async () => {
    const sdk = fakeChapterSdk();
    const peer = fakeRemote();
    sdk.peers.set(peer.sid, peer);
    const { room } = await connectChapter(sdk.sdk);
    expect(sdk.local.setCameraEnabled).not.toHaveBeenCalled();
    expect(sdk.local.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(peer.camera.setSubscribed).not.toHaveBeenCalled();
    expect(sdk.startAudio).not.toHaveBeenCalled();
    await expect(room.startMedia()).rejects.toMatchObject({ reason: "denied" });
    expect(sdk.local.setCameraEnabled).not.toHaveBeenCalled();
    expect(sdk.startAudio).not.toHaveBeenCalled();
  });

  it.each<[string, { canPublish: boolean; canSubscribe: boolean; sources: number[] }]>([
    ["subscription denied", { canPublish: true, canSubscribe: false, sources: [1, 2] }],
    ["source list empty", { canPublish: true, canSubscribe: true, sources: [] }],
    ["camera source missing", { canPublish: true, canSubscribe: true, sources: [2] }],
  ])("refuses start when the SDK permission is %s", async (_label, permission) => {
    const sdk = fakeChapterSdk();
    const peer = fakeRemote();
    sdk.peers.set(peer.sid, peer);
    const { room } = await connectChapter(sdk.sdk);
    sdk.setPermissions(permission);
    await expect(room.startMedia()).rejects.toMatchObject({ reason: "denied" });
    expect(sdk.local.setCameraEnabled).not.toHaveBeenCalled();
    expect(sdk.local.setMicrophoneEnabled).not.toHaveBeenCalled();
  });

  it("reuses the connected room: publishes both tracks, subscribes only the exact peer, and plays", async () => {
    const sdk = fakeChapterSdk();
    const peer = fakeRemote();
    sdk.peers.set(peer.sid, peer);
    const { room, abort } = await connectChapter(sdk.sdk);
    sdk.setPermissions({ canPublish: true, canSubscribe: true });
    await room.startMedia();
    expect(sdk.local.setCameraEnabled).toHaveBeenCalledWith(true);
    expect(sdk.local.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    expect(peer.camera.setSubscribed).toHaveBeenCalledWith(true);
    expect(peer.microphone.setSubscribed).toHaveBeenCalledWith(true);
    expect(peer.screen.setSubscribed).not.toHaveBeenCalled();
    expect(sdk.startAudio).toHaveBeenCalledTimes(1);
    expect(room.getMedia()).toMatchObject({
      cameraEnabled: true,
      microphoneEnabled: true,
      canPublish: true,
      canSubscribe: true,
    });

    const cameraTrack = fakeTrack("video", "TR_remote_camera");
    sdk.emit("trackSubscribed", cameraTrack, peer.camera, peer);
    const audioTrack = fakeTrack("audio", "TR_remote_microphone");
    sdk.emit("trackSubscribed", audioTrack, peer.microphone, peer);
    const media = room.getMedia();
    expect(media.remoteVideo?.sid).toBe("TR_remote_camera");
    expect(media.remoteAudio?.sid).toBe("TR_remote_microphone");
    const element = {} as HTMLMediaElement;
    media.remoteVideo?.attach(element);
    expect(cameraTrack.attach).toHaveBeenCalledWith(element);

    const strangerTrack = fakeTrack("video", "TR_stranger");
    sdk.emit("trackSubscribed", strangerTrack, fakePublication("camera"), { sid: "PA_stranger" });
    expect(room.getMedia().remoteVideo?.sid).toBe("TR_remote_camera");
    expect(strangerTrack.attach).not.toHaveBeenCalled();

    abort.abort();
    expect(sdk.disconnect).toHaveBeenCalled();
  });

  it("stops capture, subscription and playback and kills late tracks", async () => {
    const sdk = fakeChapterSdk();
    const peer = fakeRemote();
    sdk.peers.set(peer.sid, peer);
    const { room } = await connectChapter(sdk.sdk);
    sdk.setPermissions({ canPublish: true, canSubscribe: true });
    await room.startMedia();
    const localCamera = fakeTrack("video", "TR_local_camera");
    sdk.emit("localTrackPublished", { track: localCamera, source: "camera" });
    const cameraTrack = fakeTrack("video", "TR_remote_camera");
    sdk.emit("trackSubscribed", cameraTrack, peer.camera, peer);
    const element = {} as HTMLMediaElement;
    room.getMedia().remoteVideo?.attach(element);
    await room.stopMedia();
    expect(peer.camera.setSubscribed).toHaveBeenCalledWith(false);
    expect(peer.microphone.setSubscribed).toHaveBeenCalledWith(false);
    expect(sdk.local.setCameraEnabled).toHaveBeenLastCalledWith(false);
    expect(sdk.local.setMicrophoneEnabled).toHaveBeenLastCalledWith(false);
    expect(localCamera.stop).toHaveBeenCalled();
    expect(cameraTrack.detach).toHaveBeenCalledWith(element);
    expect(room.getMedia()).toMatchObject({
      localVideo: null,
      remoteVideo: null,
      remoteAudio: null,
      cameraEnabled: false,
      microphoneEnabled: false,
    });

    const lateLocal = fakeTrack("video", "TR_late_local");
    sdk.emit("localTrackPublished", { track: lateLocal, source: "camera" });
    expect(lateLocal.stop).toHaveBeenCalled();
    const lateRemote = fakeTrack("video", "TR_late_remote");
    sdk.emit("trackSubscribed", lateRemote, peer.camera, peer);
    expect(room.getMedia().remoteVideo).toBeNull();
    expect(lateRemote.attach).not.toHaveBeenCalled();
  });

  it("stops a camera track whose capture resolves after recording was cancelled", async () => {
    const sdk = fakeChapterSdk();
    const peer = fakeRemote();
    sdk.peers.set(peer.sid, peer);
    const { room } = await connectChapter(sdk.sdk);
    sdk.setPermissions({ canPublish: true, canSubscribe: true });
    const capture = deferred<{ track: ReturnType<typeof fakeTrack> }>();
    sdk.local.setCameraEnabled.mockImplementationOnce(async (enabled: boolean) => {
      const value = await capture.promise;
      sdk.local.isCameraEnabled = enabled;
      return value;
    });
    const starting = room.startMedia();
    const stopping = room.stopMedia();
    const late = fakeTrack("video", "TR_late_capture");
    capture.resolve({ track: late });
    await expect(starting).rejects.toMatchObject({ reason: "stale" });
    await stopping;
    expect(late.stop).toHaveBeenCalled();
    expect(sdk.local.setMicrophoneEnabled).not.toHaveBeenCalledWith(true);
    expect(sdk.startAudio).not.toHaveBeenCalled();
    expect(peer.camera.setSubscribed).not.toHaveBeenCalled();
    expect(room.getMedia()).toMatchObject({ cameraEnabled: false, localVideo: null });
  });

  it("stops media when the SDK permission is revoked mid-recording", async () => {
    const sdk = fakeChapterSdk();
    const peer = fakeRemote();
    sdk.peers.set(peer.sid, peer);
    const { room } = await connectChapter(sdk.sdk);
    sdk.setPermissions({ canPublish: true, canSubscribe: true });
    await room.startMedia();
    const stopped = waitForMedia(
      room,
      (media) => media.cameraEnabled === false && media.canPublish === false,
    );
    sdk.setPermissions({ canPublish: false, canSubscribe: true });
    await stopped;
    expect(sdk.local.setCameraEnabled).toHaveBeenLastCalledWith(false);
    expect(peer.camera.setSubscribed).toHaveBeenCalledWith(false);
  });

  it("stops media when a second remote participant appears", async () => {
    const sdk = fakeChapterSdk();
    const peer = fakeRemote();
    sdk.peers.set(peer.sid, peer);
    const { room } = await connectChapter(sdk.sdk);
    sdk.setPermissions({ canPublish: true, canSubscribe: true });
    await room.startMedia();
    const second = fakeRemote("PA_second");
    sdk.peers.set(second.sid, second);
    const stopped = waitForMedia(
      room,
      (media) => media.remoteParticipants === 2 && media.cameraEnabled === false,
    );
    sdk.emit("participantConnected", second);
    await stopped;
    expect(sdk.local.setCameraEnabled).toHaveBeenLastCalledWith(false);
  });

  it("refuses start with more than one remote participant and never captures", async () => {
    const sdk = fakeChapterSdk();
    const first = fakeRemote("PA_one");
    sdk.peers.set(first.sid, first);
    const { room } = await connectChapter(sdk.sdk);
    sdk.peers.set("PA_two", fakeRemote("PA_two"));
    sdk.setPermissions({ canPublish: true, canSubscribe: true });
    await expect(room.startMedia()).rejects.toMatchObject({ reason: "conflict" });
    expect(sdk.local.setCameraEnabled).not.toHaveBeenCalled();
  });
});
