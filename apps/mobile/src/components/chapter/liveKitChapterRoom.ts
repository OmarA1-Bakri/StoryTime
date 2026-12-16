import {
  ConnectionState,
  Room,
  RoomEvent,
  Track,
  TrackEvent,
  createLocalAudioTrack,
  createLocalVideoTrack,
  type LocalTrack,
  RemoteAudioTrack,
  type RemoteParticipant,
  type RemoteTrackPublication,
} from "livekit-client";
import {
  chapterRoomConnectOptions,
  chapterRoomOptions,
  type ChapterRoomTransport,
} from "../../lib/chapterEntry";
import type { ChapterMediaStatus } from "../../lib/chapterRecording";

type NativeChapterDevice = {
  permissionsGranted(): Promise<boolean>;
  startAudio(): Promise<void>;
  stopAudio(): Promise<void>;
  createAudio?: typeof createLocalAudioTrack;
  createVideo?: typeof createLocalVideoTrack;
};

export class ChapterRoomConnectionError extends Error {
  readonly code: "aborted" | "connect_failed" | "capture_requested" | "identity_unavailable";

  constructor(code: "aborted" | "connect_failed" | "capture_requested" | "identity_unavailable") {
    super(`chapter_room_${code}`);
    this.name = "ChapterRoomConnectionError";
    this.code = code;
  }
}

function isParticipantSid(value: unknown): value is string {
  return typeof value === "string" && /^PA_[A-Za-z0-9_-]{1,253}$/.test(value);
}

/**
 * Connect join-only, then use the same Room and SID when recording authority permits media.
 */
export function createLiveKitChapterRoom(
  createRoom: () => Room = () => new Room(chapterRoomOptions),
  device?: NativeChapterDevice,
): ChapterRoomTransport {
  return {
    async connect({
      serverUrl,
      token,
      autoSubscribe,
      signal,
      onConnection,
      role,
      onMediaBoundaryChanged,
      onMediaStatus,
    }) {
      if (autoSubscribe !== chapterRoomConnectOptions.autoSubscribe) {
        throw new ChapterRoomConnectionError("capture_requested");
      }

      const room = createRoom();
      let stopped = false;
      let connecting: Promise<void> | undefined;
      let connectSettled = false;
      let media: ReturnType<typeof attachChapterMedia> | undefined;
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        media?.disable();
        signal.removeEventListener("abort", abort);
        room.removeAllListeners();
        const pending = connecting;
        const wasPending = pending !== undefined && !connectSettled;
        try {
          await room.disconnect();
        } catch {
          // Disconnect is best-effort; the room reference is already released.
        }
        if (wasPending) {
          await pending.catch(() => undefined);
          // A cancelled SDK connect can still settle successfully after the first disconnect.
          await room.disconnect().catch(() => undefined);
        }
      };
      const abort = () => {
        void stop();
      };

      if (signal.aborted) {
        await stop();
        throw new ChapterRoomConnectionError("aborted");
      }
      signal.addEventListener("abort", abort, { once: true });

      room.on(RoomEvent.ConnectionStateChanged, (connection: ConnectionState) => {
        if (connection === ConnectionState.Connected) {
          if (media && room.localParticipant.sid !== media.sid) {
            media.disable();
            onConnection("disconnected");
            return;
          }
          onConnection("connected");
        } else if (
          connection === ConnectionState.Reconnecting ||
          connection === ConnectionState.SignalReconnecting
        ) {
          media?.disable();
          onConnection("reconnecting");
        } else if (connection === ConnectionState.Disconnected) {
          media?.disable();
          onConnection("disconnected");
        }
      });
      room.on(RoomEvent.Disconnected, () => {
        media?.disable();
        onConnection("disconnected");
      });

      try {
        connecting = room.connect(serverUrl, token, { autoSubscribe });
        await connecting;
        connectSettled = true;
      } catch {
        await stop();
        throw new ChapterRoomConnectionError(signal.aborted ? "aborted" : "connect_failed");
      }
      if (signal.aborted) {
        await stop();
        throw new ChapterRoomConnectionError("aborted");
      }
      // The recording notice is bound to the SDK's local participant. Without that exact SID a
      // connected room cannot display or acknowledge a server-verified notice.
      const localParticipantSid = room.localParticipant?.sid;
      if (!isParticipantSid(localParticipantSid)) {
        await stop();
        throw new ChapterRoomConnectionError("identity_unavailable");
      }
      if (device) {
        media = attachChapterMedia(
          room,
          localParticipantSid,
          role,
          device,
          onMediaBoundaryChanged,
          onMediaStatus,
        );
      }
      return { stop, localParticipantSid, room, media };
    },
  };
}

function attachChapterMedia(
  room: Room,
  sid: string,
  role: "remote" | "child",
  device: NativeChapterDevice,
  onBoundary?: (retry: boolean) => void,
  onStatus?: (status: ChapterMediaStatus) => void,
) {
  const local = room.localParticipant;
  const peerIdentity =
    role === "remote" ? /^chapter-child-[0-9a-f]{40}$/ : /^chapter-remote-[0-9a-f]{40}$/;
  const subscriptions = new Set<RemoteTrackPublication>();
  const tracks = new Set<LocalTrack>();
  let authority: (() => boolean) | null = null;
  let cycle = 0;
  let task: Promise<void> | null = null;
  let live = false;
  let audio = false;
  let failure: "permission" | "interrupted" | null = null;

  function peer(): RemoteParticipant | undefined {
    if (room.remoteParticipants.size !== 1) return;
    const candidate = room.remoteParticipants.values().next().value;
    if (candidate && peerIdentity.test(candidate.identity) && isParticipantSid(candidate.sid)) {
      return candidate;
    }
  }

  function eligible() {
    const permissions = local.permissions;
    const sources = permissions?.canPublishSources;
    return (
      room.state === ConnectionState.Connected &&
      local.sid === sid &&
      !!peer() &&
      permissions?.canPublish === true &&
      permissions.canSubscribe === true &&
      permissions.canPublishData === false &&
      sources?.length === 2 &&
      sources.includes(Track.sourceToProto(Track.Source.Camera)) &&
      sources.includes(Track.sourceToProto(Track.Source.Microphone))
    );
  }

  function unsubscribe(publication: RemoteTrackPublication) {
    if (publication.track instanceof RemoteAudioTrack) publication.track.setVolume(0);
    publication.setSubscribed(false);
  }

  function syncSubscriptions() {
    if (!live || !authority?.() || !eligible()) return;
    for (const publication of peer()?.trackPublications.values() ?? []) {
      if (
        publication.source !== Track.Source.Camera &&
        publication.source !== Track.Source.Microphone
      )
        continue;
      if (!subscriptions.has(publication)) {
        subscriptions.add(publication);
        publication.setSubscribed(true);
      }
      if (publication.track instanceof RemoteAudioTrack) publication.track.setVolume(1);
    }
  }

  function dropMedia() {
    cycle += 1;
    live = false;
    for (const publication of subscriptions) unsubscribe(publication);
    subscriptions.clear();
    for (const track of tracks) {
      tracks.delete(track);
      track.off(TrackEvent.Ended, interrupted);
      track.off(TrackEvent.Muted, interrupted);
      track.stop();
      void local.unpublishTrack(track).catch(() => undefined);
    }
    if (audio) {
      audio = false;
      const cleanup = device.stopAudio().catch(() => undefined);
      // Serialize the next audio start with this native stop and any pending capture.
      const draining = Promise.all([task, cleanup]).then(() => undefined);
      task = draining;
      void drained(draining);
    }
    onStatus?.(failure ?? "off");
  }

  function disable() {
    authority = null;
    dropMedia();
  }

  function interrupted() {
    if (!task && !live) return;
    failure = "interrupted";
    disable();
    onBoundary?.(false);
  }

  function providerChanged() {
    disable();
    onBoundary?.(true);
  }

  async function drained(pending: Promise<void>) {
    await pending;
    if (task !== pending) return;
    task = null;
    enableIfAllowed();
  }

  function enableIfAllowed() {
    if (!authority?.() || !eligible() || task || live || failure) return;
    const startedCycle = cycle;
    const current = () => startedCycle === cycle && authority?.() && eligible();
    onStatus?.("connecting");
    const pending = start(current);
    task = pending;
    void drained(pending);
  }

  async function start(current: () => boolean | undefined) {
    try {
      if (!(await device.permissionsGranted())) {
        if (current()) {
          failure = "permission";
          dropMedia();
        }
        return;
      }
      if (!current()) return;
      await device.startAudio();
      if (!current()) {
        await device.stopAudio().catch(() => undefined);
        return;
      }
      audio = true;
      const factories = [
        device.createAudio ?? createLocalAudioTrack,
        device.createVideo ?? createLocalVideoTrack,
      ];
      for (const create of factories) {
        if (!current()) return;
        const track = await create();
        if (!current()) {
          track.stop();
          return;
        }
        tracks.add(track);
        track.on(TrackEvent.Ended, interrupted);
        track.on(TrackEvent.Muted, interrupted);
        await local.publishTrack(track, { source: track.source });
        if (!current()) {
          track.stop();
          await local.unpublishTrack(track).catch(() => undefined);
          return;
        }
      }
      live = true;
      syncSubscriptions();
      onStatus?.("live");
    } catch {
      if (current()) interrupted();
    }
  }

  room
    .on(RoomEvent.ParticipantConnected, providerChanged)
    .on(RoomEvent.ParticipantDisconnected, providerChanged)
    .on(RoomEvent.ParticipantPermissionsChanged, (_previous, participant) => {
      if (participant === local) providerChanged();
    })
    .on(RoomEvent.TrackPublished, syncSubscriptions)
    .on(RoomEvent.TrackSubscribed, (track, publication) => {
      if (!live || !authority?.() || !eligible() || !subscriptions.has(publication)) {
        unsubscribe(publication);
      } else if (track.kind === Track.Kind.Audio) {
        syncSubscriptions();
      }
    })
    .on(RoomEvent.TrackUnpublished, (publication) => subscriptions.delete(publication))
    .on(RoomEvent.LocalTrackUnpublished, (publication) => {
      if (publication.track && tracks.has(publication.track)) interrupted();
    })
    .on(RoomEvent.MediaDevicesError, interrupted);

  return {
    sid,
    disable,
    setAuthority(current: (() => boolean) | null) {
      if (!current) {
        disable();
        return;
      }
      authority = current;
      enableIfAllowed();
    },
    retry() {
      failure = null;
    },
  };
}
