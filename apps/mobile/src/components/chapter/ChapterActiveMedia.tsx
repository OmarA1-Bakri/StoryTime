import { VideoTrack, useTracks } from "@livekit/react-native";
import { Track, type Room } from "livekit-client";
import { useContext } from "react";
import { Modal, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { ChapterEntryCoordinator, ChapterEntryState } from "../../lib/chapterEntry";
import { recordingStatus } from "../../lib/chapterRecording";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";
import { ChapterSetupPanel } from "./ChapterSetupPanel";

export function ChapterActiveMedia({
  coordinator,
  state,
  enabled,
  account,
  ending = false,
  inline = false,
}: {
  coordinator: ChapterEntryCoordinator;
  state: ChapterEntryState;
  enabled: boolean;
  account: string | null;
  ending?: boolean;
  inline?: boolean;
}) {
  const palette = useContext(PaletteContext);
  const { recording, mediaStatus, connection } = state;
  const connected = enabled && state.foreground && connection === "connected";
  const settled = recording.view?.phase === "stopping" || recording.view?.phase === "stopped";
  const view = connected || (enabled && state.foreground && settled) ? recording.view : null;
  const room = connected ? coordinator.getRoom() : undefined;
  const canStop = connected && recording.canRequestStop && !recording.pending;
  const isLive = mediaStatus === "live" && view?.canPublish === true;
  const status = recordingStatus(view);
  const entryView = state.access.kind === "available" ? state.access.view : null;
  const reconnectable = connection === "idle" || connection === "disconnected";
  const reconnecting = connection === "reconnecting";
  const joining = connection === "joining";
  const callId = view?.callId ?? entryView?.callId ?? null;
  const role = view?.role ?? entryView?.role ?? null;
  const authorityRevision = entryView?.authorityRevision ?? view?.authorityRevision ?? null;
  const participantSid = state.localParticipantSid;
  const fourStreams =
    connected &&
    isLive &&
    view !== null &&
    view.phase === "recording" &&
    view.canPublish === true &&
    view.activeStreams === 4;
  const canRejoin =
    enabled && state.foreground && !ending && reconnectable && entryView?.stage === "ready";
  const setupReady =
    connected &&
    !ending &&
    entryView?.stage === "ready" &&
    view?.authorityRevision === entryView.authorityRevision &&
    callId !== null &&
    role !== null &&
    authorityRevision !== null &&
    participantSid !== null &&
    /^PA_[A-Za-z0-9_-]{1,253}$/.test(participantSid);
  const mediaStarted =
    view !== null && view.phase !== "off" && view.phase !== "stopping" && view.phase !== "stopped";
  const setupVisible = setupReady && (fourStreams || mediaStarted);
  const left = state.notice?.kind === "left";

  const content = (
    <>
      {!inline ? (
        <Text variant="title" accessibilityRole="header">
          Family chapter
        </Text>
      ) : null}
      {joining ? (
        <Text accessibilityLiveRegion="polite">Joining the chapter on this phone…</Text>
      ) : null}

      {reconnecting ? (
        <Text accessibilityLiveRegion="polite">
          Reconnecting. Camera and microphone stay off on this phone until the chapter connection is
          restored.
        </Text>
      ) : null}

      {!connected && !joining && !reconnecting ? (
        <Text accessibilityLiveRegion="assertive">
          This phone is not connected to the chapter. Camera and microphone are off.
        </Text>
      ) : null}

      {!connected ? (
        <ChapterRecovery
          coordinator={coordinator}
          state={state}
          canRejoin={canRejoin}
          reconnecting={reconnecting}
          joining={joining}
          ending={ending}
        />
      ) : null}

      {connected && !view ? (
        <Text accessibilityLiveRegion="polite">
          {recording.read === "denied"
            ? "StoryTime could not confirm recording access for this connection."
            : recording.read === "error"
              ? "StoryTime could not check recording status. This phone’s media is off."
              : "Checking recording status…"}
        </Text>
      ) : null}

      {recording.commandFailed ? (
        <Text accessibilityLiveRegion="assertive">
          StoryTime could not confirm your request. Check the status or try again.
        </Text>
      ) : null}

      {view?.canPublish && !isLive ? (
        <Text accessibilityLiveRegion="polite">
          {mediaStatus === "permission"
            ? "Ask a grown-up to check camera and microphone permissions in this phone’s settings."
            : mediaStatus === "interrupted"
              ? "This phone’s camera or microphone was interrupted. Stop and help remain available."
              : "Waiting for this phone’s camera and microphone to connect…"}
        </Text>
      ) : null}

      {connected &&
      !recording.pending &&
      (!view || mediaStatus === "permission" || mediaStatus === "interrupted") ? (
        <Button tone="secondary" onPress={() => void coordinator.refreshRecording()}>
          Check recording and media again
        </Button>
      ) : null}

      {room && isLive ? <ChapterVideo room={room} role={view.role} /> : null}

      {setupVisible ? (
        <ChapterSetupPanel
          key={JSON.stringify([account, callId, participantSid, role, authorityRevision])}
          account={account}
          callId={callId}
          participantSid={participantSid}
          role={role}
          expectedAuthorityRevision={authorityRevision}
          enabled={fourStreams}
          foreground={state.foreground}
        />
      ) : null}

      {!connected || view?.phase === "stopped" ? (
        <Button tone="secondary" onPress={() => coordinator.leave()}>
          Leave chapter on this phone
        </Button>
      ) : null}
    </>
  );
  const actions = (
    <View style={inline ? styles.inline : styles.footer}>
      <Text variant="label" accessibilityLiveRegion="polite">
        {status}
      </Text>
      {recording.pending === "stop" || recording.pending === "help" ? (
        <Text accessibilityLiveRegion="assertive">Requesting a recording stop…</Text>
      ) : null}
      {canStop ? (
        <>
          <Button onPress={() => void coordinator.recordingCommand("stop")}>Stop recording</Button>
          <Button tone="secondary" onPress={() => void coordinator.recordingCommand("help")}>
            Ask for help and stop
          </Button>
        </>
      ) : null}
      {!connected ? (
        <Text accessibilityLiveRegion="polite">
          {inline
            ? "Use the chapter’s stop and help controls when available, even while media reconnects. If this phone is offline, reconnect to the internet or ask the other grown-up to stop."
            : "Recording status is shown above. Stop and help return when this phone rejoins the chapter."}
        </Text>
      ) : null}
    </View>
  );

  return (
    <>
      {!inline || left ? (
        <Text variant="label" accessibilityLiveRegion="polite">
          {status}
        </Text>
      ) : null}
      {enabled && state.foreground && !left ? (
        inline ? (
          <View style={styles.screen}>
            <ScrollView contentContainerStyle={styles.inline}>{content}</ScrollView>
            {actions}
          </View>
        ) : (
          <Modal
            animationType="none"
            presentationStyle="fullScreen"
            onRequestClose={() => {
              if (canStop) void coordinator.recordingCommand("stop");
            }}
          >
            <SafeAreaView
              style={[styles.screen, { backgroundColor: palette.background }]}
              accessibilityViewIsModal
            >
              <ScrollView contentContainerStyle={styles.content}>{content}</ScrollView>
              {actions}
            </SafeAreaView>
          </Modal>
        )
      ) : null}

      {left && enabled && state.foreground ? (
        <View
          style={[
            styles.leftCard,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text accessibilityLiveRegion="assertive">
            You left the chapter on this phone. The family call may still be open and recording may
            still be on for the family.
          </Text>
          <Button onPress={() => void coordinator.rejoin()}>Rejoin the chapter</Button>
        </View>
      ) : null}
    </>
  );
}

function ChapterRecovery({
  coordinator,
  state,
  canRejoin,
  reconnecting,
  joining,
  ending,
}: {
  coordinator: ChapterEntryCoordinator;
  state: ChapterEntryState;
  canRejoin: boolean;
  reconnecting: boolean;
  joining: boolean;
  ending: boolean;
}) {
  if (joining) return null;
  if (ending) {
    return (
      <Text accessibilityLiveRegion="polite">
        This chapter is ending. You can leave the chapter on this phone.
      </Text>
    );
  }

  if (reconnecting) {
    return (
      <>
        <Text accessibilityLiveRegion="polite">
          This is taking longer than expected. Rejoin now to get a fresh chapter connection on this
          phone. The old connection is released first.
        </Text>
        <Button onPress={() => void coordinator.rejoin()}>Rejoin now</Button>
      </>
    );
  }

  if (state.access.kind === "idle" || state.access.kind === "loading") {
    return <Text accessibilityLiveRegion="polite">Checking chapter access…</Text>;
  }

  if (
    state.access.kind === "unavailable" ||
    state.access.kind === "denied" ||
    state.access.kind === "error"
  ) {
    return (
      <>
        <Text accessibilityLiveRegion="assertive">
          {state.access.kind === "unavailable"
            ? "There is no chapter entry available on this phone. Rejoin the chapter and check again."
            : state.access.message}
        </Text>
        <Button tone="secondary" onPress={() => void coordinator.refresh()}>
          Check chapter access again
        </Button>
      </>
    );
  }

  if (state.access.kind === "available" && state.access.view.stage !== "ready") {
    return (
      <>
        <Text accessibilityLiveRegion="polite">
          {state.access.view.stage === "preparing"
            ? "StoryTime is preparing the chapter for this phone."
            : "StoryTime could not prepare the chapter for this phone."}
        </Text>
        <Button tone="secondary" onPress={() => void coordinator.refresh()}>
          Check chapter access again
        </Button>
      </>
    );
  }

  return (
    <>
      {state.failure ? (
        <Text accessibilityLiveRegion="assertive">{state.failure.message}</Text>
      ) : null}
      {canRejoin ? (
        <>
          <Text>
            Rejoin with fresh chapter access. This phone's camera and microphone stay off until the
            server renews this connection's permissions.
          </Text>
          <Button onPress={() => void coordinator.rejoin()}>Rejoin the chapter</Button>
        </>
      ) : (
        <Text accessibilityLiveRegion="polite">
          Chapter entry is paused on this phone. Rejoining is available while this chapter is active
          in the foreground.
        </Text>
      )}
    </>
  );
}

function ChapterVideo({ room, role }: { room: Room; role: "child" | "remote" }) {
  const cameras = useTracks([Track.Source.Camera], { room });
  const identity =
    role === "remote" ? /^chapter-child-[0-9a-f]{40}$/ : /^chapter-remote-[0-9a-f]{40}$/;
  const peer = cameras.find(
    (camera) =>
      !camera.participant.isLocal &&
      identity.test(camera.participant.identity) &&
      camera.publication.isSubscribed &&
      !camera.publication.isMuted,
  );
  const self = cameras.find((camera) => camera.participant.isLocal && !camera.publication.isMuted);
  return (
    <View style={styles.participants}>
      <View style={styles.participant}>
        <Text variant="label">You</Text>
        {self ? (
          <View style={styles.tile}>
            <VideoTrack trackRef={self} style={styles.video} objectFit="cover" mirror />
          </View>
        ) : (
          <Text>Camera unavailable</Text>
        )}
      </View>
      <View style={styles.participant}>
        <Text variant="label">{role === "child" ? "Other grown-up" : "Child"}</Text>
        {peer ? (
          <View style={styles.tile}>
            <VideoTrack trackRef={peer} style={styles.video} objectFit="cover" />
          </View>
        ) : (
          <Text accessibilityLiveRegion="polite">Waiting for camera…</Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 20, gap: 12 },
  footer: { paddingHorizontal: 20, paddingVertical: 12, gap: 8 },
  inline: { gap: 12 },
  participants: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  participant: { flexGrow: 1, flexBasis: 128, minWidth: 0, gap: 4 },
  tile: { height: 106, borderRadius: 14, overflow: "hidden" },
  video: { flex: 1 },
  leftCard: { borderWidth: 1, borderRadius: 20, padding: 16, gap: 10 },
});
