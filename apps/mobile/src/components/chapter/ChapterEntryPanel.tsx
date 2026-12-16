import { useContext } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { chapterEntryPhase, chapterPresence, type ChapterEntryView } from "../../lib/chapterEntry";
import type { CallId } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";
import { ChapterRecordingNotice } from "./ChapterRecordingNotice";
import { ChapterActiveMedia } from "./ChapterActiveMedia";
import { useChapterEntry } from "./useChapterEntry";

export function ChapterEntryPanel({
  account,
  callId,
  enabled,
  cancelling = false,
  active = false,
  authorityRevision,
  ending = false,
  locked = false,
}: {
  account: string | null;
  callId: CallId;
  enabled: boolean;
  cancelling?: boolean;
  active?: boolean;
  authorityRevision?: number;
  ending?: boolean;
  locked?: boolean;
}) {
  const palette = useContext(PaletteContext);
  const { coordinator, state } = useChapterEntry(
    account,
    callId,
    enabled,
    authorityRevision,
    ending,
  );
  const phase = chapterEntryPhase(state);
  const view = state.access.kind === "available" ? state.access.view : null;
  const presence = view ? chapterPresence(view) : null;
  const retryable =
    enabled &&
    (phase === "unavailable" ||
      phase === "denied" ||
      phase === "error" ||
      phase === "preparing" ||
      phase === "failed");
  const canJoin = enabled && (phase === "ready" || phase === "left" || phase === "disconnected");
  const inRoom =
    phase === "joining" || phase === "connected" || phase === "waiting" || phase === "reconnecting";

  if (active || state.recordingActivated) {
    return (
      <ChapterActiveMedia
        coordinator={coordinator}
        state={state}
        enabled={enabled}
        account={account}
        ending={ending}
        inline={locked}
      />
    );
  }

  const waiting = (
    <>
      <Text variant="label" accessibilityRole="header">
        Chapter waiting room
      </Text>
      <Text variant="label" accessibilityLiveRegion="polite">
        Recording off
      </Text>
      <Text>
        This waiting room does not record. Camera and microphone stay off, and the child can enter
        only when the nearby adult chooses to join with them.
      </Text>

      {!enabled ? (
        <Text accessibilityLiveRegion="polite">
          {cancelling
            ? "Cancelling the family call. Chapter entry is closed on this phone."
            : "Chapter entry is paused on this phone. The waiting room is not connected."}
        </Text>
      ) : null}

      {state.notice ? <Text accessibilityLiveRegion="polite">{state.notice.message}</Text> : null}

      {state.access.kind === "idle" || state.access.kind === "loading" ? (
        <Text accessibilityLiveRegion="polite">Checking chapter access…</Text>
      ) : null}

      {state.access.kind === "unavailable" ? (
        <Text accessibilityLiveRegion="polite">
          There is no chapter waiting room available for this call on this phone.
        </Text>
      ) : null}

      {state.access.kind === "denied" ? (
        <Text accessibilityLiveRegion="assertive">{state.access.message}</Text>
      ) : null}

      {state.access.kind === "error" ? (
        <Text accessibilityLiveRegion="assertive">{state.access.message}</Text>
      ) : null}

      {retryable ? (
        <Button tone="secondary" onPress={() => void coordinator.refresh()}>
          Check chapter access again
        </Button>
      ) : null}

      {view ? (
        <>
          {view.stage === "preparing" ? (
            <Text accessibilityLiveRegion="polite">
              StoryTime is preparing the chapter waiting room for this call.
            </Text>
          ) : null}

          {view.stage === "failed" ? (
            <Text accessibilityLiveRegion="assertive">
              StoryTime could not prepare the chapter waiting room. Check again for an update.
            </Text>
          ) : null}

          {view.stage === "ready" ? (
            <>
              <Text variant="label" accessibilityRole="header">
                Server-confirmed presence
              </Text>
              {presence ? <PresenceLines view={view} /> : null}

              {phase === "disconnected" ? (
                <Text accessibilityLiveRegion="assertive">
                  This phone is disconnected from the chapter waiting room. Recording has not
                  started.
                </Text>
              ) : null}

              {state.failure ? (
                <Text accessibilityLiveRegion="assertive">{state.failure.message}</Text>
              ) : null}

              {phase === "joining" ? (
                <Button loading loadingLabel="Joining the chapter waiting room…">
                  Join the chapter waiting room
                </Button>
              ) : null}

              {phase === "waiting" || phase === "connected" ? (
                <Text accessibilityLiveRegion="polite">
                  {phase === "connected"
                    ? "This phone is connected and the other side has arrived. Camera and microphone stay off."
                    : "This phone is connected. Waiting for the other side to arrive. Camera and microphone stay off."}
                </Text>
              ) : null}

              {state.connection === "connected" && state.localParticipantSid ? (
                <ChapterRecordingNotice
                  key={JSON.stringify([
                    account,
                    view.callId,
                    state.localParticipantSid,
                    view.role,
                    view.version,
                    view.authorityRevision,
                  ])}
                  account={account}
                  callId={view.callId}
                  participantSid={state.localParticipantSid}
                  role={view.role}
                  expectedVersion={view.version}
                  expectedAuthorityRevision={view.authorityRevision}
                  enabled={enabled && account !== null}
                  foreground={state.foreground}
                  recording={state.recording}
                  onStartRecording={(boundaryVersion) =>
                    void coordinator.recordingCommand("start", boundaryVersion)
                  }
                  onCheckRecording={() => void coordinator.refreshRecording()}
                />
              ) : null}

              {phase === "reconnecting" ? (
                <Text accessibilityLiveRegion="polite">
                  Reconnecting to the chapter waiting room. Camera and microphone stay off, and
                  recording has not started.
                </Text>
              ) : null}

              {canJoin ? (
                <>
                  <Text>
                    {view.role === "child"
                      ? "Nearby adult: join only when you are ready for the child to enter. No camera or microphone starts on this phone."
                      : "Join the waiting room when you are ready. The nearby adult brings the child; no camera or microphone starts on this phone."}
                  </Text>
                  <Button
                    loading={state.connection === "joining"}
                    loadingLabel="Joining the chapter waiting room…"
                    onPress={() => void coordinator.join()}
                  >
                    {phase === "disconnected"
                      ? "Rejoin the chapter waiting room"
                      : "Join the chapter waiting room"}
                  </Button>
                </>
              ) : null}

              {inRoom ? (
                <Button tone="secondary" onPress={() => void coordinator.leave()}>
                  Leave waiting room on this phone
                </Button>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}

      {phase === "left" && view?.stage === "ready" ? (
        <Text accessibilityLiveRegion="polite">
          You can join the waiting room again from this phone when you are ready.
        </Text>
      ) : null}

      <View
        style={[styles.banner, { borderColor: palette.border }]}
        accessibilityLabel="Chapter waiting room media boundary"
      >
        <Text variant="label">No media starts here</Text>
        <Text>
          The waiting room is join-only: this phone does not subscribe to audio or video. No
          recording, playback, capture, transcription or story advance happens on this screen.
        </Text>
      </View>
    </>
  );
  return locked ? (
    <ScrollView contentContainerStyle={styles.section}>{waiting}</ScrollView>
  ) : (
    <View style={styles.section}>{waiting}</View>
  );
}

function PresenceLines({ view }: { view: ChapterEntryView }) {
  const presence = chapterPresence(view);
  return (
    <>
      <Text accessibilityLiveRegion="polite">
        {presence.selfPresent
          ? "StoryTime's server confirms this phone's side is in the waiting room."
          : "StoryTime's server does not show this phone's side in the waiting room yet."}
      </Text>
      <Text accessibilityLiveRegion="polite">
        {view.role === "child"
          ? presence.peerPresent
            ? "StoryTime's server confirms the remote adult is here."
            : "Waiting for the remote adult."
          : presence.peerPresent
            ? "StoryTime's server confirms the nearby adult and child side are here."
            : "Waiting for the nearby adult and child side."}
      </Text>
    </>
  );
}

const styles = StyleSheet.create({
  section: { gap: 10 },
  banner: { borderWidth: 1, borderRadius: 20, padding: 16, gap: 6 },
});
