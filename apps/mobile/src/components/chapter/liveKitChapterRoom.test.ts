import { ConnectionState, RoomEvent, Track, type LocalAudioTrack, type Room } from "livekit-client";
import { describe, expect, it, vi } from "vitest";
import type { CallId } from "../../lib/foregroundCalls";
import { createLiveKitChapterRoom } from "./liveKitChapterRoom";

type Listener = (...args: unknown[]) => void;

function fakeRoom() {
  const listeners = new Map<string, Listener>();
  const localParticipant: { sid?: string } = { sid: "PA_local_adult" };
  let room: {
    on: (event: string, listener: Listener) => unknown;
    connect: (...args: unknown[]) => Promise<void>;
    disconnect: () => Promise<void>;
    removeAllListeners: () => void;
    localParticipant: { sid?: string };
  };
  const connect = vi.fn(async (..._args: unknown[]): Promise<void> => undefined);
  const disconnect = vi.fn(async () => undefined);
  const removeAllListeners = vi.fn(() => {
    listeners.clear();
  });
  const on = vi.fn((event: string, listener: Listener) => {
    listeners.set(event, listener);
    return room;
  });
  room = { on, connect, disconnect, removeAllListeners, localParticipant };
  return {
    room: room as unknown as Room,
    listeners,
    localParticipant,
    connect,
    disconnect,
    removeAllListeners,
  };
}

const callId = "call_chapter_1" as CallId;

function input(
  overrides: {
    signal?: AbortSignal;
    onConnection?: (connection: string) => void;
    autoSubscribe?: false;
  } = {},
) {
  return {
    callId,
    serverUrl: "wss://livekit.example.test",
    token: "livekit-join-token",
    role: "remote" as const,
    autoSubscribe: false as const,
    signal: overrides.signal ?? new AbortController().signal,
    onConnection: vi.fn(),
    ...overrides,
  };
}

describe("native chapter room adapter", () => {
  it("holds capture for exact provider permissions and stops a late SDK track without publishing it", async () => {
    const fake = fakeRoom();
    const nativeTrack = { stop: vi.fn() };
    const publishTrack = vi.fn();
    const permission = {
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canPublishSources: [] as ReturnType<typeof Track.sourceToProto>[],
    };
    Object.assign(fake.room, {
      state: ConnectionState.Connected,
      remoteParticipants: new Map([
        ["peer", { identity: `chapter-child-${"a".repeat(40)}`, sid: "PA_child_side" }],
      ]),
    });
    Object.assign(fake.localParticipant, { permissions: permission, publishTrack });
    let resolveCapture!: (track: LocalAudioTrack) => void;
    let captureStarted!: () => void;
    const started = new Promise<void>((done) => {
      captureStarted = done;
    });
    const permissionsGranted = vi.fn(async () => true);
    const device = {
      permissionsGranted,
      startAudio: vi.fn(async () => undefined),
      stopAudio: vi.fn(async () => undefined),
      createAudio: vi.fn(() => {
        captureStarted();
        return new Promise<LocalAudioTrack>((done) => {
          resolveCapture = done;
        });
      }),
    };
    const onMediaBoundaryChanged = vi.fn();
    const handle = await createLiveKitChapterRoom(() => fake.room, device).connect({
      ...input(),
      onMediaBoundaryChanged,
    });

    handle.media?.setAuthority(() => true);
    expect(permissionsGranted).not.toHaveBeenCalled();
    permission.canPublishSources = [
      Track.sourceToProto(Track.Source.Camera),
      Track.sourceToProto(Track.Source.Microphone),
    ];
    fake.listeners.get(RoomEvent.ParticipantPermissionsChanged)?.(null, fake.localParticipant);
    expect(onMediaBoundaryChanged).toHaveBeenCalledWith(true);
    expect(permissionsGranted).not.toHaveBeenCalled();
    handle.media?.setAuthority(() => true);
    await started;

    fake.listeners.get(RoomEvent.ConnectionStateChanged)?.(ConnectionState.Reconnecting);
    resolveCapture(nativeTrack as unknown as LocalAudioTrack);
    await Promise.resolve();
    expect(nativeTrack.stop).toHaveBeenCalledTimes(1);
    expect(publishTrack).not.toHaveBeenCalled();
    expect(device.stopAudio).toHaveBeenCalledTimes(1);
    await handle.stop();
  });

  it("connects to the exact room with subscription disabled", async () => {
    const fake = fakeRoom();
    const transport = createLiveKitChapterRoom(() => fake.room);
    const onConnection = vi.fn();

    const handle = await transport.connect(input({ onConnection }));

    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.connect).toHaveBeenCalledWith("wss://livekit.example.test", "livekit-join-token", {
      autoSubscribe: false,
    });
    expect(onConnection).not.toHaveBeenCalled();
    expect(typeof handle.stop).toBe("function");
    expect(handle.localParticipantSid).toBe("PA_local_adult");
  });

  it("requires the connected SDK local participant SID", async () => {
    for (const sid of [
      undefined,
      "",
      "not a sid",
      "AB_not_a_participant_sid",
      "PA_",
      "x".repeat(257),
    ]) {
      const fake = fakeRoom();
      fake.localParticipant.sid = sid;
      const transport = createLiveKitChapterRoom(() => fake.room);

      await expect(transport.connect(input())).rejects.toMatchObject({
        code: "identity_unavailable",
      });
      expect(fake.disconnect).toHaveBeenCalledTimes(1);
      expect(fake.removeAllListeners).toHaveBeenCalledTimes(1);
    }
  });

  it("maps connection events and never requests capture", async () => {
    const fake = fakeRoom();
    const transport = createLiveKitChapterRoom(() => fake.room);
    const onConnection = vi.fn();

    await transport.connect(input({ onConnection }));
    const stateChanged = fake.listeners.get(RoomEvent.ConnectionStateChanged);
    expect(stateChanged).toBeTypeOf("function");
    stateChanged?.(ConnectionState.Connected);
    expect(onConnection).toHaveBeenLastCalledWith("connected");
    stateChanged?.(ConnectionState.Reconnecting);
    expect(onConnection).toHaveBeenLastCalledWith("reconnecting");
    stateChanged?.(ConnectionState.SignalReconnecting);
    expect(onConnection).toHaveBeenLastCalledWith("reconnecting");
    stateChanged?.(ConnectionState.Disconnected);
    expect(onConnection).toHaveBeenLastCalledWith("disconnected");

    // The adapter's only room interactions are event wiring, connect and disconnect.
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.disconnect).not.toHaveBeenCalled();
  });

  it("disconnects and detaches listeners exactly once on stop", async () => {
    const fake = fakeRoom();
    const transport = createLiveKitChapterRoom(() => fake.room);
    const handle = await transport.connect(input());

    await handle.stop();
    expect(fake.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(fake.listeners.size).toBe(0);

    await handle.stop();
    expect(fake.disconnect).toHaveBeenCalledTimes(1);
  });

  it("does not connect when the signal is already aborted", async () => {
    const fake = fakeRoom();
    const transport = createLiveKitChapterRoom(() => fake.room);
    const controller = new AbortController();
    controller.abort();

    await expect(transport.connect(input({ signal: controller.signal }))).rejects.toMatchObject({
      code: "aborted",
    });
    expect(fake.connect).not.toHaveBeenCalled();
    expect(fake.disconnect).toHaveBeenCalledTimes(1);
  });

  it("stops a pending connection when the coordinator aborts", async () => {
    const fake = fakeRoom();
    let failConnect!: (error: Error) => void;
    fake.connect.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          failConnect = reject;
        }),
    );
    fake.disconnect.mockImplementationOnce(async () => {
      failConnect(new Error("disconnected"));
    });
    const transport = createLiveKitChapterRoom(() => fake.room);
    const controller = new AbortController();

    const pending = transport.connect(input({ signal: controller.signal }));
    await Promise.resolve();
    expect(fake.connect).toHaveBeenCalledTimes(1);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(fake.disconnect).toHaveBeenCalledTimes(2);
  });

  it("disconnects a cancelled SDK connect that settles later", async () => {
    const fake = fakeRoom();
    let settleConnect!: () => void;
    fake.connect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settleConnect = resolve;
        }),
    );
    const transport = createLiveKitChapterRoom(() => fake.room);
    const controller = new AbortController();

    const pending = transport.connect(input({ signal: controller.signal }));
    await Promise.resolve();
    controller.abort();
    settleConnect();

    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(fake.disconnect).toHaveBeenCalledTimes(2);
    expect(fake.removeAllListeners).toHaveBeenCalledTimes(1);
  });

  it("rejects a request that asks for subscription", async () => {
    const fake = fakeRoom();
    const transport = createLiveKitChapterRoom(() => fake.room);

    await expect(
      transport.connect({
        ...input(),
        autoSubscribe: true as unknown as false,
      }),
    ).rejects.toMatchObject({ code: "capture_requested" });
    expect(fake.connect).not.toHaveBeenCalled();
  });
});
