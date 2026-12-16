import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LobbyController,
  adultLobbyViewSchema,
  initialMediaSnapshot,
  lobbyMediaShouldStop,
  requestLobbyToken,
} from "../app/app/calls/lobby";
import type {
  AdultLobbyView,
  LobbyCommandResult,
  LobbyMediaAdapter,
  LobbyMediaConnection,
  LobbyMediaSnapshot,
  LobbyTrack,
  LobbyTransport,
  RecordingDecisionResult,
} from "../app/app/calls/lobby";
import { CallServerFailure } from "../app/app/calls/model";
import { setupRecordingTest } from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

const callId = "call_lobby_fixture";
const request = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function lobbyView(overrides: Partial<AdultLobbyView> = {}): AdultLobbyView {
  return {
    callId,
    status: "JOINING",
    version: 5,
    authorityRevision: 2,
    role: "remote",
    noticeVersion: "2026-07-16-recording-1",
    remotePresent: true,
    nearbyPresent: true,
    remoteAccepted: false,
    nearbyAccepted: false,
    canJoin: true,
    canVerify: false,
    canAccept: true,
    canRefuse: true,
    canHandoff: false,
    canLeave: true,
    ...overrides,
  };
}

const tracks = {
  local: {
    sid: "local-video",
    kind: "video" as const,
    attach: vi.fn(),
    detach: vi.fn(),
  },
  remote: {
    sid: "remote-video",
    kind: "video" as const,
    attach: vi.fn(),
    detach: vi.fn(),
  },
  audio: {
    sid: "remote-audio",
    kind: "audio" as const,
    attach: vi.fn(),
    detach: vi.fn(),
  },
} satisfies Record<string, LobbyTrack>;

const connectedSnapshot: LobbyMediaSnapshot = {
  connection: "connected",
  localVideo: tracks.local,
  remoteVideo: tracks.remote,
  remoteAudio: tracks.audio,
  microphoneEnabled: true,
  cameraEnabled: true,
};

function makeConnection(): LobbyMediaConnection {
  return {
    setMicrophoneEnabled: vi.fn(async () => undefined),
    setCameraEnabled: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
  };
}

function makeMedia(overrides: Partial<LobbyMediaAdapter> = {}) {
  const connection = makeConnection();
  const connect = vi.fn(async ({ onChange }: Parameters<LobbyMediaAdapter["connect"]>[0]) => {
    onChange(connectedSnapshot);
    return connection;
  });
  const adapter: LobbyMediaAdapter = { connect, ...overrides };
  return { adapter, connection, connect };
}

function command(view = lobbyView(), status: LobbyCommandResult["status"] = "ADULT_VERIFIED") {
  return {
    callId: view.callId,
    status,
    version: view.version + 1,
    authorityRevision: view.authorityRevision,
  };
}

function recording(
  view = lobbyView(),
  value: RecordingDecisionResult["recording"] = "ACCEPTED",
  accepted = { remote: "ACCEPTED" as const, nearby: "PENDING" as const },
): RecordingDecisionResult {
  return {
    callId: view.callId,
    chapterId: "chapter_lobby_fixture",
    recording: value,
    version: view.version + 1,
    authorityRevision: view.authorityRevision + (value === "REFUSED" ? 1 : 0),
    noticeVersion: view.noticeVersion ?? "2026-07-16-recording-1",
    acceptances: accepted,
  };
}

function makeTransport(overrides: Partial<LobbyTransport> = {}) {
  const transport = {
    view: vi.fn(async () => lobbyView()),
    leave: vi.fn(
      async (input: Parameters<LobbyTransport["leave"]>[0]) =>
        command(lobbyView(), "CANCELLED") as LobbyCommandResult,
    ),
    verify: vi.fn(
      async (_input: Parameters<LobbyTransport["verify"]>[0]) => command() as LobbyCommandResult,
    ),
    accept: vi.fn(
      async (_input: Parameters<LobbyTransport["accept"]>[0]) =>
        recording() as RecordingDecisionResult,
    ),
    refuse: vi.fn(
      async (_input: Parameters<LobbyTransport["refuse"]>[0]) =>
        recording(lobbyView(), "REFUSED") as RecordingDecisionResult,
    ),
    handoff: vi.fn(
      async (_input: Parameters<LobbyTransport["handoff"]>[0]) =>
        recording(
          lobbyView({ status: "ADULT_VERIFIED", canHandoff: true }),
          "HANDOFF_CONFIRMED",
        ) as RecordingDecisionResult,
    ),
    token: vi.fn(async () => ({
      token: "synthetic-lobby-token",
      serverUrl: "wss://fixture.livekit.cloud",
      expiresAt: 2_000_000,
    })),
    ...overrides,
  } satisfies LobbyTransport;
  return transport;
}

function makeController({
  transport = makeTransport(),
  media = makeMedia(),
  start = 1,
  online = true,
}: {
  transport?: LobbyTransport;
  media?: ReturnType<typeof makeMedia>;
  start?: number;
  online?: boolean;
} = {}) {
  let next = start;
  const controller = new LobbyController({
    callId,
    transport,
    media: media.adapter,
    uuid: () => request(next++),
    online,
  });
  return { controller, transport, media };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("adult lobby server projection", () => {
  it("accepts only the canonical unrecorded-lobby view", () => {
    expect(adultLobbyViewSchema.parse(lobbyView())).toEqual(lobbyView());
    for (const view of [
      { ...lobbyView(), role: "observer" },
      { ...lobbyView(), status: "CONNECTED" },
      { ...lobbyView(), version: 0 },
      { ...lobbyView(), authorityRevision: -1 },
      { ...lobbyView(), canJoin: undefined },
      { ...lobbyView(), noticeVersion: 7 },
    ]) {
      expect(adultLobbyViewSchema.safeParse(view).success).toBe(false);
    }
    expect(adultLobbyViewSchema.safeParse(lobbyView({ noticeVersion: null })).success).toBe(true);
  });

  it("parses the actual Convex lobby projection through the browser schema", async () => {
    const projection = await vi.importActual<{
      readAdultLobbyView: (ctx: unknown, callId: string) => Promise<unknown>;
    }>("../../../convex/lib/adultLobbyView");
    const fixture = await setupRecordingTest();
    const accepted = await fixture.claim();
    await fixture.join(accepted);
    const view = await projection.readAdultLobbyView(fixture.db.caller, accepted.callId);
    expect(view).not.toBeNull();
    expect(adultLobbyViewSchema.parse(view)).toEqual(view);
    expect(view).toMatchObject({
      role: "remote",
      status: "ADULT_LOBBY",
      noticeVersion: "recording-notice-1",
      remotePresent: true,
      nearbyPresent: true,
      canJoin: true,
      canVerify: false,
      canLeave: true,
    });
  });

  it("stops media when the call, authority, or lobby lifecycle moves on", () => {
    const joined = { callId, authorityRevision: 2 };
    expect(lobbyMediaShouldStop(lobbyView(), joined)).toBe(false);
    expect(lobbyMediaShouldStop(lobbyView({ status: "ADULT_VERIFIED" }), joined)).toBe(false);
    expect(lobbyMediaShouldStop(lobbyView({ authorityRevision: 3 }), joined)).toBe(true);
    expect(lobbyMediaShouldStop(lobbyView({ callId: "call_other" }), joined)).toBe(true);
    expect(lobbyMediaShouldStop(lobbyView({ status: "HANDOFF_CONFIRMED" }), joined)).toBe(true);
    expect(lobbyMediaShouldStop(lobbyView({ status: "ENDING" }), joined)).toBe(true);
    expect(lobbyMediaShouldStop(lobbyView({ status: "ACTIVE" }), joined)).toBe(true);
  });
});

describe("adult lobby orchestration", () => {
  it("reads server presence without inventing local presence", async () => {
    const { controller } = makeController();
    await controller.refresh();
    expect(controller.getState()).toMatchObject({
      phase: "ready",
      failure: null,
      view: { remotePresent: true, nearbyPresent: true, role: "remote" },
      media: { connection: "idle" },
    });
    expect(controller.getState().joining).toBe(false);
  });

  it("shows an empty lobby for an ineligible device and keeps it empty on retry", async () => {
    const transport = makeTransport({ view: vi.fn(async () => null) });
    const { controller } = makeController({ transport });
    await controller.refresh();
    expect(controller.getState()).toMatchObject({ phase: "empty", view: null });
    await controller.join({ permission: true });
    expect(transport.token).not.toHaveBeenCalled();
    expect(controller.getState().phase).toBe("empty");
  });

  it("requires explicit adult permission before requesting a token", async () => {
    const { controller, transport, media } = makeController();
    await controller.refresh();
    await controller.join({ permission: false });
    expect(transport.token).not.toHaveBeenCalled();
    expect(media.connect).not.toHaveBeenCalled();
    expect(controller.getState().mediaFailure).toBe("media");
  });

  it("requests an exact scoped token, joins, and refreshes the server view", async () => {
    const { controller, transport, media } = makeController();
    await controller.refresh();
    await controller.join({ permission: true });
    expect(transport.token).toHaveBeenCalledWith({
      callId,
      expectedCallVersion: 5,
      expectedAuthorityRevision: 2,
    });
    expect(media.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "synthetic-lobby-token",
        serverUrl: "wss://fixture.livekit.cloud",
      }),
    );
    expect(controller.getState()).toMatchObject({
      joining: false,
      mediaFailure: null,
      media: {
        connection: "connected",
        microphoneEnabled: true,
        cameraEnabled: true,
      },
    });
    expect(transport.view).toHaveBeenCalledTimes(2);
  });

  it("reports denied camera or microphone access and stays retryable", async () => {
    const denied = Object.assign(new Error("synthetic permission denial"), {
      name: "NotAllowedError",
    });
    const connection = makeConnection();
    let attempts = 0;
    const connect = vi.fn(async ({ onChange }: Parameters<LobbyMediaAdapter["connect"]>[0]) => {
      attempts += 1;
      if (attempts === 1) throw denied;
      onChange(connectedSnapshot);
      return connection;
    });
    const media = makeMedia({ connect });
    const { controller, transport } = makeController({ media });
    await controller.refresh();
    await controller.join({ permission: true });
    expect(controller.getState()).toMatchObject({
      joining: false,
      mediaFailure: "media",
      media: { connection: "disconnected" },
    });
    expect(controller.getState().media.localVideo).toBeNull();

    await controller.join({ permission: true });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(controller.getState().media.connection).toBe("connected");
    expect(transport.token).toHaveBeenCalledTimes(2);
  });

  it("maps a denied token without starting media", async () => {
    const token = vi.fn(async () => {
      throw new CallServerFailure("denied");
    });
    const transport = makeTransport({ token });
    const { controller, media } = makeController({ transport });
    await controller.refresh();
    await controller.join({ permission: true });
    expect(media.connect).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({
      mediaFailure: "denied",
      media: { connection: "idle" },
    });
  });

  it("does not join after the token settles if the adult already left", async () => {
    const pending = deferred<{
      token: string;
      serverUrl: string;
      expiresAt: number;
    }>();
    const transport = makeTransport({ token: vi.fn(() => pending.promise) });
    const { controller, media } = makeController({ transport });
    await controller.refresh();
    const joining = controller.join({ permission: true });
    await Promise.resolve();
    await controller.leave();
    expect(controller.getState().leftLocally).toBe(true);
    pending.resolve({
      token: "synthetic-lobby-token",
      serverUrl: "wss://fixture.livekit.cloud",
      expiresAt: 2_000_000,
    });
    await joining;
    expect(media.connect).not.toHaveBeenCalled();
    expect(controller.getState().media.connection).toBe("idle");
  });

  it("disconnects a late media connection instead of joining after leave", async () => {
    const pending = deferred<LobbyMediaConnection>();
    const connection = makeConnection();
    const media = makeMedia({ connect: vi.fn(() => pending.promise) });
    const { controller } = makeController({ media });
    await controller.refresh();
    const joining = controller.join({ permission: true });
    await Promise.resolve();
    await controller.leave();
    pending.resolve(connection);
    await joining;
    expect(connection.disconnect).toHaveBeenCalledTimes(1);
    expect(controller.getState().media.connection).toBe("idle");
    expect(controller.getState().leftLocally).toBe(true);
  });

  it("disconnects a late media connection on unmount and ignores later state", async () => {
    const pending = deferred<LobbyMediaConnection>();
    const connection = makeConnection();
    const media = makeMedia({ connect: vi.fn(() => pending.promise) });
    const { controller } = makeController({ media });
    await controller.refresh();
    const joining = controller.join({ permission: true });
    await Promise.resolve();
    controller.dispose();
    pending.resolve(connection);
    await joining;
    expect(connection.disconnect).toHaveBeenCalledTimes(1);
    expect(controller.getState().media.connection).toBe("idle");
  });

  it("waits for a late lobby connection to disconnect before opening chapter entry", async () => {
    const pending = deferred<LobbyMediaConnection>();
    const closed = deferred<void>();
    const disconnectStarted = deferred<void>();
    const disconnect = vi.fn(() => {
      disconnectStarted.resolve();
      return closed.promise;
    });
    const media = makeMedia({ connect: vi.fn(() => pending.promise) });
    const { controller } = makeController({ media });
    await controller.refresh();
    const joining = controller.join({ permission: true });
    await Promise.resolve();
    const finished = vi.fn();
    const closing = controller.closeForHandoff().then(finished);
    pending.resolve({ ...makeConnection(), disconnect });
    await disconnectStarted.promise;
    expect(finished).not.toHaveBeenCalled();
    closed.resolve();
    await Promise.all([joining, closing]);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(finished).toHaveBeenCalledTimes(1);
    await controller.join({ permission: true });
    expect(media.adapter.connect).toHaveBeenCalledTimes(1);
  });

  it("stops media on leave, uses one stable request id for a retried leave, and blocks rejoin", async () => {
    const connection = makeConnection();
    const leave = vi
      .fn<LobbyTransport["leave"]>()
      .mockRejectedValueOnce(new CallServerFailure("unavailable"))
      .mockResolvedValueOnce(command(lobbyView(), "CANCELLED"));
    const media = makeMedia({
      connect: vi.fn(async ({ onChange }) => {
        onChange(connectedSnapshot);
        return connection;
      }),
    });
    const transport = makeTransport({ leave });
    const { controller } = makeController({ transport, media });
    await controller.refresh();
    await controller.join({ permission: true });
    await controller.leave();
    expect(connection.disconnect).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      leftLocally: true,
      commandFailure: "unavailable",
      media: { connection: "idle" },
    });
    await controller.join({ permission: true });
    expect(transport.token).toHaveBeenCalledTimes(1);
    await controller.leave();
    expect(leave).toHaveBeenCalledTimes(2);
    expect(leave.mock.calls[1][0].requestId).toBe(leave.mock.calls[0][0].requestId);
    expect(leave.mock.calls[0][0]).toMatchObject({
      callId,
      expectedCallVersion: 5,
      expectedAuthorityRevision: 2,
    });
    expect(controller.getState().lastSuccess).toBe("leave");
  });

  it("stops media when a refreshed view loses its authority revision", async () => {
    const connection = makeConnection();
    const view = vi
      .fn<LobbyTransport["view"]>()
      .mockResolvedValueOnce(lobbyView())
      .mockResolvedValueOnce(lobbyView())
      .mockResolvedValueOnce(lobbyView({ authorityRevision: 3, canJoin: true }));
    const media = makeMedia({
      connect: vi.fn(async ({ onChange }) => {
        onChange(connectedSnapshot);
        return connection;
      }),
    });
    const { controller } = makeController({ transport: makeTransport({ view }), media });
    await controller.refresh();
    await controller.join({ permission: true });
    await controller.refresh();
    expect(connection.disconnect).toHaveBeenCalledTimes(1);
    expect(controller.getState().media.connection).toBe("idle");
    expect(controller.getState().view?.authorityRevision).toBe(3);
  });

  it("stops media on a terminal close and surfaces the reason", async () => {
    const view = vi
      .fn<LobbyTransport["view"]>()
      .mockResolvedValueOnce(lobbyView())
      .mockResolvedValueOnce(lobbyView())
      .mockResolvedValueOnce(lobbyView({ status: "CANCELLED", canLeave: false }));
    const connection = makeConnection();
    const media = makeMedia({
      connect: vi.fn(async ({ onChange }) => {
        onChange(connectedSnapshot);
        return connection;
      }),
    });
    const { controller } = makeController({ transport: makeTransport({ view }), media });
    await controller.refresh();
    await controller.join({ permission: true });
    await controller.refresh();
    expect(connection.disconnect).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      media: { connection: "idle" },
      view: { status: "CANCELLED" },
    });
  });

  it("updates mic and camera only through the connected adapter", async () => {
    const { controller, media } = makeController();
    await controller.refresh();
    await controller.join({ permission: true });
    await controller.setMicrophoneEnabled(false);
    await controller.setCameraEnabled(false);
    expect(media.connection.setMicrophoneEnabled).toHaveBeenCalledWith(false);
    expect(media.connection.setCameraEnabled).toHaveBeenCalledWith(false);
    expect(controller.getState().media).toMatchObject({
      microphoneEnabled: false,
      cameraEnabled: false,
    });
  });

  it("does not mutate server presence from local media events", async () => {
    const connection = makeConnection();
    let onChange: ((snapshot: LobbyMediaSnapshot) => void) | undefined;
    const media = makeMedia({
      connect: vi.fn(async (input) => {
        onChange = input.onChange;
        input.onChange(connectedSnapshot);
        return connection;
      }),
    });
    const { controller } = makeController({ media });
    await controller.refresh();
    await controller.join({ permission: true });
    expect(controller.getState().view).toMatchObject({
      remotePresent: true,
      nearbyPresent: true,
    });
    onChange?.({
      ...initialMediaSnapshot(),
      connection: "connected",
      remoteVideo: tracks.remote,
    });
    expect(controller.getState().view).toMatchObject({
      remotePresent: true,
      nearbyPresent: true,
    });
    expect(controller.getState().media.remoteVideo).toBe(tracks.remote);
  });

  it("verifies only through the nearby capability and reuses the request id after a lost response", async () => {
    const initial = lobbyView({
      role: "nearby",
      status: "ADULT_LOBBY",
      canVerify: true,
      canAccept: false,
      canRefuse: false,
      canJoin: false,
    });
    const updated = lobbyView({
      ...initial,
      status: "ADULT_VERIFIED",
      canVerify: false,
      version: 6,
    });
    const verify = vi
      .fn<LobbyTransport["verify"]>()
      .mockRejectedValueOnce(new CallServerFailure("unavailable"))
      .mockResolvedValueOnce(command(initial, "ADULT_VERIFIED"));
    const view = vi.fn<LobbyTransport["view"]>().mockResolvedValueOnce(initial);
    view.mockResolvedValue(updated);
    const transport = makeTransport({ view, verify });
    const { controller } = makeController({ transport });
    await controller.refresh();
    expect(await controller.verifyLobby()).toBeNull();
    expect(controller.getState().commandFailure).toBe("unavailable");
    await controller.verifyLobby();
    expect(verify).toHaveBeenCalledTimes(2);
    expect(verify.mock.calls[0][0]).toEqual({
      callId,
      expectedCallVersion: 5,
      expectedAuthorityRevision: 2,
      requestId: request(1),
    });
    expect(verify.mock.calls[1][0].requestId).toBe(request(1));
    expect(controller.getState()).toMatchObject({
      lastSuccess: "verify",
      view: { status: "ADULT_VERIFIED" },
    });
  });

  it("never verifies for the remote adult or without the server capability", async () => {
    const remote = makeTransport();
    const first = makeController({ transport: remote });
    await first.controller.refresh();
    await first.controller.verifyLobby();
    expect(remote.verify).not.toHaveBeenCalled();

    const nearby = lobbyView({ role: "nearby", canVerify: false });
    const transport = makeTransport({ view: vi.fn(async () => nearby) });
    const second = makeController({ transport });
    await second.controller.refresh();
    await second.controller.verifyLobby();
    expect(transport.verify).not.toHaveBeenCalled();
  });

  it("records both recording decisions with exact notice and fresh versions", async () => {
    const initial = lobbyView();
    const accept = vi.fn<LobbyTransport["accept"]>(async (input) => ({
      ...recording(initial),
      version: input.expectedCallVersion + 1,
    }));
    const view = vi.fn<LobbyTransport["view"]>().mockResolvedValueOnce(initial);
    view.mockResolvedValue({ ...initial, version: 6, remoteAccepted: true });
    const transport = makeTransport({ accept, view });
    const { controller } = makeController({ transport });
    await controller.refresh();
    await controller.acceptRecording();
    expect(accept).toHaveBeenCalledWith({
      callId,
      expectedCallVersion: 5,
      expectedAuthorityRevision: 2,
      noticeVersion: "2026-07-16-recording-1",
      requestId: request(1),
    });
    expect(controller.getState().view).toMatchObject({
      remoteAccepted: true,
      nearbyAccepted: false,
    });
    expect(controller.getState().lastSuccess).toBe("accept");
  });

  it("refuses recording, stops media, and keeps the decision visible even after the lobby closes", async () => {
    const connection = makeConnection();
    const initial = lobbyView();
    const view = vi
      .fn<LobbyTransport["view"]>()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(null);
    const refuse = vi.fn<LobbyTransport["refuse"]>(async () => recording(initial, "REFUSED"));
    const media = makeMedia({
      connect: vi.fn(async ({ onChange }) => {
        onChange(connectedSnapshot);
        return connection;
      }),
    });
    const { controller } = makeController({
      transport: makeTransport({ view, refuse }),
      media,
    });
    await controller.refresh();
    await controller.join({ permission: true });
    await controller.refuseRecording();
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(connection.disconnect).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      lastSuccess: "refuse",
      leftLocally: false,
      media: { connection: "idle" },
    });
    expect(controller.getState().view).toMatchObject({
      canJoin: false,
      canLeave: false,
      canAccept: false,
      canRefuse: false,
      canHandoff: false,
    });
  });

  it("never commits handoff from a local flag, only from the server capability and result", async () => {
    const view = lobbyView({
      role: "nearby",
      status: "ADULT_LOBBY",
      canHandoff: true,
      canVerify: false,
    });
    const transport = makeTransport({ view: vi.fn(async () => view) });
    const { controller } = makeController({ transport });
    await controller.refresh();
    expect(await controller.confirmHandoff()).toBeNull();
    expect(transport.handoff).not.toHaveBeenCalled();
  });

  it("commits handoff from fresh server state, stops media, and preserves the committed outcome", async () => {
    const connection = makeConnection();
    const verified = lobbyView({
      role: "nearby",
      status: "ADULT_VERIFIED",
      canHandoff: true,
      canVerify: false,
      remoteAccepted: true,
      nearbyAccepted: true,
      canAccept: false,
      canRefuse: false,
    });
    const committed = recording(verified, "HANDOFF_CONFIRMED");
    const view = vi
      .fn<LobbyTransport["view"]>()
      .mockResolvedValueOnce(verified)
      .mockResolvedValueOnce(verified)
      .mockResolvedValueOnce(null);
    const handoff = vi.fn<LobbyTransport["handoff"]>(async () => committed);
    const media = makeMedia({
      connect: vi.fn(async ({ onChange }) => {
        onChange(connectedSnapshot);
        return connection;
      }),
    });
    const { controller } = makeController({
      transport: makeTransport({ view, handoff }),
      media,
    });
    await controller.refresh();
    await controller.join({ permission: true });
    await controller.confirmHandoff();
    expect(handoff).toHaveBeenCalledWith({
      callId,
      expectedCallVersion: 5,
      expectedAuthorityRevision: 2,
      requestId: request(1),
    });
    expect(connection.disconnect).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      lastSuccess: "handoff",
      media: { connection: "idle" },
      view: {
        status: "HANDOFF_CONFIRMED",
        canJoin: false,
        canLeave: false,
      },
    });
    await controller.refresh();
    expect(controller.getState()).toMatchObject({
      phase: "ready",
      view: { status: "HANDOFF_CONFIRMED" },
      media: { connection: "idle" },
    });
  });

  it("stops media and reads no further state after the adult account changes", async () => {
    const connection = makeConnection();
    const media = makeMedia({
      connect: vi.fn(async ({ onChange }) => {
        onChange(connectedSnapshot);
        return connection;
      }),
    });
    const { controller, transport } = makeController({ media });
    await controller.refresh();
    await controller.join({ permission: true });
    const reads = vi.mocked(transport.view).mock.calls.length;
    controller.accountChanged();
    expect(connection.disconnect).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      accountChanged: true,
      media: { connection: "idle" },
    });
    await controller.refresh();
    await controller.join({ permission: true });
    expect(vi.mocked(transport.view).mock.calls.length).toBe(reads);
    expect(transport.token).toHaveBeenCalledTimes(1);
  });

  it("does not request media while offline", async () => {
    const { controller, transport, media } = makeController();
    await controller.refresh();
    controller.setOnline(false);
    await controller.join({ permission: true });
    expect(transport.token).not.toHaveBeenCalled();
    expect(media.connect).not.toHaveBeenCalled();
  });
});

describe("adult lobby token requests", () => {
  it("validates the same-origin token response and never accepts extra shape", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        token: "synthetic-token",
        serverUrl: "wss://fixture.livekit.cloud",
        expiresAt: 2_000_000,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      requestLobbyToken(
        { callId, expectedCallVersion: 5, expectedAuthorityRevision: 2 },
        fetchMock as unknown as typeof fetch,
      ),
    ).resolves.toEqual({
      token: "synthetic-token",
      serverUrl: "wss://fixture.livekit.cloud",
      expiresAt: 2_000_000,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/livekit/token",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        body: JSON.stringify({
          callId,
          expectedCallVersion: 5,
          expectedAuthorityRevision: 2,
        }),
      }),
    );
  });

  it("maps redacted token failures without leaking a server detail", async () => {
    const cases: Array<[number, string, string]> = [
      [403, "media_authorization_denied", "denied"],
      [409, "media_authorization_conflict", "stale"],
      [429, "rate_limited", "rate_limited"],
      [503, "media_authorization_unavailable", "unavailable"],
    ];
    for (const [status, error, reason] of cases) {
      const fetchImpl = vi.fn(async () => Response.json({ error }, { status }));
      await expect(
        requestLobbyToken(
          { callId, expectedCallVersion: 5, expectedAuthorityRevision: 2 },
          fetchImpl as unknown as typeof fetch,
        ),
      ).rejects.toMatchObject({ reason });
    }
    const malformed = vi.fn(async () => new Response("not-json", { status: 200 }));
    await expect(
      requestLobbyToken(
        { callId, expectedCallVersion: 5, expectedAuthorityRevision: 2 },
        malformed as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({ reason: "unavailable" });
  });
});
