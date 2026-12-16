import { useCallback, useContext } from "react";
import { Alert, Linking, StyleSheet, View } from "react-native";
import {
  lobbyPresentation,
  lobbyStopMessage,
  type AdultLobbyState,
  type AdultLobbyView,
  type LobbyConnection,
  type LobbyTracks,
} from "../../lib/adultLobby";
import type { CallId, CallStatus } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";
import { LobbyRoom } from "./LobbyRoom";
import { useAdultLobby } from "./useAdultLobby";

/**
 * The unrecorded adult lobby surface. Every action is bound to the server view; unsupported actions
 * are never offered locally, and the recording decisions remain unavailable until the server
 * supplies the exact chapter notice version.
 */
export function AdultLobbyPanel({
  account,
  callId,
  callStatus,
  onCancelCall,
}: {
  account: string | null;
  callId: CallId;
  callStatus: CallStatus;
  onCancelCall?: () => void;
}) {
  const palette = useContext(PaletteContext);
  const { coordinator, state } = useAdultLobby(account, callId);
  const view = state.read.kind === "ready" ? state.read.view : null;
  const presentation = lobbyPresentation(view);
  const running = state.command.kind === "running" ? state.command.action : null;
  const commandError = state.command.kind === "error" ? state.command : null;

  const onConnection = useCallback(
    (connection: LobbyConnection) => coordinator.reportConnection(connection),
    [coordinator],
  );
  const onTracks = useCallback(
    (tracks: LobbyTracks) => coordinator.reportTracks(tracks),
    [coordinator],
  );
  const onPermissionDenied = useCallback(
    () => coordinator.reportMediaFailure("denied", lobbyStopMessage("denied")),
    [coordinator],
  );
  const onMediaError = useCallback(
    (message: string) => coordinator.reportMediaFailure("error", message),
    [coordinator],
  );

  const leave = useCallback(() => {
    Alert.alert(
      "Leave the unrecorded adult lobby?",
      "This ends the family call before any recording. Your camera and microphone turn off immediately.",
      [
        { text: "Stay", style: "cancel" },
        {
          text: "Leave lobby",
          style: "destructive",
          onPress: () => {
            void coordinator.leave();
          },
        },
      ],
    );
  }, [coordinator]);

  return (
    <View style={styles.stack}>
      {state.notice ? (
        <Text accessibilityLiveRegion="assertive">{state.notice.message}</Text>
      ) : null}

      {state.read.kind === "idle" || state.read.kind === "loading" ? (
        <Text accessibilityLiveRegion="polite">Checking the unrecorded adult lobby…</Text>
      ) : null}

      {state.read.kind === "error" ? (
        <View
          style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
        >
          <Text accessibilityLiveRegion="assertive">{state.read.message}</Text>
          <Button tone="secondary" onPress={() => void coordinator.refresh()}>
            Check the lobby again
          </Button>
        </View>
      ) : null}

      {state.read.kind === "ready" && !view ? (
        <View
          style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
        >
          <Text variant="label" accessibilityRole="header">
            {callStatus === "HANDOFF_CONFIRMED" ? "Handoff confirmed" : presentation.title}
          </Text>
          <Text accessibilityLiveRegion="polite">
            {callStatus === "HANDOFF_CONFIRMED"
              ? "The server confirmed the handoff. The unrecorded adult lobby is closed and camera and microphone are off."
              : callStatus === "ACCEPTED"
                ? "The call is accepted. StoryTime has not opened the unrecorded adult lobby on this phone yet, so no camera or microphone is used."
                : presentation.detail}
          </Text>
          <Button tone="secondary" onPress={() => void coordinator.refresh()}>
            Check the lobby again
          </Button>
        </View>
      ) : null}

      {view ? (
        <View style={styles.stack}>
          <View
            style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
          >
            <Text variant="label" accessibilityRole="header" accessibilityLiveRegion="polite">
              {presentation.title}
            </Text>
            <Text accessibilityLiveRegion="polite">{presentation.detail}</Text>
          </View>

          <View style={[styles.banner, { borderColor: palette.border }]}>
            <Text variant="label">This lobby is not recorded</Text>
            <Text>
              StoryTime does not record, store or send anything from this adult lobby. Camera and
              microphone are shared only between the two adults in this call. No child can join this
              lobby, and no child recording starts here.
            </Text>
          </View>

          <View
            style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
          >
            <Text variant="label" accessibilityRole="header">
              Who is here
            </Text>
            <PresenceLine view={view} />
            <Text accessibilityLiveRegion="polite">{mediaStatusLine(state, view)}</Text>
          </View>

          {state.media.kind === "live" ? (
            <LobbyRoom
              grant={state.media.grant}
              onConnected={() => coordinator.reportConnection("connected")}
              onDisconnected={() =>
                onMediaError("The unrecorded adult lobby disconnected. Try again.")
              }
              onConnection={onConnection}
              onTracks={onTracks}
              onPermissionDenied={onPermissionDenied}
              onMediaError={onMediaError}
            />
          ) : null}

          {state.media.kind === "authorizing" ? (
            <Text accessibilityLiveRegion="polite">
              Starting adult camera and microphone for this unrecorded lobby…
            </Text>
          ) : null}

          {state.media.kind === "stopped" ? (
            <View style={styles.stack}>
              <Text accessibilityLiveRegion="polite">{state.media.message}</Text>
              {state.media.reason === "denied" ? (
                <Button tone="secondary" onPress={() => void Linking.openSettings()}>
                  Open phone settings
                </Button>
              ) : null}
            </View>
          ) : null}

          {view.canJoin &&
          state.media.kind !== "live" &&
          state.media.kind !== "authorizing" &&
          state.foreground ? (
            <>
              <Text>
                StoryTime asks this phone for your adult camera and microphone. Both stay in the
                unrecorded lobby and are never sent to StoryTime's servers or AI.
              </Text>
              <Button onPress={() => void coordinator.join()}>
                {state.media.kind === "stopped"
                  ? "Try camera and microphone again"
                  : "Open the unrecorded adult lobby"}
              </Button>
            </>
          ) : null}

          {!view.canJoin &&
          state.media.kind !== "live" &&
          state.media.kind !== "authorizing" &&
          !view.remotePresent &&
          !view.nearbyPresent ? (
            <Text accessibilityLiveRegion="polite">
              Waiting for the server to authorize this phone for the unrecorded lobby.
            </Text>
          ) : null}

          {view.status === "ADULT_LOBBY" || view.status === "ADULT_VERIFIED" ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text variant="label" accessibilityRole="header">
                Adult verification
              </Text>
              {view.status === "ADULT_VERIFIED" ? (
                <Text accessibilityLiveRegion="polite">
                  StoryTime confirms both adults passed the private lobby check.
                </Text>
              ) : view.canVerify ? (
                <>
                  <Text>
                    Confirm this is the adult you expected to answer, and that you are both in the
                    same family. This check is separate from the recording decision.
                  </Text>
                  <Button
                    loading={running === "verify"}
                    loadingLabel="Waiting for your adult verification…"
                    onPress={() => void coordinator.verify()}
                  >
                    Verify this adult
                  </Button>
                </>
              ) : (
                <Text accessibilityLiveRegion="polite">
                  Waiting for the nearby adult to verify this call. No recording decision is
                  available yet.
                </Text>
              )}
              {commandError?.action === "verify" ? (
                <Text accessibilityLiveRegion="assertive">{commandError.message}</Text>
              ) : null}
            </View>
          ) : null}

          {view.status === "ADULT_VERIFIED" ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text variant="label" accessibilityRole="header">
                Recording decision
              </Text>
              <Text>
                The lobby is unrecorded. A chapter can be recorded for private replay only if both
                adults accept this chapter's recording notice after verification. A refusal is final
                for this attempt.
              </Text>
              {view.noticeVersion === null ? (
                <Text accessibilityLiveRegion="polite">
                  StoryTime has not supplied the current recording notice. Decisions stay
                  unavailable until it does.
                </Text>
              ) : (
                <>
                  <AcceptanceLine view={view} />
                  {view.canAccept ? (
                    <Button
                      loading={running === "accept"}
                      loadingLabel="Recording your acceptance…"
                      onPress={() => void coordinator.accept()}
                    >
                      Accept the recording notice
                    </Button>
                  ) : null}
                  {view.canRefuse ? (
                    <Button
                      tone="danger"
                      loading={running === "refuse"}
                      loadingLabel="Recording your refusal…"
                      onPress={() => void coordinator.refuse()}
                    >
                      Refuse recording
                    </Button>
                  ) : null}
                  {!view.canAccept &&
                  !view.canRefuse &&
                  !view.remoteAccepted &&
                  !view.nearbyAccepted ? (
                    <Text accessibilityLiveRegion="polite">
                      Waiting for both adults to make a recording decision.
                    </Text>
                  ) : null}
                </>
              )}
              {commandError?.action === "accept" || commandError?.action === "refuse" ? (
                <Text accessibilityLiveRegion="assertive">{commandError.message}</Text>
              ) : null}
            </View>
          ) : null}

          {view.status === "ADULT_VERIFIED" ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text variant="label" accessibilityRole="header">
                Handoff
              </Text>
              {view.canHandoff ? (
                <>
                  <Text>
                    Confirming handoff lets StoryTime prepare the recorded chapter. Your lobby
                    camera and microphone stop, and no child joins until the server commits the
                    handoff. This step is separate from the recording decision.
                  </Text>
                  <Button
                    loading={running === "handoff"}
                    loadingLabel="Waiting for your adult verification…"
                    onPress={() => void coordinator.confirmHandoff()}
                  >
                    Confirm the handoff
                  </Button>
                </>
              ) : (
                <Text accessibilityLiveRegion="polite">
                  Handoff unlocks only after both adults accept the recording notice and the nearby
                  adult's verification is current.
                </Text>
              )}
              {commandError?.action === "handoff" ? (
                <Text accessibilityLiveRegion="assertive">{commandError.message}</Text>
              ) : null}
            </View>
          ) : null}

          {view.status === "ADULT_VERIFIED" && view.remoteAccepted && view.nearbyAccepted ? (
            <Text accessibilityLiveRegion="polite">
              Both adults accepted the same recording notice. Recording still cannot start until the
              server commits the handoff.
            </Text>
          ) : null}

          <View style={styles.actions}>
            {view.canLeave ? (
              <Button tone="danger" loading={running === "leave"} onPress={leave}>
                Leave adult lobby
              </Button>
            ) : null}
            {!view.canLeave && onCancelCall && callStatus === "ACCEPTED" ? (
              <Button tone="danger" onPress={onCancelCall}>
                Cancel call
              </Button>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function PresenceLine({ view }: { view: AdultLobbyView }) {
  const mine = view.role === "remote" ? view.remotePresent : view.nearbyPresent;
  const other = view.role === "remote" ? view.nearbyPresent : view.remotePresent;
  return (
    <>
      <Text accessibilityLiveRegion="polite">
        {mine
          ? "StoryTime's server confirms you are in the unrecorded lobby."
          : "StoryTime's server does not show you in the lobby yet."}
      </Text>
      <Text accessibilityLiveRegion="polite">
        {other
          ? "The other adult is in the unrecorded lobby."
          : "The other adult is not in the lobby yet."}
      </Text>
    </>
  );
}

function AcceptanceLine({ view }: { view: AdultLobbyView }) {
  const mine = view.role === "remote" ? view.remoteAccepted : view.nearbyAccepted;
  const other = view.role === "remote" ? view.nearbyAccepted : view.remoteAccepted;
  if (mine && other) {
    return <Text accessibilityLiveRegion="polite">You and the other adult both accepted.</Text>;
  }
  if (mine) {
    return <Text accessibilityLiveRegion="polite">You accepted. Waiting for the other adult.</Text>;
  }
  if (other) {
    return (
      <Text accessibilityLiveRegion="polite">
        The other adult accepted. Your decision is still separate and not implied.
      </Text>
    );
  }
  return <Text accessibilityLiveRegion="polite">Neither adult has decided yet.</Text>;
}

function mediaStatusLine(state: AdultLobbyState, view: AdultLobbyView): string {
  if (state.media.kind === "live") {
    const tracks = state.media.tracks;
    const connection =
      state.media.connection === "connected"
        ? "connected"
        : state.media.connection === "reconnecting"
          ? "reconnecting"
          : "connecting";
    return `Your camera and microphone are ${connection}. ${
      tracks.microphone ? "Microphone is on." : "Microphone is off."
    } ${tracks.camera ? "Camera is on." : "Camera is off."}`;
  }
  if (state.media.kind === "authorizing") return "Starting your camera and microphone.";
  if (state.media.kind === "stopped") return "Camera and microphone are off.";
  if (!view.canJoin) return "Camera and microphone are not connected.";
  return "Camera and microphone are off until you open the lobby.";
}

const styles = StyleSheet.create({
  stack: { gap: 12 },
  card: { borderWidth: 1, borderRadius: 20, padding: 16, gap: 10 },
  banner: { borderWidth: 1, borderRadius: 20, padding: 16, gap: 6 },
  actions: { gap: 8 },
});
