import type {
  LobbyMediaAdapter,
  LobbyMediaConnection,
  LobbyMediaSnapshot,
  LobbyTrack,
} from "./lobby";
import { initialMediaSnapshot } from "./lobby";
import { initialChapterMediaSnapshot } from "./chapter";
import type { ChapterMediaSnapshot, ChapterRoom, ConnectChapterRoom } from "./chapter";
import { CallServerFailure } from "./model";

/**
 * Browser adapter around the installed LiveKit client. Domain code sees only the small media
 * contract in `lobby.ts`: no room name, token, provider identity or raw track is rendered.
 *
 * Media is enabled only after the adult explicitly joins. A failed grant tears the room down so a
 * denied camera or microphone can never keep an audio session alive behind a failure message.
 */

type LiveKitSdk = typeof import("livekit-client");
type LobbySource = "camera" | "microphone";
const lobbyAudioConstraints = {
  deviceId: { ideal: "default" },
  autoGainControl: true,
  echoCancellation: true,
  noiseSuppression: true,
  voiceIsolation: true,
} satisfies MediaTrackConstraints & { voiceIsolation: boolean };
const lobbyCaptureConstraints: Record<LobbySource, MediaStreamConstraints> = {
  camera: { video: { deviceId: { ideal: "default" }, width: 1280, height: 720, frameRate: 30 } },
  microphone: { audio: lobbyAudioConstraints },
};
type MediaTrack = {
  sid?: string;
  attach(element: HTMLMediaElement): HTMLMediaElement;
  detach(element: HTMLMediaElement): HTMLMediaElement;
};

function connectionState(
  sdk: LiveKitSdk,
  state: import("livekit-client").ConnectionState,
): LobbyMediaSnapshot["connection"] {
  switch (state) {
    case sdk.ConnectionState.Connecting:
      return "connecting";
    case sdk.ConnectionState.Connected:
      return "connected";
    case sdk.ConnectionState.Reconnecting:
    case sdk.ConnectionState.SignalReconnecting:
      return "reconnecting";
    default:
      return "disconnected";
  }
}

export function createLiveKitMediaAdapter(
  loadSdk: () => Promise<LiveKitSdk> = () => import("livekit-client"),
  capture = (constraints: MediaStreamConstraints) =>
    navigator.mediaDevices.getUserMedia(constraints),
): LobbyMediaAdapter {
  return {
    async connect({ token, serverUrl, signal, onChange }): Promise<LobbyMediaConnection> {
      signal.throwIfAborted();
      const sdk = await loadSdk();
      signal.throwIfAborted();
      let pausing = false;
      const room = new sdk.Room({ adaptiveStream: true, dynacast: true });
      const participant = room.localParticipant;
      let snapshot = initialMediaSnapshot();
      let closed = false;
      let disconnecting: Promise<void> | undefined;
      const attachments = new Set<() => void>();
      const localTracks = new Set<import("livekit-client").LocalTrack>();
      const publishingTracks = new Set<MediaStreamTrack>();
      const pendingMedia = new Map<LobbySource, Promise<void>>();
      const blockedSources = new Set<LobbySource>();
      const retire = (track: import("livekit-client").LocalTrack) => {
        track.stop();
      };

      function wrapTrack(track: MediaTrack, kind: LobbyTrack["kind"]): LobbyTrack {
        const attached = new Map<HTMLMediaElement, () => void>();
        return {
          sid: track.sid ?? (kind === "video" ? "local-video" : "remote-audio"),
          kind,
          attach(element) {
            if (closed || attached.has(element)) return;
            track.attach(element);
            element.autoplay = true;
            if (kind === "video") (element as HTMLVideoElement).playsInline = true;
            const detach = () => {
              attachments.delete(detach);
              attached.delete(element);
              track.detach(element);
            };
            attached.set(element, detach);
            attachments.add(detach);
          },
          detach(element) {
            attached.get(element)?.();
          },
        };
      }

      const disconnect = async () => {
        if (closed) return disconnecting;
        closed = true;
        signal.removeEventListener("abort", onAbort);
        try {
          for (const detach of attachments) detach();
          for (const track of publishingTracks) track.stop();
          for (const track of localTracks) retire(track);
        } finally {
          localTracks.clear();
          disconnecting = Promise.allSettled([room.disconnect(), ...pendingMedia.values()]).then(
            ([result]) => {
              room.removeAllListeners();
              if (result.status === "rejected") throw result.reason;
            },
          );
        }
        return disconnecting;
      };
      const onAbort = () => {
        void disconnect().catch(() => undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const emit = (partial: Partial<LobbyMediaSnapshot>) => {
        if (closed) return;
        snapshot = { ...snapshot, ...partial };
        onChange(snapshot);
      };

      const clearRemote = () => {
        emit({ remoteVideo: null, remoteAudio: null });
      };

      room.on(sdk.RoomEvent.TrackSubscribed, (track) => {
        if (closed) return;
        if (track.kind === sdk.Track.Kind.Video) {
          emit({ remoteVideo: wrapTrack(track, "video") });
        } else if (track.kind === sdk.Track.Kind.Audio) {
          emit({ remoteAudio: wrapTrack(track, "audio") });
        }
      });
      room.on(sdk.RoomEvent.TrackUnsubscribed, (track) => {
        if (closed) return;
        if (track.kind === sdk.Track.Kind.Video) emit({ remoteVideo: null });
        if (track.kind === sdk.Track.Kind.Audio) emit({ remoteAudio: null });
      });
      room.on(sdk.RoomEvent.LocalTrackPublished, (publication) => {
        const track = publication.track;
        if (!track) return;
        const source = track.source === sdk.Track.Source.Camera ? "camera" : "microphone";
        if (closed || blockedSources.has(source) || track.mediaStreamTrack.readyState === "ended") {
          retire(track);
          return;
        }
        localTracks.add(track);
        if (track.kind === sdk.Track.Kind.Video) {
          emit({ localVideo: wrapTrack(track, "video") });
        }
      });
      room.on(sdk.RoomEvent.LocalTrackUnpublished, (publication) => {
        if (publication.track) localTracks.delete(publication.track);
        if (publication.track?.kind === sdk.Track.Kind.Video) emit({ localVideo: null });
      });
      room.on(sdk.RoomEvent.ParticipantDisconnected, () => {
        clearRemote();
      });
      room.on(sdk.RoomEvent.ConnectionStateChanged, (state) => {
        const connection = connectionState(sdk, state);
        emit({ connection });
        if (connection === "disconnected") clearRemote();
      });
      room.on(sdk.RoomEvent.Disconnected, () => {
        emit({ ...initialMediaSnapshot(), connection: "disconnected" });
      });

      const publishState = () => {
        const cameraEnabled = !blockedSources.has("camera") && participant.isCameraEnabled;
        emit({
          cameraEnabled,
          microphoneEnabled: !blockedSources.has("microphone") && participant.isMicrophoneEnabled,
          ...(cameraEnabled ? {} : { localVideo: null }),
        });
      };

      const changeMedia = async (kind: LobbySource, enabled: boolean) => {
        if (closed || pausing) return;
        const source = kind === "camera" ? sdk.Track.Source.Camera : sdk.Track.Source.Microphone;
        const current = participant.getTrackPublication(source)?.track;
        if (current && (!enabled || current.mediaStreamTrack.readyState === "ended")) {
          retire(current);
          await participant.unpublishTrack(current);
          localTracks.delete(current);
        } else if (current) {
          return;
        }
        if (!enabled || closed || pausing) return;
        blockedSources.delete(kind);
        const tracks = (await capture(lobbyCaptureConstraints[kind])).getTracks();
        const pending = new Set(tracks);
        // Publishing raw tracks makes them user-provided to LiveKit, so its reconnect and
        // mobile visibility recovery cannot reacquire a camera or mic after we stop it.
        try {
          for (const track of tracks) {
            // A permission prompt can finish after handoff or disconnect.
            if (closed || blockedSources.has(kind)) break;
            publishingTracks.add(track);
            try {
              await participant.publishTrack(track, { source });
              pending.delete(track);
            } finally {
              publishingTracks.delete(track);
            }
          }
        } finally {
          for (const track of pending) track.stop();
        }
      };

      const setMediaEnabled = async (kind: LobbySource, enabled: boolean) => {
        if (closed || pausing) return;
        const previous = pendingMedia.get(kind);
        const pending = Promise.resolve().then(async () => {
          await previous?.catch(() => undefined);
          await changeMedia(kind, enabled);
        });
        pendingMedia.set(kind, pending);
        try {
          await pending;
        } finally {
          if (pendingMedia.get(kind) === pending) pendingMedia.delete(kind);
          publishState();
        }
      };

      const pauseForHandoff = async () => {
        if (closed || room.state !== sdk.ConnectionState.Connected) {
          throw new CallServerFailure("media");
        }
        pausing = true;
        blockedSources.add("camera");
        blockedSources.add("microphone");
        try {
          for (const track of publishingTracks) track.stop();
          for (const track of localTracks) retire(track);
          await Promise.allSettled(pendingMedia.values());
          const published = [...participant.trackPublications.values()];
          const removal = await Promise.allSettled(
            published.map(async ({ track }) => {
              if (!track) throw new CallServerFailure("media");
              retire(track);
              await participant.unpublishTrack(track);
              if (track.mediaStreamTrack.readyState !== "ended") {
                throw new CallServerFailure("media");
              }
              localTracks.delete(track);
            }),
          );
          if (
            removal.some((result) => result.status === "rejected") ||
            closed ||
            room.state !== sdk.ConnectionState.Connected ||
            participant.trackPublications.size
          ) {
            throw new CallServerFailure("media");
          }
        } finally {
          pausing = false;
          publishState();
        }
      };

      try {
        await room.connect(serverUrl, token, { autoSubscribe: true });
        if (signal.aborted) {
          // If the SDK still completes a cancelled connect, close that room again.
          await disconnect().catch(() => undefined);
          await room.disconnect().catch(() => undefined);
          signal.throwIfAborted();
        }
        await setMediaEnabled("camera", true);
        signal.throwIfAborted();
        await setMediaEnabled("microphone", true);
        signal.throwIfAborted();
        // The explicit join click is the gesture that lets the browser start remote audio. Failure
        // here does not grant any authority; the user can still see the connection and controls.
        await room.startAudio().catch(() => undefined);
        signal.throwIfAborted();
      } catch (error) {
        await disconnect().catch(() => undefined);
        throw error;
      }
      emit({ connection: "connected" });
      publishState();

      return {
        setMicrophoneEnabled: (enabled) => setMediaEnabled("microphone", enabled),
        setCameraEnabled: (enabled) => setMediaEnabled("camera", enabled),
        pauseForHandoff,
        disconnect,
      };
    },
  };
}

/**
 * ParticipantPermission.canPublishSources is the numeric protocol `TrackSource` enum (CAMERA=1,
 * MICROPHONE=2), while `Track.Source` is a string enum. The adapter checks both explicitly so an
 * empty source list or a broader publish grant can never turn on chapter capture.
 */
const permissionCameraSource = 1;
const permissionMicrophoneSource = 2;

type ChapterSdk = typeof import("livekit-client");
type ChapterRemotePublication = import("livekit-client").RemoteTrackPublication;

function chapterPublishPermission(room: import("livekit-client").Room) {
  const permission = room.localParticipant.permissions;
  const sources = Array.isArray(permission?.canPublishSources) ? permission.canPublishSources : [];
  return {
    canPublish:
      permission?.canPublish === true &&
      sources.includes(permissionCameraSource) &&
      sources.includes(permissionMicrophoneSource),
    canSubscribe: permission?.canSubscribe === true,
  };
}

function chapterConnectionState(
  sdk: ChapterSdk,
  state: import("livekit-client").ConnectionState,
): ChapterMediaSnapshot["connection"] {
  switch (state) {
    case sdk.ConnectionState.Connected:
      return "connected";
    case sdk.ConnectionState.Reconnecting:
    case sdk.ConnectionState.SignalReconnecting:
      return "reconnecting";
    default:
      return "disconnected";
  }
}

function chapterTrackSource(
  sdk: ChapterSdk,
  source: import("livekit-client").Track.Source | undefined,
) {
  return source === sdk.Track.Source.Camera || source === sdk.Track.Source.Microphone;
}

/**
 * The chapter connector keeps the join-only room alive across the recording transition. Until
 * `startMedia` is called with both server authorization and SDK permission, it has no track
 * handlers that capture, subscribe, attach or play anything. The recording surface reuses this
 * exact room rather than opening a second connection.
 */
export function createLiveKitChapterConnector(
  loadSdk: () => Promise<LiveKitSdk> = () => import("livekit-client"),
  now = Date.now,
): ConnectChapterRoom {
  let closing = Promise.resolve();

  return async ({ token, serverUrl, expiresAt }, signal, onDisconnected) => {
    signal.throwIfAborted();
    const sdk = await loadSdk();
    await closing;
    signal.throwIfAborted();
    if (expiresAt <= now()) throw new CallServerFailure("stale");
    const room = new sdk.Room({ reconnectPolicy: { nextRetryDelayInMs: () => null } });
    let closed = false;
    let connecting: Promise<void> | undefined;
    let mediaEnabled = false;
    let mediaStarting: Promise<void> | undefined;
    let mediaGeneration = 0;
    let snapshot = initialChapterMediaSnapshot();
    const listeners = new Set<() => void>();
    const attachments = new Set<() => void>();
    const localTracks = new Set<import("livekit-client").LocalTrack>();
    const subscribed = new Set<ChapterRemotePublication>();

    const emit = (partial: Partial<ChapterMediaSnapshot>) => {
      if (closed) return;
      snapshot = { ...snapshot, ...partial };
      for (const listener of [...listeners]) listener();
    };

    const wrapTrack = (track: MediaTrack, kind: LobbyTrack["kind"]): LobbyTrack => {
      const attached = new Map<HTMLMediaElement, () => void>();
      return {
        sid: track.sid ?? (kind === "video" ? "chapter-video" : "chapter-audio"),
        kind,
        attach(element) {
          if (closed || !mediaEnabled || attached.has(element)) return;
          track.attach(element);
          element.autoplay = true;
          if (kind === "video") (element as HTMLVideoElement).playsInline = true;
          const detach = () => {
            attachments.delete(detach);
            attached.delete(element);
            track.detach(element);
          };
          attached.set(element, detach);
          attachments.add(detach);
        },
        detach(element) {
          attached.get(element)?.();
        },
      };
    };

    const exactPeer = () => {
      const participants = [...room.remoteParticipants.values()];
      return participants.length === 1 ? participants[0] : null;
    };

    const clearRemote = () => emit({ remoteVideo: null, remoteAudio: null });

    const subscribePeer = () => {
      if (closed || !mediaEnabled) return;
      const peer = exactPeer();
      if (!peer) return;
      for (const publication of peer.trackPublications.values()) {
        if (!chapterTrackSource(sdk, publication.source)) continue;
        subscribed.add(publication);
        publication.setSubscribed(true);
      }
    };

    const stopMedia = async () => {
      mediaGeneration += 1;
      mediaEnabled = false;
      for (const detach of [...attachments]) detach();
      for (const publication of subscribed) {
        try {
          publication.setSubscribed(false);
        } catch {
          // A publication may already be gone with its participant.
        }
      }
      subscribed.clear();
      const participant = room.localParticipant;
      const disabling: Promise<unknown>[] = [];
      if (participant.isCameraEnabled) disabling.push(participant.setCameraEnabled(false));
      if (participant.isMicrophoneEnabled) disabling.push(participant.setMicrophoneEnabled(false));
      await Promise.allSettled(disabling);
      for (const track of localTracks) track.stop?.();
      localTracks.clear();
      emit({
        localVideo: null,
        remoteVideo: null,
        remoteAudio: null,
        cameraEnabled: false,
        microphoneEnabled: false,
      });
    };

    const startMedia = () => {
      if (closed) return Promise.reject(new CallServerFailure("stale"));
      if (mediaEnabled) return Promise.resolve();
      if (mediaStarting) return mediaStarting;
      const generation = ++mediaGeneration;
      const attempt = (async () => {
        try {
          if (snapshot.connection !== "connected") throw new CallServerFailure("stale");
          const permissions = chapterPublishPermission(room);
          if (!permissions.canPublish || !permissions.canSubscribe) {
            throw new CallServerFailure("denied");
          }
          if (room.remoteParticipants.size > 1) throw new CallServerFailure("conflict");
          mediaEnabled = true;
          try {
            const camera = await room.localParticipant.setCameraEnabled(true);
            if (closed || !mediaEnabled || generation !== mediaGeneration) {
              camera?.track?.stop?.();
              throw new CallServerFailure("stale");
            }
            const microphone = await room.localParticipant.setMicrophoneEnabled(true);
            if (closed || !mediaEnabled || generation !== mediaGeneration) {
              microphone?.track?.stop?.();
              throw new CallServerFailure("stale");
            }
          } catch (error) {
            throw error instanceof CallServerFailure ? error : new CallServerFailure("media");
          }
          subscribePeer();
          await room.startAudio().catch(() => undefined);
          if (closed || !mediaEnabled || generation !== mediaGeneration) {
            throw new CallServerFailure("stale");
          }
          emit({
            cameraEnabled: room.localParticipant.isCameraEnabled,
            microphoneEnabled: room.localParticipant.isMicrophoneEnabled,
          });
        } catch (error) {
          await stopMedia().catch(() => undefined);
          throw error instanceof CallServerFailure ? error : new CallServerFailure("media");
        } finally {
          if (generation === mediaGeneration) mediaStarting = undefined;
        }
      })();
      mediaStarting = attempt;
      return attempt;
    };

    const disconnect = () => {
      if (closed) return closing;
      closed = true;
      signal.removeEventListener("abort", disconnect);
      mediaGeneration += 1;
      mediaEnabled = false;
      for (const detach of [...attachments]) detach();
      for (const track of localTracks) track.stop?.();
      localTracks.clear();
      subscribed.clear();
      const pending = connecting;
      room.removeAllListeners();
      closing = (async () => {
        await room.disconnect().catch(() => undefined);
        if (pending) {
          await pending.catch(() => undefined);
          // A cancelled SDK connect can still settle successfully after the first disconnect.
          await room.disconnect().catch(() => undefined);
        }
      })();
      return closing;
    };

    const lost = () => {
      if (closed) return;
      void stopMedia();
      onDisconnected();
    };
    room
      .on(sdk.RoomEvent.TrackSubscribed, (track, publication, participant) => {
        if (closed || !mediaEnabled) return;
        const peer = exactPeer();
        if (!peer || participant.sid !== peer.sid) return;
        if (!chapterTrackSource(sdk, publication.source)) return;
        if (track.kind === sdk.Track.Kind.Video) {
          emit({ remoteVideo: wrapTrack(track, "video") });
        } else if (track.kind === sdk.Track.Kind.Audio) {
          emit({ remoteAudio: wrapTrack(track, "audio") });
        }
      })
      .on(sdk.RoomEvent.TrackUnsubscribed, (track, publication) => {
        if (closed) return;
        subscribed.delete(publication);
        if (publication.source === sdk.Track.Source.Camera) emit({ remoteVideo: null });
        if (publication.source === sdk.Track.Source.Microphone) emit({ remoteAudio: null });
      })
      .on(sdk.RoomEvent.TrackPublished, (publication, participant) => {
        if (closed || !mediaEnabled) return;
        const peer = exactPeer();
        if (!peer || participant.sid !== peer.sid) return;
        if (!chapterTrackSource(sdk, publication.source)) return;
        subscribed.add(publication);
        publication.setSubscribed(true);
      })
      .on(sdk.RoomEvent.LocalTrackPublished, (publication) => {
        const track = publication.track;
        if (!track) return;
        if (closed || !mediaEnabled) {
          track.stop?.();
          return;
        }
        localTracks.add(track);
        if (publication.source === sdk.Track.Source.Camera) {
          emit({ localVideo: wrapTrack(track, "video") });
        }
      })
      .on(sdk.RoomEvent.LocalTrackUnpublished, (publication) => {
        if (publication.track) localTracks.delete(publication.track);
        if (publication.source === sdk.Track.Source.Camera) emit({ localVideo: null });
      })
      .on(sdk.RoomEvent.ParticipantPermissionsChanged, () => {
        if (closed) return;
        const permissions = chapterPublishPermission(room);
        emit(permissions);
        if (mediaEnabled && (!permissions.canPublish || !permissions.canSubscribe)) {
          void stopMedia();
        }
      })
      .on(sdk.RoomEvent.ParticipantConnected, () => {
        if (closed) return;
        const count = room.remoteParticipants.size;
        emit({ remoteParticipants: count });
        if (count > 1) {
          void stopMedia();
          return;
        }
        if (count === 1) subscribePeer();
      })
      .on(sdk.RoomEvent.ParticipantDisconnected, () => {
        if (closed) return;
        const count = room.remoteParticipants.size;
        emit({ remoteParticipants: count });
        if (count === 0) {
          clearRemote();
          return;
        }
        if (count > 1) {
          void stopMedia();
          return;
        }
        subscribePeer();
      })
      .on(sdk.RoomEvent.ConnectionStateChanged, (state) => {
        if (closed) return;
        const connection = chapterConnectionState(sdk, state);
        emit({ connection });
        if (connection !== "connected") void stopMedia();
      })
      .on(sdk.RoomEvent.Disconnected, lost)
      .on(sdk.RoomEvent.Reconnecting, lost)
      .on(sdk.RoomEvent.SignalReconnecting, lost);
    signal.addEventListener("abort", () => void disconnect(), { once: true });
    try {
      connecting = room.connect(serverUrl, token, { autoSubscribe: false, maxRetries: 0 });
      await connecting;
      connecting = undefined;
      signal.throwIfAborted();
      if (room.remoteParticipants.size > 1) {
        disconnect();
        await closing;
        throw new CallServerFailure("conflict");
      }
      snapshot = {
        ...initialChapterMediaSnapshot(),
        connection: "connected",
        remoteParticipants: room.remoteParticipants.size,
        ...chapterPublishPermission(room),
      };
      return {
        participantSid: room.localParticipant.sid,
        getMedia: () => snapshot,
        subscribe(listener) {
          if (closed) return () => undefined;
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        startMedia,
        stopMedia,
        disconnect,
      };
    } catch (error) {
      disconnect();
      await closing;
      throw error;
    }
  };
}
