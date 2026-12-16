import { useCallback, useContext, useLayoutEffect, useRef, type RefObject } from "react";
import { AppState, Modal, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  chapterBoundaryAcknowledgedMessage,
  chapterBoundaryAssistiveFailedMessage,
  chapterBoundaryCanAcknowledge,
  chapterBoundaryCanBegin,
  chapterBoundaryCanCancel,
  chapterBoundaryExpired,
  chapterBoundaryExpiredMessage,
  chapterBoundaryNoticeSentences,
  chapterBoundaryRoleLine,
  chapterBoundaryUnavailableMessage,
  chapterBoundaryWaitingMessage,
  type ChapterBoundaryCoordinator,
  type ChapterBoundaryRole,
  type ChapterBoundaryState,
} from "../../lib/chapterBoundary";
import type { RecordingState } from "../../lib/chapterRecording";
import type { CallId } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";
import { useChapterBoundary } from "./useChapterBoundary";

/**
 * The post-connection recording notice. It is visible and announced before either grown-up can
 * acknowledge it. Both acknowledgments mean the notice was accepted, never that recording started.
 * This surface has no camera, microphone, playback or recording control, and an assistive request
 * is never presented as proof that speech was heard.
 */
export function ChapterRecordingNotice({
  account,
  callId,
  participantSid,
  role,
  expectedVersion,
  expectedAuthorityRevision,
  enabled,
  foreground,
  recording,
  onStartRecording,
  onCheckRecording,
}: {
  account: string | null;
  callId: CallId;
  participantSid: string;
  role: ChapterBoundaryRole;
  expectedVersion: number;
  expectedAuthorityRevision: number;
  enabled: boolean;
  foreground: boolean;
  recording?: RecordingState;
  onStartRecording?: (boundaryVersion: number) => void;
  onCheckRecording?: () => void;
}) {
  const palette = useContext(PaletteContext);
  const { coordinator, state } = useChapterBoundary({
    account,
    callId,
    participantSid,
    role,
    expectedVersion,
    expectedAuthorityRevision,
    enabled,
    foreground,
  });

  const view = state.access.kind === "available" ? state.access.view : null;
  const phase = view?.phase;
  const canBegin = chapterBoundaryCanBegin(state);
  const showModal =
    enabled &&
    foreground &&
    account !== null &&
    state.enabled &&
    state.foreground &&
    state.participantSid === participantSid &&
    state.role === role &&
    view?.callId === callId &&
    view.version === expectedVersion &&
    view.authorityRevision === expectedAuthorityRevision &&
    (phase === "announcing" || phase === "acknowledged");

  return (
    <View
      style={[styles.notice, { borderColor: palette.border }]}
      accessibilityLabel="Recording notice for this chapter"
    >
      <Text variant="label" accessibilityRole="header">
        Recording notice
      </Text>
      <Text accessibilityLiveRegion="polite">Recording has not started.</Text>

      {!state.foreground ? (
        <Text accessibilityLiveRegion="polite">
          The recording notice is paused while StoryTime is in the background. Recording has not
          started.
        </Text>
      ) : null}

      {!state.enabled ? (
        <Text accessibilityLiveRegion="polite">
          The recording notice is closed on this phone. Recording has not started.
        </Text>
      ) : null}

      {state.access.kind === "idle" || state.access.kind === "loading" ? (
        <Text accessibilityLiveRegion="polite">Checking the recording notice…</Text>
      ) : null}

      {state.access.kind === "unavailable" ? (
        <>
          <Text accessibilityLiveRegion="polite">{chapterBoundaryUnavailableMessage}</Text>
          <Button tone="secondary" onPress={() => void coordinator.refresh()}>
            Check the recording notice again
          </Button>
        </>
      ) : null}

      {state.access.kind === "denied" ? (
        <>
          <Text accessibilityLiveRegion="assertive">{state.access.message}</Text>
          <Button tone="secondary" onPress={() => void coordinator.refresh()}>
            Check the recording notice again
          </Button>
        </>
      ) : null}

      {state.access.kind === "error" ? (
        <>
          <Text accessibilityLiveRegion="assertive">{state.access.message}</Text>
          <Button tone="secondary" onPress={() => void coordinator.refresh()}>
            Check the recording notice again
          </Button>
        </>
      ) : null}

      {state.notice ? (
        <Text accessibilityLiveRegion={state.notice.kind === "error" ? "assertive" : "polite"}>
          {state.notice.message}
        </Text>
      ) : null}
      {!state.notice && state.failure ? (
        <Text accessibilityLiveRegion="assertive">{state.failure.message}</Text>
      ) : null}

      {view ? (
        <>
          {view.phase === "waiting" ? (
            <Text accessibilityLiveRegion="polite">{chapterBoundaryWaitingMessage}</Text>
          ) : null}

          {view.phase === "available" || view.phase === "recovering" ? (
            <>
              {view.role === "remote" ? (
                <>
                  <Text>
                    {view.phase === "recovering"
                      ? "The last recording notice is no longer active. Start a new notice so both grown-ups can read it again. Recording has not started."
                      : "The recording notice is ready. Show it so both grown-ups can read it and request the assistive notice. Recording has not started."}
                  </Text>
                  {canBegin || state.pending === "begin" ? (
                    <Button
                      loading={state.pending === "begin"}
                      loadingLabel="Starting the recording notice…"
                      onPress={() => void coordinator.begin()}
                    >
                      Start the recording notice
                    </Button>
                  ) : null}
                </>
              ) : (
                <Text accessibilityLiveRegion="polite">
                  {view.phase === "recovering"
                    ? "The last recording notice is no longer active. Waiting for the remote grown-up to start a new one. Recording has not started."
                    : "Waiting for the remote grown-up to start the recording notice. Recording has not started."}
                </Text>
              )}
            </>
          ) : null}

          {showModal ? (
            <PresentedNotice
              key={`${view.boundaryVersion}:${phase}`}
              coordinator={coordinator}
              state={state}
              boundaryVersion={view.boundaryVersion}
              phase={phase}
              recording={recording}
              onStartRecording={onStartRecording}
              onCheckRecording={onCheckRecording}
            />
          ) : null}
        </>
      ) : null}

      <Text>
        This notice does not start recording, camera, microphone, playback or a story chapter.
      </Text>
    </View>
  );
}

function PresentedNotice({
  coordinator,
  state,
  boundaryVersion,
  phase,
  recording,
  onStartRecording,
  onCheckRecording,
}: {
  coordinator: ChapterBoundaryCoordinator;
  state: ChapterBoundaryState;
  boundaryVersion: number;
  phase: "announcing" | "acknowledged";
  recording?: RecordingState;
  onStartRecording?: (boundaryVersion: number) => void;
  onCheckRecording?: () => void;
}) {
  const palette = useContext(PaletteContext);
  const viewport = useRef<View>(null);
  const notice = useRef<View>(null);
  const accept = useRef<View>(null);
  const repeat = useRef<View>(null);
  const start = useRef<View>(null);
  const presentation = useRef({
    mounted: false,
    shown: false,
    viewportLaidOut: false,
    noticeLaidOut: false,
    revision: 0,
  }).current;

  const { participantSid, callId, expectedVersion, expectedAuthorityRevision } = state;
  const isCurrent = useCallback(() => {
    const latest = coordinator.getState();
    const view = latest.access.kind === "available" ? latest.access.view : null;
    return (
      presentation.mounted &&
      presentation.shown &&
      AppState.currentState === "active" &&
      latest.enabled &&
      latest.foreground &&
      latest.participantSid === participantSid &&
      view?.callId === callId &&
      view.version === expectedVersion &&
      view.authorityRevision === expectedAuthorityRevision &&
      view.boundaryVersion === boundaryVersion &&
      view.phase === phase
    );
  }, [
    boundaryVersion,
    callId,
    coordinator,
    expectedAuthorityRevision,
    expectedVersion,
    participantSid,
    phase,
    presentation,
  ]);

  const whenVisible = useCallback(
    (target: RefObject<View | null>, action: () => void) => {
      const frame = viewport.current;
      const content = target.current;
      const revision = presentation.revision;
      const current = () =>
        revision === presentation.revision &&
        viewport.current === frame &&
        target.current === content &&
        isCurrent();
      if (!frame || !content || !presentation.viewportLaidOut || !current()) return;
      frame.measureInWindow((left, top, width, height) => {
        if (!current() || !(width > 0 && height > 0)) return;
        content.measureInWindow((x, y, w, h) => {
          if (!current() || !(w > 0 && h > 0)) return;
          const visibleHeight = Math.min(top + height, y + h) - Math.max(top, y);
          // Allow a readable portion of long text at large font sizes. A control must fit in view.
          const requiredHeight = target === notice ? Math.min(h, height, 48) : h;
          if (x >= left && x + w <= left + width && visibleHeight >= requiredHeight) action();
        });
      });
    },
    [isCurrent, presentation],
  );

  const checkNotice = useCallback(() => {
    presentation.revision += 1;
    if (!presentation.noticeLaidOut || coordinator.getState().visibleVersion === boundaryVersion)
      return;
    whenVisible(notice, () => coordinator.markNoticeVisible(boundaryVersion));
  }, [boundaryVersion, coordinator, presentation, whenVisible]);

  useLayoutEffect(() => {
    presentation.mounted = true;
    const invalidate = () => {
      presentation.revision += 1;
      coordinator.clearNoticeVisibility(boundaryVersion);
    };
    const change = AppState.addEventListener("change", (next) => {
      if (next === "active") checkNotice();
      else invalidate();
    });
    return () => {
      presentation.mounted = false;
      invalidate();
      change.remove();
    };
  }, [boundaryVersion, checkNotice, coordinator, presentation]);

  function stop() {
    if (isCurrent()) void coordinator.cancel();
  }

  function repeatAnnouncement() {
    whenVisible(repeat, () => coordinator.requestAnnouncement());
  }

  const view = state.access.kind === "available" ? state.access.view : null;
  const canAcknowledge = chapterBoundaryCanAcknowledge(state);
  const canCancel = chapterBoundaryCanCancel(state);
  const expired = view ? chapterBoundaryExpired(view, Date.now()) : false;
  const canStartRecording =
    view?.role === "remote" &&
    recording?.view?.canStart === true &&
    recording.view.boundaryVersion === boundaryVersion &&
    recording.view.version === view.version &&
    recording.view.authorityRevision === view.authorityRevision &&
    !expired;

  return (
    <Modal
      animationType="none"
      presentationStyle="fullScreen"
      onRequestClose={stop}
      onShow={() => {
        presentation.shown = true;
        checkNotice();
      }}
    >
      <SafeAreaView
        style={[styles.modal, { backgroundColor: palette.background }]}
        accessibilityViewIsModal
      >
        <View
          ref={viewport}
          testID="chapter-notice-viewport"
          collapsable={false}
          style={styles.viewport}
          onLayout={() => {
            presentation.viewportLaidOut = true;
            checkNotice();
          }}
        >
          <ScrollView
            contentContainerStyle={styles.content}
            contentInsetAdjustmentBehavior="never"
            onContentSizeChange={checkNotice}
            onScroll={checkNotice}
            onScrollBeginDrag={checkNotice}
            onMomentumScrollBegin={checkNotice}
            scrollEventThrottle={16}
          >
            <View
              ref={notice}
              testID="chapter-notice-copy"
              collapsable={false}
              style={styles.copy}
              onLayout={() => {
                presentation.noticeLaidOut = true;
                checkNotice();
              }}
            >
              <Text variant="label" accessibilityRole="header">
                Recording notice
              </Text>
              <Text>Recording has not started.</Text>
              <VisibleNotice role={state.role} />
            </View>
            {state.notice || state.failure ? (
              <Text accessibilityLiveRegion="assertive">
                {state.notice?.message ?? state.failure?.message}
              </Text>
            ) : null}
            <View
              ref={repeat}
              testID="chapter-notice-repeat"
              collapsable={false}
              onLayout={checkNotice}
            >
              <Button tone="secondary" onPress={repeatAnnouncement}>
                Repeat the assistive notice
              </Button>
            </View>
            {phase === "acknowledged" ? (
              <>
                <Text accessibilityLiveRegion="assertive">
                  {chapterBoundaryAcknowledgedMessage}
                </Text>
                <Text>
                  Recording can only begin after StoryTime checks both connections, consent and
                  recording authority again.
                </Text>
                {view?.role === "remote" && recording ? (
                  <>
                    {recording.commandFailed ? (
                      <Text accessibilityLiveRegion="assertive">
                        StoryTime could not confirm the start request. Check the recording status.
                      </Text>
                    ) : null}
                    {canStartRecording || recording.pending === "start" ? (
                      <View ref={start} collapsable={false} onLayout={checkNotice}>
                        <Button
                          loading={recording.pending === "start"}
                          loadingLabel="Requesting recording…"
                          onPress={() =>
                            whenVisible(start, () => onStartRecording?.(boundaryVersion))
                          }
                        >
                          Start recording
                        </Button>
                      </View>
                    ) : (
                      <Button tone="secondary" onPress={onCheckRecording}>
                        Check whether recording can start
                      </Button>
                    )}
                  </>
                ) : null}
              </>
            ) : (
              <Acknowledgment
                state={state}
                expired={expired}
                canAcknowledge={canAcknowledge}
                acceptRef={accept}
                onLayout={checkNotice}
                onAcknowledge={() => {
                  whenVisible(accept, () => void coordinator.acknowledge());
                }}
              />
            )}
          </ScrollView>
        </View>
        {canCancel || state.pending === "cancel" ? (
          <View style={styles.stop}>
            <Button
              tone="secondary"
              loading={state.pending === "cancel"}
              loadingLabel="Stopping the recording notice…"
              onPress={stop}
            >
              Stop and cancel the recording notice
            </Button>
          </View>
        ) : null}
      </SafeAreaView>
    </Modal>
  );
}

function VisibleNotice({ role }: { role: ChapterBoundaryRole }) {
  return (
    <>
      <Text variant="label" accessibilityRole="header">
        What this means
      </Text>
      {chapterBoundaryNoticeSentences.map((sentence) => (
        <Text key={sentence}>{sentence}</Text>
      ))}
      <Text>{chapterBoundaryRoleLine(role)}</Text>
    </>
  );
}

function Acknowledgment({
  state,
  expired,
  canAcknowledge,
  acceptRef,
  onLayout,
  onAcknowledge,
}: {
  state: ChapterBoundaryState;
  expired: boolean;
  canAcknowledge: boolean;
  acceptRef: RefObject<View | null>;
  onLayout: () => void;
  onAcknowledge: () => void;
}) {
  const view = state.access.kind === "available" ? state.access.view : null;
  if (!view) return null;
  const acknowledging =
    state.pending === "acknowledge" && view.phase === "announcing" && !view.acknowledgedByMe;
  return (
    <>
      <Text accessibilityLiveRegion="polite">{announcementStatus(state)}</Text>
      {view.acknowledgedByMe ? (
        <Text accessibilityLiveRegion="polite">
          You accepted this notice. Waiting for the other grown-up.
        </Text>
      ) : null}
      {view.acknowledgedByPeer ? (
        <Text accessibilityLiveRegion="polite">
          The other grown-up accepted this notice. Waiting for you.
        </Text>
      ) : null}
      {expired ? (
        <Text accessibilityLiveRegion="assertive">{chapterBoundaryExpiredMessage}</Text>
      ) : null}
      {!view.acknowledgedByMe && (canAcknowledge || acknowledging) ? (
        <View
          ref={acceptRef}
          testID="chapter-notice-accept"
          collapsable={false}
          onLayout={onLayout}
        >
          <Button
            loading={state.pending === "acknowledge"}
            loadingLabel="Saving your acknowledgment…"
            onPress={onAcknowledge}
          >
            I understand the recording notice
          </Button>
        </View>
      ) : null}
      {!view.acknowledgedByMe && !canAcknowledge && !acknowledging && !expired ? (
        <Text accessibilityLiveRegion="polite">
          The accept button appears after the notice is shown in the foreground and the assistive
          notice has been requested.
        </Text>
      ) : null}
    </>
  );
}

function announcementStatus(state: ChapterBoundaryState): string {
  switch (state.announcement) {
    case "requested":
      return "Assistive notice requested from this phone's accessibility settings.";
    case "requesting":
      return "Requesting the assistive notice…";
    case "failed":
      return chapterBoundaryAssistiveFailedMessage;
    case "idle":
      return "The assistive notice will be requested after the recording notice appears.";
  }
}

const styles = StyleSheet.create({
  notice: { borderWidth: 1, borderRadius: 20, padding: 16, gap: 10 },
  modal: { flex: 1 },
  viewport: { flex: 1 },
  content: { padding: 20, gap: 12 },
  copy: { gap: 10 },
  stop: { paddingHorizontal: 20, paddingVertical: 12 },
});
