import { ConnectionState, RoomEvent, Track } from "livekit-client";
import { describe, expect, it, vi } from "vitest";
import { createLiveKitMediaAdapter } from "../app/app/calls/livekit";
import { LobbyController } from "../app/app/calls/lobby";
import type { AdultLobbyView, LobbyTransport } from "../app/app/calls/lobby";
import { CallServerFailure } from "../app/app/calls/model";

const callId = "call_lobby_fixture";
const initialView: AdultLobbyView = {
  callId,
  status: "ADULT_LOBBY",
  version: 5,
  authorityRevision: 2,
  role: "remote",
  noticeVersion: null,
  remotePresent: true,
  nearbyPresent: true,
  remoteAccepted: false,
  nearbyAccepted: false,
  canJoin: true,
  canVerify: false,
  canAccept: false,
  canRefuse: false,
  canHandoff: false,
  canLeave: true,
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function hold(point: string) {
  const entered = deferred();
  const release = deferred();
  return {
    async pause() {
      entered.resolve();
      await release.promise;
    },
    async whilePending<T>(operation: Promise<void>, run: () => T | Promise<T>) {
      try {
        await Promise.race([
          entered.promise,
          operation.then(() => {
            throw new Error(`Operation settled before reaching ${point}`);
          }),
        ]);
        return await run();
      } finally {
        release.resolve();
        await operation;
      }
    },
  };
}

function track(sid: string, kind: Track.Kind) {
  return {
    sid,
    kind,
    attach: vi.fn(),
    detach: vi.fn(),
  };
}

type HoldPoint = "connect" | "camera" | "microphone" | "audio";
type LocalSource = Track.Source.Camera | Track.Source.Microphone;

function localTrack(sid: string, source: LocalSource) {
  const kind = source === Track.Source.Camera ? Track.Kind.Video : Track.Kind.Audio;
  const mediaStreamTrack = {
    kind,
    readyState: "live",
    stop: vi.fn(() => {
      mediaStreamTrack.readyState = "ended";
    }),
  };
  return {
    ...track(sid, kind),
    source,
    mediaStreamTrack,
    stop: vi.fn(() => mediaStreamTrack.stop()),
  };
}

function fakeRoom(id: string, holds: Partial<Record<HoldPoint, ReturnType<typeof hold>>> = {}) {
  const listeners = new Map<RoomEvent, (...args: unknown[]) => void>();
  const emit = (event: RoomEvent, ...args: unknown[]) => listeners.get(event)?.(...args);
  const remoteVideo = track(`${id}-remote-video`, Track.Kind.Video);
  const remoteAudio = track(`${id}-remote-audio`, Track.Kind.Audio);
  type LocalTrack = ReturnType<typeof localTrack>;
  const captures = new Map<LocalTrack["mediaStreamTrack"], LocalTrack>();
  const publications = new Map<LocalSource, { track: LocalTrack }>();
  let connected = false;
  const capture = vi.fn(({ video }: MediaStreamConstraints) => {
    const source = video ? Track.Source.Camera : Track.Source.Microphone;
    const local = localTrack(`${id}-${source}-${captures.size + 1}`, source);
    captures.set(local.mediaStreamTrack, local);
    return { getTracks: () => [local.mediaStreamTrack] } as unknown as MediaStream;
  });

  const room = {
    on: vi.fn((event: RoomEvent, listener: (...args: unknown[]) => void) => {
      listeners.set(event, listener);
    }),
    removeAllListeners: vi.fn(() => listeners.clear()),
    connect: vi.fn(async () => {
      await holds.connect?.pause();
      connected = true;
      emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connected);
      emit(RoomEvent.TrackSubscribed, remoteVideo);
      emit(RoomEvent.TrackSubscribed, remoteAudio);
    }),
    disconnect: vi.fn(async () => {
      connected = false;
    }),
    startAudio: vi.fn(async () => holds.audio?.pause()),
    localParticipant: {
      trackPublications: publications,
      getTrackPublication: (source: LocalSource) => publications.get(source),
      get isCameraEnabled() {
        return publications.has(Track.Source.Camera);
      },
      get isMicrophoneEnabled() {
        return publications.has(Track.Source.Microphone);
      },
      publishTrack: vi.fn(
        async (raw: LocalTrack["mediaStreamTrack"], { source }: { source: LocalSource }) => {
          const local = captures.get(raw);
          if (!local || local.source !== source) throw new Error("Unexpected captured track");
          await holds[source]?.pause();
          const publication = { track: local };
          publications.set(source, publication);
          emit(RoomEvent.LocalTrackPublished, publication);
          return publication;
        },
      ),
      unpublishTrack: vi.fn(async (local: LocalTrack) => {
        publications.delete(local.source);
        emit(RoomEvent.LocalTrackUnpublished, { track: local });
      }),
    },
  };
  return { room, capture, captures, remoteVideo, remoteAudio, connected: () => connected };
}

type Sdk = typeof import("livekit-client");
function fixture(rooms: ReturnType<typeof fakeRoom>[], sdkLoaded?: ReturnType<typeof hold>) {
  let currentView = initialView;
  let activeRoom: ReturnType<typeof fakeRoom> | undefined;
  const createRoom = vi.fn(function () {
    const next = rooms.shift();
    if (!next) throw new Error("No test room available");
    activeRoom = next;
    return next.room;
  });
  const loadSdk = vi.fn(async () => {
    await sdkLoaded?.pause();
    return { Room: createRoom, RoomEvent, ConnectionState, Track } as unknown as Sdk;
  });
  const token = vi.fn<LobbyTransport["token"]>(async ({ expectedAuthorityRevision }) => ({
    token: `synthetic-lobby-token-${expectedAuthorityRevision}`,
    serverUrl: "wss://fixture.invalid",
    expiresAt: 60_000,
  }));
  const transport: LobbyTransport = {
    view: async () => currentView,
    leave: async () => {
      currentView = { ...currentView, status: "CANCELLED", version: 6, canJoin: false };
      return currentView;
    },
    token,
    verify: vi.fn(),
    accept: vi.fn(),
    refuse: vi.fn(),
    handoff: vi.fn(),
  };
  const controller = new LobbyController({
    callId,
    transport,
    media: createLiveKitMediaAdapter(loadSdk, async (constraints) => {
      if (!activeRoom) throw new Error("Capture requested before creating a room");
      return activeRoom.capture(constraints);
    }),
    uuid: () => "00000000-0000-4000-8000-000000000001",
  });
  const video = {} as HTMLVideoElement;
  const audio = {} as HTMLAudioElement;
  let lastMedia = controller.getState().media;
  controller.subscribe(() => {
    const media = controller.getState().media;
    if (media.localVideo !== lastMedia.localVideo) media.localVideo?.attach(video);
    if (media.remoteVideo !== lastMedia.remoteVideo) media.remoteVideo?.attach(video);
    if (media.remoteAudio !== lastMedia.remoteAudio) media.remoteAudio?.attach(audio);
    lastMedia = media;
  });
  return {
    controller,
    createRoom,
    loadSdk,
    token,
    video,
    audio,
    async changeAuthority() {
      currentView = { ...currentView, version: 6, authorityRevision: 3 };
      await controller.refresh();
    },
  };
}

describe("web lobby cancellation with the LiveKit adapter", () => {
  it("does not construct or connect a room after a pending SDK load is cancelled", async () => {
    const sdkLoaded = hold("SDK load");
    const { controller, createRoom } = fixture([], sdkLoaded);
    await controller.refresh();
    await sdkLoaded.whilePending(controller.join({ permission: true }), () => controller.dispose());
    expect(createRoom).not.toHaveBeenCalled();
  });

  it.each(["denied", "session"] as const)(
    "keeps media idle on token failure %s",
    async (reason) => {
      const { controller, loadSdk, token } = fixture([]);
      token.mockRejectedValueOnce(new CallServerFailure(reason));
      await controller.refresh();
      await controller.join({ permission: true });

      expect(token).toHaveBeenCalledTimes(1);
      expect(token).toHaveBeenCalledWith({
        callId,
        expectedCallVersion: 5,
        expectedAuthorityRevision: 2,
      });
      expect(loadSdk).not.toHaveBeenCalled();
      expect(controller.getState()).toMatchObject({
        joining: false,
        mediaFailure: reason,
        media: { connection: "idle", cameraEnabled: false, microphoneEnabled: false },
      });
      controller.dispose();
    },
  );

  const cases = (["leave", "dispose", "authority"] as const).flatMap((reason) =>
    (["connect", "camera", "microphone"] as const).map((point) => ({ reason, point })),
  );

  it.each(cases)("stops $point in flight on $reason", async ({ reason, point }) => {
    const pending = hold(point);
    const sdk = fakeRoom("original", { [point]: pending });
    const { controller, changeAuthority, video, audio } = fixture([sdk]);
    await controller.refresh();
    const { room, remoteVideo, remoteAudio } = sdk;
    const { captureCalls, publishCalls, tracks, attaches } = await pending.whilePending(
      controller.join({ permission: true }),
      async () => {
        const {
          localVideo,
          remoteVideo: oldVideo,
          remoteAudio: oldAudio,
        } = controller.getState().media;
        const captureCalls = sdk.capture.mock.calls.length;
        const publishCalls = room.localParticipant.publishTrack.mock.calls.length;
        const tracks = [remoteVideo, remoteAudio, ...sdk.captures.values()];
        const attaches = tracks.map((item) => item.attach.mock.calls.length);
        if (point !== "connect") {
          expect(oldVideo).toBeTruthy();
          expect(oldAudio).toBeTruthy();
          expect(remoteVideo.attach).toHaveBeenCalledWith(video);
          expect(remoteAudio.attach).toHaveBeenCalledWith(audio);
        }

        switch (reason) {
          case "leave":
            expect(await controller.leave()).toMatchObject({ status: "CANCELLED" });
            break;
          case "dispose":
            controller.dispose();
            break;
          case "authority":
            await changeAuthority();
            expect(controller.getState().view?.authorityRevision).toBe(3);
            break;
        }
        expect(room.disconnect).toHaveBeenCalledTimes(1);
        for (const local of sdk.captures.values()) {
          expect(local.mediaStreamTrack.readyState).toBe("ended");
        }
        localVideo?.attach(video);
        oldVideo?.attach(video);
        oldAudio?.attach(audio);
        return { captureCalls, publishCalls, tracks, attaches };
      },
    );

    expect(sdk.capture).toHaveBeenCalledTimes(captureCalls);
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(publishCalls);
    expect(room.startAudio).not.toHaveBeenCalled();
    expect(tracks.map((item) => item.attach.mock.calls.length)).toEqual(attaches);
    expect(sdk.connected()).toBe(false);
    if (point !== "connect") {
      expect(remoteVideo.detach).toHaveBeenCalledWith(video);
      expect(remoteAudio.detach).toHaveBeenCalledWith(audio);
      const latePublication = room.localParticipant.publishTrack.mock.results.at(-1)?.value;
      expect((await latePublication)?.track.stop).toHaveBeenCalled();
    }
    expect(controller.getState()).toMatchObject({
      joining: false,
      media: { connection: "idle", cameraEnabled: false, microphoneEnabled: false },
    });
  });

  it("keeps a newer successful attempt connected when the cancelled connect settles", async () => {
    const pending = hold("original room connect");
    const old = fakeRoom("original", { connect: pending });
    const replacement = fakeRoom("replacement");
    const { controller, changeAuthority, token } = fixture([old, replacement]);
    await controller.refresh();
    const replacementMedia = await pending.whilePending(
      controller.join({ permission: true }),
      async () => {
        await changeAuthority();
        await controller.join({ permission: true });
        expect(token).toHaveBeenNthCalledWith(2, {
          callId,
          expectedCallVersion: 6,
          expectedAuthorityRevision: 3,
        });
        expect(replacement.room.startAudio).toHaveBeenCalledTimes(1);
        return controller.getState().media;
      },
    );

    expect(old.connected()).toBe(false);
    expect(old.capture).not.toHaveBeenCalled();
    expect(old.room.localParticipant.publishTrack).not.toHaveBeenCalled();
    expect(old.room.startAudio).not.toHaveBeenCalled();
    expect(old.remoteVideo.attach).not.toHaveBeenCalled();
    expect(old.remoteAudio.attach).not.toHaveBeenCalled();
    expect(replacement.connected()).toBe(true);
    expect(replacement.room.disconnect).not.toHaveBeenCalled();
    expect(controller.getState().media).toBe(replacementMedia);
    controller.dispose();
  });

  it("discards a pending camera control result after a replacement attempt connects", async () => {
    const holds: Partial<Record<HoldPoint, ReturnType<typeof hold>>> = {};
    const old = fakeRoom("original", holds);
    const replacement = fakeRoom("replacement");
    const { controller, changeAuthority } = fixture([old, replacement]);
    await controller.refresh();
    await controller.join({ permission: true });
    await controller.setCameraEnabled(false);
    expect(controller.getState().media).toMatchObject({
      connection: "connected",
      cameraEnabled: false,
    });
    const pending = hold("replacement of the original camera publication");
    holds.camera = pending;
    const replacementMedia = await pending.whilePending(
      controller.setCameraEnabled(true),
      async () => {
        await changeAuthority();
        await controller.join({ permission: true });
        await controller.setCameraEnabled(false);
        const media = controller.getState().media;
        expect(media).toMatchObject({ connection: "connected", cameraEnabled: false });
        return media;
      },
    );
    const latePublication = old.room.localParticipant.publishTrack.mock.results.at(-1)?.value;
    expect((await latePublication)?.track.stop).toHaveBeenCalled();
    expect(replacement.room.disconnect).not.toHaveBeenCalled();
    expect(controller.getState().media).toBe(replacementMedia);
    controller.dispose();
  });

  it("detaches already-playing media and discards an unfinished playback start on leave", async () => {
    const pending = hold("remote audio playback start");
    const sdk = fakeRoom("original", { audio: pending });
    const { controller, audio } = fixture([sdk]);
    await controller.refresh();
    await pending.whilePending(controller.join({ permission: true }), async () => {
      expect(sdk.remoteAudio.attach).toHaveBeenCalledWith(audio);
      const { trackPublications } = sdk.room.localParticipant;
      const camera = trackPublications.get(Track.Source.Camera)?.track;
      const microphone = trackPublications.get(Track.Source.Microphone)?.track;
      expect(await controller.leave()).toMatchObject({ status: "CANCELLED" });
      expect(sdk.remoteAudio.detach).toHaveBeenCalledWith(audio);
      expect(camera?.stop).toHaveBeenCalled();
      expect(microphone?.stop).toHaveBeenCalled();
    });
    expect(sdk.room.startAudio).toHaveBeenCalledTimes(1);
    expect(controller.getState().media.connection).toBe("idle");
  });
});
