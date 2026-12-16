import { EventEmitter } from "node:events";
import { ConnectionState, RoomEvent, Track } from "livekit-client";
import { describe, expect, it, vi } from "vitest";
import { createLiveKitMediaAdapter } from "../app/app/calls/livekit";
import { LobbyController } from "../app/app/calls/lobby";
import type { AdultLobbyView, LobbyTransport } from "../app/app/calls/lobby";
import { CallServerFailure } from "../app/app/calls/model";

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function localTrack(source: Track.Source.Camera | Track.Source.Microphone) {
  const kind = source === Track.Source.Camera ? Track.Kind.Video : Track.Kind.Audio;
  const mediaStreamTrack = {
    kind,
    readyState: "live",
    stop() {
      this.readyState = "ended";
    },
  };
  return {
    source,
    kind,
    mediaStreamTrack,
    stop: vi.fn(() => mediaStreamTrack.stop()),
  };
}

type FixtureTrack = ReturnType<typeof localTrack>;

class Room extends EventEmitter {
  state = ConnectionState.Disconnected;
  trackPublications = new Map<Track.Source, { track: FixtureTrack }>();
  captures = new Map<FixtureTrack["mediaStreamTrack"], FixtureTrack>();
  createTrack = vi.fn(async ({ video }: MediaStreamConstraints) =>
    localTrack(video ? Track.Source.Camera : Track.Source.Microphone),
  );
  capture = async (constraints: MediaStreamConstraints) => {
    const track = await this.createTrack(constraints);
    this.captures.set(track.mediaStreamTrack, track);
    return { getTracks: () => [track.mediaStreamTrack] } as unknown as MediaStream;
  };
  localParticipant = {
    trackPublications: this.trackPublications,
    getTrackPublication: (source: Track.Source) => this.trackPublications.get(source),
    get isCameraEnabled() {
      return this.trackPublications.has(Track.Source.Camera);
    },
    get isMicrophoneEnabled() {
      return this.trackPublications.has(Track.Source.Microphone);
    },
    publishTrack: vi.fn(async (capture: FixtureTrack["mediaStreamTrack"], _options: unknown) =>
      this.publish(this.captures.get(capture)!),
    ),
    unpublishTrack: vi.fn(async (track: FixtureTrack) => {
      this.trackPublications.delete(track.source);
      this.emit(RoomEvent.LocalTrackUnpublished, { track });
    }),
  };
  publish(track: FixtureTrack) {
    const publication = { track };
    this.trackPublications.set(track.source, publication);
    this.emit(RoomEvent.LocalTrackPublished, publication);
  }
  async connect() {
    this.state = ConnectionState.Connected;
    this.emit(RoomEvent.ConnectionStateChanged, this.state);
  }
  async startAudio() {}
  disconnect = vi.fn(async () => {
    this.state = ConnectionState.Disconnected;
  });
}

const view: AdultLobbyView = {
  callId: "call_fixture",
  status: "ADULT_VERIFIED",
  version: 5,
  authorityRevision: 2,
  role: "nearby",
  noticeVersion: "notice-fixture",
  remotePresent: true,
  nearbyPresent: true,
  remoteAccepted: true,
  nearbyAccepted: true,
  canJoin: true,
  canVerify: false,
  canAccept: false,
  canRefuse: false,
  canHandoff: true,
  canLeave: true,
};

async function setup(join = true) {
  const room = new Room();
  const media = createLiveKitMediaAdapter(
    async () =>
      ({
        Room: class {
          constructor() {
            return room;
          }
        },
        ConnectionState,
        RoomEvent,
        Track,
      }) as unknown as typeof import("livekit-client"),
    room.capture,
  );
  const transport: LobbyTransport = {
    view: vi.fn(async () => view),
    token: vi.fn(async () => ({
      token: "fixture-token",
      serverUrl: "ws://127.0.0.1:9",
      expiresAt: 10_000,
    })),
    handoff: vi.fn(async () => {
      throw new CallServerFailure("denied");
    }),
    accept: vi.fn(),
    refuse: vi.fn(),
    verify: vi.fn(),
    leave: vi.fn(),
  };
  const controller = new LobbyController({ callId: view.callId, transport, media });
  await controller.refresh();
  if (join) await controller.join({ permission: true });
  return { controller, room, transport };
}

describe("browser lobby handoff media", () => {
  it("waits out late permission without publishing, then holds commit with signaling and no capture", async () => {
    const { controller, room, transport } = await setup();
    const microphone = room.trackPublications.get(Track.Source.Microphone)!.track;
    await controller.setCameraEnabled(false);
    const permission = deferred();
    const requested = deferred();
    const camera = localTrack(Track.Source.Camera);
    room.createTrack.mockImplementationOnce(async () => {
      requested.release();
      await permission.promise;
      return camera;
    });
    const enteredCommit = deferred();
    const commit = deferred();
    vi.mocked(transport.handoff).mockImplementationOnce(async () => {
      enteredCommit.release();
      await commit.promise;
      throw new CallServerFailure("denied");
    });
    const enabling = controller.setCameraEnabled(true);
    await requested.promise;
    const handoff = controller.confirmHandoff();
    expect(microphone.mediaStreamTrack.readyState).toBe("ended");
    expect(transport.handoff).not.toHaveBeenCalled();
    permission.release();
    await enteredCommit.promise;
    expect(camera.mediaStreamTrack.readyState).toBe("ended");
    expect(room.localParticipant.publishTrack).not.toHaveBeenCalledWith(camera.mediaStreamTrack, {
      source: Track.Source.Camera,
    });
    expect(room.trackPublications.size).toBe(0);
    expect(room.state).toBe(ConnectionState.Connected);
    expect(controller.getState().media).toMatchObject({
      cameraEnabled: false,
      microphoneEnabled: false,
      localVideo: null,
    });

    const late = localTrack(Track.Source.Camera);
    room.publish(late);
    expect(late.mediaStreamTrack.readyState).toBe("ended");
    await controller.setCameraEnabled(true);
    await controller.retryMedia();
    expect(room.disconnect).not.toHaveBeenCalled();
    commit.release();
    await Promise.all([handoff, enabling]);
    expect(controller.getState().commandFailure).toBe("denied");
    expect(controller.getState().media.cameraEnabled).toBe(false);

    await controller.setCameraEnabled(true);
    expect(controller.getState().media.cameraEnabled).toBe(true);
    expect(controller.getState().media.microphoneEnabled).toBe(false);
    controller.dispose();
  });

  it("stops an in-flight publication before waiting for its acknowledgement and unpublishes it", async () => {
    const { controller, room, transport } = await setup();
    await controller.setCameraEnabled(false);
    const publishing = deferred();
    const acknowledged = deferred();
    const camera = localTrack(Track.Source.Camera);
    room.createTrack.mockResolvedValueOnce(camera);
    room.localParticipant.publishTrack.mockImplementationOnce(async (capture) => {
      publishing.release();
      await acknowledged.promise;
      room.publish(room.captures.get(capture)!);
    });
    const enabling = controller.setCameraEnabled(true);
    await publishing.promise;
    const handoff = controller.confirmHandoff();
    expect(camera.mediaStreamTrack.readyState).toBe("ended");
    expect(transport.handoff).not.toHaveBeenCalled();
    acknowledged.release();
    await Promise.all([handoff, enabling]);
    expect(room.localParticipant.unpublishTrack).toHaveBeenCalledWith(camera);
    expect(room.trackPublications.size).toBe(0);
    expect(transport.handoff).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it("blocks commit and disconnects if either source fails to unpublish", async () => {
    const { controller, room, transport } = await setup();
    const tracks = [...room.trackPublications.values()].map(({ track }) => track);
    room.localParticipant.unpublishTrack.mockRejectedValueOnce(new Error("fixture failure"));
    await controller.confirmHandoff();
    expect(transport.handoff).not.toHaveBeenCalled();
    expect(controller.getState().commandFailure).toBe("media");
    expect(room.localParticipant.unpublishTrack).toHaveBeenCalledTimes(2);
    expect(tracks.map((track) => track.mediaStreamTrack.readyState)).toEqual(["ended", "ended"]);
    expect(room.disconnect).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it("keeps both sources off after a cancelled challenge and allows an explicitly silent retry", async () => {
    const { controller, room, transport } = await setup();
    vi.mocked(transport.handoff).mockRejectedValueOnce(new CallServerFailure("recent_auth"));
    await controller.confirmHandoff();
    expect(controller.getState().commandFailure).toBe("recent_auth");
    expect(room.trackPublications.size).toBe(0);
    expect(room.disconnect).not.toHaveBeenCalled();
    await controller.confirmHandoff();
    expect(transport.handoff).toHaveBeenCalledTimes(2);
    expect(room.createTrack).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("stops held capture on teardown and suppresses handoff", async () => {
    const { controller, room, transport } = await setup();
    await controller.setCameraEnabled(false);
    const requested = deferred();
    const permission = deferred();
    const camera = localTrack(Track.Source.Camera);
    room.createTrack.mockImplementationOnce(async () => {
      requested.release();
      await permission.promise;
      return camera;
    });
    const enabling = controller.setCameraEnabled(true);
    await requested.promise;
    const handoff = controller.confirmHandoff();
    controller.dispose();
    permission.release();
    await Promise.all([handoff, enabling]);
    expect(camera.mediaStreamTrack.readyState).toBe("ended");
    expect(transport.handoff).not.toHaveBeenCalled();
    expect(room.disconnect).toHaveBeenCalledOnce();
  });

  it("cannot dispatch during automatic lobby join", async () => {
    const { controller, room, transport } = await setup(false);
    const requested = deferred();
    const permission = deferred();
    room.createTrack.mockImplementationOnce(async () => {
      requested.release();
      await permission.promise;
      return localTrack(Track.Source.Camera);
    });
    const joining = controller.join({ permission: true });
    await requested.promise;
    await controller.confirmHandoff();
    expect(transport.handoff).not.toHaveBeenCalled();
    controller.dispose();
    permission.release();
    await joining;
    expect(room.localParticipant.publishTrack).not.toHaveBeenCalled();
    expect(room.disconnect).toHaveBeenCalledOnce();
  });
});
