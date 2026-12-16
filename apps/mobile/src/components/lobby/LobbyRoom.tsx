import {
  AudioSession,
  LiveKitRoom,
  VideoTrack,
  useConnectionState,
  useLocalParticipant,
  useTracks,
} from "@livekit/react-native";
import {
  ConnectionState,
  ParticipantEvent,
  Track,
  TrackEvent,
  type LocalTrack,
  type LocalTrackPublication,
} from "livekit-client";
import { useContext, useEffect, useLayoutEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import type { AdultLobbyMediaGrant, LobbyConnection, LobbyTracks } from "../../lib/adultLobby";
import { useChildModeHandoffPending, useRegisterChildModeHandoffPause } from "../../lib/AuthRouter";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";
import { createLobbyHandoffMedia, type LobbyMediaSource } from "./lobbyHandoffMedia";

const trackSource = {
  camera: Track.Source.Camera,
  microphone: Track.Source.Microphone,
} as const;

type LobbyRoomProps = {
  grant: AdultLobbyMediaGrant;
  onConnected: () => void;
  onDisconnected: () => void;
  onConnection: (connection: LobbyConnection) => void;
  onTracks: (tracks: LobbyTracks) => void;
  onPermissionDenied: () => void;
  onMediaError: (message: string) => void;
};

function isPermissionDenied(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "NotAllowedError" || error.name === "PermissionDeniedError")
  );
}

/**
 * Thin native adapter around the installed LiveKit React Native SDK. The server-authorized grant is
 * rendered only while the coordinator still holds it; clearing the grant unmounts this room, which
 * disconnects the participant and releases the camera and microphone.
 */
export function LobbyRoom({
  grant,
  onConnected,
  onDisconnected,
  onConnection,
  onTracks,
  onPermissionDenied,
  onMediaError,
}: LobbyRoomProps) {
  useEffect(() => {
    void AudioSession.startAudioSession();
    return () => {
      void AudioSession.stopAudioSession();
    };
  }, []);

  return (
    <LiveKitRoom
      serverUrl={grant.serverUrl}
      token={grant.token}
      connect
      audio={false}
      video={false}
      onConnected={onConnected}
      onDisconnected={onDisconnected}
      onMediaDeviceFailure={(failure) => {
        if (failure === "PermissionDenied") onPermissionDenied();
        else onMediaError("StoryTime could not open this phone's camera and microphone.");
      }}
      onError={(error) => {
        if (isPermissionDenied(error)) onPermissionDenied();
        else onMediaError("StoryTime could not connect the unrecorded adult lobby. Try again.");
      }}
    >
      <LobbyStage
        onConnection={onConnection}
        onTracks={onTracks}
        onPermissionDenied={onPermissionDenied}
        onMediaError={onMediaError}
      />
    </LiveKitRoom>
  );
}

function LobbyStage({
  onConnection,
  onTracks,
  onPermissionDenied,
  onMediaError,
}: Pick<LobbyRoomProps, "onConnection" | "onTracks" | "onPermissionDenied" | "onMediaError">) {
  const palette = useContext(PaletteContext);
  const connection = useConnectionState();
  const tracks = useTracks([Track.Source.Camera]);
  const handoffPending = useChildModeHandoffPending();
  const registerPause = useRegisterChildModeHandoffPause();
  const mediaRef = useRef<ReturnType<typeof createLobbyHandoffMedia> | null>(null);
  const {
    localParticipant,
    isMicrophoneEnabled,
    isCameraEnabled,
    lastMicrophoneError,
    lastCameraError,
  } = useLocalParticipant();

  useLayoutEffect(() => {
    const ownedTracks = new Map<LobbyMediaSource, LocalTrack>();
    const stop = (source: LobbyMediaSource) => {
      // During a reconnect LiveKit can temporarily remove a track from its publication map.
      const owned = ownedTracks.get(source);
      const published = localParticipant.getTrackPublication(trackSource[source])?.track;
      owned?.stop();
      if (published !== owned) published?.stop();
    };
    const media = createLobbyHandoffMedia({
      stop,
      async enable(source, mayPublish) {
        const captured = await localParticipant.createTracks({
          [source === "camera" ? "video" : "audio"]: true,
        });
        try {
          for (const track of captured) {
            if (!mayPublish()) {
              track.stop();
              continue;
            }
            ownedTracks.set(source, track);
            track.on(TrackEvent.Restarted, () => {
              if (!mayPublish()) track.stop();
            });
            await localParticipant.publishTrack(track);
          }
        } catch (error) {
          for (const track of captured) track.stop();
          throw error;
        }
      },
      async disable(source) {
        stop(source);
        // The setter waits for LiveKit's pending republish before returning.
        const publication = await (source === "camera"
          ? localParticipant.setCameraEnabled(false)
          : localParticipant.setMicrophoneEnabled(false));
        if (publication?.track) await localParticipant.unpublishTrack(publication.track, true);
        if (localParticipant.getTrackPublication(trackSource[source])?.track) {
          throw new Error("The nearby lobby media could not be paused");
        }
        ownedTracks.delete(source);
      },
      onLateFailure: () =>
        onMediaError("StoryTime could not stop the adult lobby media. Try again."),
    });
    const guardPublication = (publication: LocalTrackPublication) => {
      const source =
        publication.source === Track.Source.Camera
          ? "camera"
          : publication.source === Track.Source.Microphone
            ? "microphone"
            : null;
      if (!source) return;
      if (publication.track !== ownedTracks.get(source)) publication.track?.stop();
      media.handlePublication(source);
    };
    localParticipant.on(ParticipantEvent.LocalTrackPublished, guardPublication);
    const unregister = registerPause(media.pause);
    mediaRef.current = media;
    return () => {
      unregister();
      media.dispose();
      localParticipant.off(ParticipantEvent.LocalTrackPublished, guardPublication);
      mediaRef.current = null;
    };
  }, [localParticipant, onMediaError, registerPause]);

  useLayoutEffect(() => {
    mediaRef.current?.setPending(handoffPending);
  }, [handoffPending, localParticipant, onMediaError, registerPause]);

  useEffect(() => {
    if (connection !== ConnectionState.Connected || handoffPending) return;
    void mediaRef.current?.start().catch((error: unknown) => {
      if (isPermissionDenied(error)) onPermissionDenied();
      else onMediaError("StoryTime could not open this phone's camera and microphone.");
    });
  }, [connection, handoffPending, onMediaError, onPermissionDenied]);

  useEffect(() => {
    const next: LobbyConnection =
      connection === ConnectionState.Connected
        ? "connected"
        : connection === ConnectionState.Reconnecting ||
            connection === ConnectionState.SignalReconnecting
          ? "reconnecting"
          : "connecting";
    onConnection(next);
  }, [connection, onConnection]);

  useEffect(() => {
    onTracks({ microphone: isMicrophoneEnabled, camera: isCameraEnabled });
  }, [isCameraEnabled, isMicrophoneEnabled, onTracks]);

  useEffect(() => {
    if (isPermissionDenied(lastMicrophoneError) || isPermissionDenied(lastCameraError)) {
      onPermissionDenied();
    }
  }, [lastCameraError, lastMicrophoneError, onPermissionDenied]);

  const setMedia = async (source: LobbyMediaSource, enabled: boolean) => {
    if (handoffPending || connection !== ConnectionState.Connected) return;
    try {
      await mediaRef.current?.setEnabled(source, enabled);
    } catch (error) {
      if (isPermissionDenied(error)) onPermissionDenied();
      else onMediaError(`StoryTime could not change the ${source}. Try again.`);
    }
  };
  const controlsDisabled = handoffPending || connection !== ConnectionState.Connected;

  return (
    <View style={styles.stage}>
      <View style={styles.tiles}>
        {tracks.length === 0 ? (
          <View style={[styles.tile, { backgroundColor: palette.surface }]}>
            <Text>Waiting for a camera…</Text>
          </View>
        ) : (
          tracks.slice(0, 2).map((track) => (
            <View
              key={`${track.participant.identity}:${track.source}`}
              style={[styles.tile, { backgroundColor: palette.surface }]}
            >
              <VideoTrack
                trackRef={track}
                style={styles.video}
                objectFit="cover"
                mirror={track.participant.isLocal}
              />
              <Text variant="label" style={styles.tileLabel}>
                {track.participant.isLocal ? "You" : "The other adult"}
              </Text>
            </View>
          ))
        )}
      </View>
      <View style={styles.controls}>
        <View style={styles.control}>
          <Button
            disabled={controlsDisabled}
            tone={isMicrophoneEnabled ? "primary" : "secondary"}
            accessibilityState={{ selected: isMicrophoneEnabled }}
            accessibilityLabel={isMicrophoneEnabled ? "Turn microphone off" : "Turn microphone on"}
            onPress={() => void setMedia("microphone", !isMicrophoneEnabled)}
          >
            {isMicrophoneEnabled ? "Microphone on" : "Microphone off"}
          </Button>
        </View>
        <View style={styles.control}>
          <Button
            disabled={controlsDisabled}
            tone={isCameraEnabled ? "primary" : "secondary"}
            accessibilityState={{ selected: isCameraEnabled }}
            accessibilityLabel={isCameraEnabled ? "Turn camera off" : "Turn camera on"}
            onPress={() => void setMedia("camera", !isCameraEnabled)}
          >
            {isCameraEnabled ? "Camera on" : "Camera off"}
          </Button>
        </View>
      </View>
      <View accessibilityLiveRegion="polite" style={styles.connection}>
        <Text>
          {handoffPending
            ? "Pausing camera and microphone for handoff…"
            : connection === ConnectionState.Connected
              ? "The adult lobby is connected."
              : connection === ConnectionState.Reconnecting ||
                  connection === ConnectionState.SignalReconnecting
                ? "Reconnecting. Camera and microphone stay on this phone only."
                : "Connecting camera and microphone…"}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stage: { gap: 10 },
  tiles: { flexDirection: "row", gap: 8 },
  tile: { flex: 1, height: 170, borderRadius: 18, overflow: "hidden" },
  video: { flex: 1 },
  tileLabel: { padding: 8, textAlign: "center" },
  controls: { flexDirection: "row", gap: 8 },
  control: { flex: 1 },
  connection: { paddingVertical: 4 },
});
