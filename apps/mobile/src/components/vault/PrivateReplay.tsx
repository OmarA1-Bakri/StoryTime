import { type ChapterVaultEntry } from "@storytime/validators/src/chapterVault";
import { useVideoPlayer, VideoView } from "expo-video";
import { requireOptionalNativeModule } from "expo";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { AppState, Image, Platform, StyleSheet } from "react-native";
import { canReviewContinuation } from "../../lib/chapterContinuation";
import {
  captionAt,
  openPrivateReplay,
  playbackRenewalDelay,
  replayThumbnailUrl,
  replayThumbnailUri,
  reportReplayPlayback,
  type PlaybackResult,
  type PlaybackReportTransport,
} from "../../lib/chapterVault";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { ChapterContinuation } from "./ChapterContinuation";
import { VaultLoading } from "./VaultRoute";

type ReadyReplay = Extract<ChapterVaultEntry, { status: "READY" }>["replay"];
type ReadyPlayback = Extract<PlaybackResult, { kind: "ready" }>;
type ReplayTransport = PlaybackReportTransport & {
  fetchThumbnail(
    id: string,
    url: string,
    authorization: string,
    playbackId: string,
  ): Promise<string | null>;
};
let thumbnailSequence = 0;
const progressIntervalSeconds = 0.1;
const maximumSampleGapSeconds = 0.5;
type PlaybackState = PlaybackResult | { kind: "idle" | "opening" | "renewing" | "ended" };

type PrivateReplayProps = {
  chapterId: string;
  replay: ReadyReplay;
  getBearer: () => Promise<string | null>;
  checkAccess: () => void;
};

export function PrivateReplay(props: PrivateReplayProps) {
  if (!canReviewContinuation({ status: "READY", replay: props.replay })) {
    return <ReplayPlayback key={props.chapterId} {...props} />;
  }
  return (
    <ChapterContinuation chapterId={props.chapterId}>
      <ReplayPlayback key={props.chapterId} {...props} />
    </ChapterContinuation>
  );
}

function ReplayPlayback({ chapterId, replay, getBearer, checkAccess }: PrivateReplayProps) {
  const [state, setState] = useState<PlaybackState>({ kind: "idle" });
  const [showCaptions, setShowCaptions] = useState(true);
  const playhead = useRef(0);
  const shouldPlay = useRef(true);
  const active = useRef(false);
  const currentRequest = useRef<AbortController | null>(null);
  const currentPlayback = useRef<ReadyPlayback | null>(null);
  const reportAttempted = useRef(false);

  useLayoutEffect(() => {
    active.current = AppState.currentState === "active";
    const deactivate = () => {
      // Android blur can leave AppState.currentState active until after a renewal timer fires.
      // VaultRoute mounts a fresh player on foreground entry.
      active.current = false;
      currentPlayback.current = null;
      currentRequest.current?.abort();
    };
    const appState = AppState.addEventListener("change", (next) => {
      if (next !== "active") deactivate();
    });
    const appBlur =
      Platform.OS === "android" ? AppState.addEventListener("blur", deactivate) : null;
    return () => {
      deactivate();
      appState.remove();
      appBlur?.remove();
    };
  }, []);

  const { canPlay, durationMs, captionCueCount, sizeBytes } = replay;
  const open = useCallback(
    (renewing: boolean) => {
      if (!active.current || AppState.currentState !== "active") return;
      currentPlayback.current = null;
      currentRequest.current?.abort();
      const controller = new AbortController();
      currentRequest.current = controller;
      if (!renewing) shouldPlay.current = true;
      setState({ kind: renewing ? "renewing" : "opening" });
      void openPrivateReplay({
        chapterId,
        replay: { canPlay, durationMs, captionCueCount, sizeBytes },
        getBearer,
        signal: controller.signal,
        apiBaseUrl: process.env.EXPO_PUBLIC_STORYTIME_API_URL,
        allowLoopback: __DEV__,
      }).then((result) => {
        if (active.current && !controller.signal.aborted && currentRequest.current === controller) {
          currentRequest.current = null;
          currentPlayback.current = result.kind === "ready" ? result : null;
          if (result.kind === "denied" || result.kind === "expired") playhead.current = 0;
          setState(result);
        }
      });
    },
    [chapterId, canPlay, durationMs, captionCueCount, sizeBytes, getBearer],
  );

  useLayoutEffect(() => {
    if (state.kind !== "ready") return;
    const timeout = setTimeout(
      () => open(true),
      playbackRenewalDelay(state.deadline, performance.now()),
    );
    return () => clearTimeout(timeout);
  }, [open, state]);

  function closePlayback() {
    currentPlayback.current = null;
    currentRequest.current?.abort();
    currentRequest.current = null;
    playhead.current = 0;
    setState({ kind: "idle" });
  }

  switch (state.kind) {
    case "idle":
    case "ended":
      return (
        <Button onPress={() => open(false)}>
          {state.kind === "ended" ? "Watch again" : "Play private replay"}
        </Button>
      );
    case "opening":
    case "renewing":
      return (
        <>
          <VaultLoading>
            {state.kind === "opening" ? "Opening the private replay…" : "Renewing playback access…"}
          </VaultLoading>
          <Button tone="secondary" onPress={closePlayback}>
            Cancel playback
          </Button>
        </>
      );
    case "ready":
      return (
        <>
          <ReplayVideo
            key={state.deadline}
            playback={state}
            showCaptions={showCaptions}
            toggleCaptions={() => setShowCaptions((value) => !value)}
            position={playhead.current}
            autoplay={shouldPlay.current}
            updatePosition={(position) => {
              playhead.current = position;
            }}
            updatePlaying={(playing) => {
              shouldPlay.current = playing;
            }}
            claimReport={() => {
              if (currentPlayback.current !== state || reportAttempted.current) return false;
              reportAttempted.current = true;
              return true;
            }}
            onError={() => {
              currentPlayback.current = null;
              setState({ kind: "unavailable" });
            }}
            onEnd={() => {
              currentPlayback.current = null;
              playhead.current = 0;
              setState({ kind: "ended" });
            }}
          />
          <Button tone="secondary" onPress={closePlayback}>
            Close player
          </Button>
        </>
      );
    case "denied":
      return (
        <>
          <Text accessibilityRole="alert">
            This replay is no longer available to this adult session.
          </Text>
          <Button tone="secondary" onPress={checkAccess}>
            Check access again
          </Button>
        </>
      );
    case "expired":
    case "limited":
    case "cancelled":
    case "unavailable":
      return (
        <>
          <Text accessibilityRole="alert">
            {state.kind === "expired"
              ? "Playback access expired. Reopen the replay to continue."
              : state.kind === "limited"
                ? "Playback is temporarily limited. Try again in a moment."
                : "Playback stopped. Check your connection and try again."}
          </Text>
          <Button onPress={() => open(false)}>Try replay again</Button>
        </>
      );
  }
}

function ReplayVideo({
  playback,
  showCaptions,
  toggleCaptions,
  position,
  autoplay,
  updatePosition,
  updatePlaying,
  claimReport,
  onError,
  onEnd,
}: {
  playback: ReadyPlayback;
  showCaptions: boolean;
  toggleCaptions: () => void;
  position: number;
  autoplay: boolean;
  updatePosition: (position: number) => void;
  updatePlaying: (playing: boolean) => void;
  claimReport: () => boolean;
  onError: () => void;
  onEnd: () => void;
}) {
  const player = useVideoPlayer(playback.source, (instance) => {
    instance.timeUpdateEventInterval = progressIntervalSeconds;
    instance.showNowPlayingNotification = false;
    instance.staysActiveInBackground = false;
    if (Platform.OS === "ios") instance.allowsExternalPlayback = false;
  });
  const [caption, setCaption] = useState(() => captionAt(playback.captions, position));
  const [ready, setReady] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const dismissPreview = useRef<(() => void) | null>(null);
  const initial = useRef({ position, autoplay });
  const handlers = useRef({ updatePosition, updatePlaying, claimReport, onError, onEnd });
  useLayoutEffect(() => {
    handlers.current = { updatePosition, updatePlaying, claimReport, onError, onEnd };
  }, [updatePosition, updatePlaying, claimReport, onError, onEnd]);

  useLayoutEffect(() => {
    let started = false;
    let stopped = false;
    let ended = false;
    let playingNow = false;
    let previousSample: { position: number; time: number } | null = null;
    let advancingSamples = 0;
    let attempted = false;
    const report = new AbortController();
    const id = "preview_" + ++thumbnailSequence;
    let transport: ReplayTransport | null = null;
    let dismissed = false;
    function resetProgress() {
      previousSample = null;
      advancingSamples = 0;
    }
    function observeProgress(position: number, now: number) {
      if (attempted || report.signal.aborted) return;
      if (
        ended ||
        !playingNow ||
        !player.playing ||
        player.status !== "readyToPlay" ||
        AppState.currentState !== "active" ||
        !Number.isFinite(position) ||
        position < 0
      ) {
        resetProgress();
        return;
      }

      const previous = previousSample;
      previousSample = { position, time: now };
      if (!previous) return;
      // Expo's native controls do not emit a seek event. Discard gaps and jumps that
      // are inconsistent with elapsed monotonic time and the current playback rate.
      const elapsed = (now - previous.time) / 1000;
      const moved = position - previous.position;
      const expected = elapsed * player.playbackRate;
      const tolerance = Math.min(0.075, expected / 2);
      if (
        elapsed <= 0 ||
        elapsed > maximumSampleGapSeconds ||
        moved <= 0 ||
        !Number.isFinite(expected) ||
        Math.abs(moved - expected) > tolerance
      ) {
        advancingSamples = 0;
        return;
      }
      advancingSamples++;
      if (advancingSamples < 2) return;
      attempted = true;
      if (handlers.current.claimReport()) {
        void reportReplayPlayback(playback, transport, report.signal);
      }
    }
    function dismiss() {
      if (dismissed) return;
      dismissed = true;
      setPreview(null);
      try {
        transport?.cancel(id);
      } catch {
        // Late results still fail the local dismissal check.
      }
    }
    dismissPreview.current = dismiss;
    async function loadPreview() {
      const { source, deadline } = playback;
      const allowed = () =>
        !dismissed && AppState.currentState === "active" && performance.now() < deadline;
      const url = replayThumbnailUrl(source);
      if (!url || !allowed()) return;
      try {
        if (!transport) return;
        const image = await transport.fetchThumbnail(
          id,
          url,
          source.headers.Authorization,
          source.headers["x-storytime-playback-id"],
        );
        if (allowed()) setPreview(replayThumbnailUri(image));
      } catch {
        // Optional derivative. Never retry using a redirect-following JS request.
      }
    }
    function stop() {
      if (stopped) return;
      stopped = true;
      resetProgress();
      report.abort();
      dismiss();
      player.pause();
      player.replace(null, true);
    }
    function statusChanged() {
      if (stopped) return;
      if (player.status !== "readyToPlay") resetProgress();
      if (player.status === "error") {
        stop();
        handlers.current.onError();
      } else if (player.status === "readyToPlay" && !started) {
        started = true;
        if (AppState.currentState !== "active" || performance.now() >= playback.deadline) {
          stop();
          handlers.current.onError();
          return;
        }
        if (initial.current.position > 0) player.currentTime = initial.current.position;
        if (initial.current.autoplay) player.play();
        setReady(true);
      }
    }
    const status = player.addListener("statusChange", statusChanged);
    const time = player.addListener("timeUpdate", ({ currentTime }) => {
      const now = performance.now();
      if (!stopped && now >= playback.deadline) {
        stop();
        return;
      }
      if (started && !stopped && !ended) {
        observeProgress(currentTime, now);
        if (Number.isFinite(currentTime)) {
          handlers.current.updatePosition(currentTime);
          setCaption(captionAt(playback.captions, currentTime));
        }
      }
    });
    const playing = player.addListener("playingChange", ({ isPlaying }) => {
      if (playingNow !== isPlaying) resetProgress();
      playingNow = isPlaying;
      if (started && !stopped && !ended) handlers.current.updatePlaying(isPlaying);
    });
    const rate = player.addListener("playbackRateChange", resetProgress);
    const source = player.addListener("sourceChange", ({ source: nativeSource }) => {
      resetProgress();
      const { uri, headers } = playback.source;
      if (
        typeof nativeSource !== "object" ||
        nativeSource?.uri !== uri ||
        nativeSource.headers?.Authorization !== headers.Authorization ||
        nativeSource.headers?.["x-storytime-playback-id"] !== headers["x-storytime-playback-id"]
      ) {
        report.abort();
      }
    });
    const end = player.addListener("playToEnd", () => {
      if (stopped || ended) return;
      ended = true;
      resetProgress();
      handlers.current.onEnd();
    });
    const appState = AppState.addEventListener("change", (next) => {
      if (next !== "active") stop();
    });
    const appBlur = Platform.OS === "android" ? AppState.addEventListener("blur", stop) : null;
    try {
      transport = requireOptionalNativeModule<ReplayTransport>("StoryTimeThumbnail");
    } catch {
      // Playback remains available on builds without the optional native bridge.
    }
    statusChanged();
    void loadPreview();
    return () => {
      stop();
      status.remove();
      time.remove();
      playing.remove();
      rate.remove();
      source.remove();
      end.remove();
      appState.remove();
      appBlur?.remove();
    };
  }, [playback, player]);

  return (
    <>
      {!ready ? <VaultLoading>Loading video…</VaultLoading> : null}
      {preview ? (
        <Image
          accessible={false}
          source={{ uri: preview, cache: "reload" }}
          style={styles.preview}
          onError={() => dismissPreview.current?.()}
        />
      ) : null}
      <VideoView
        onFirstFrameRender={() => dismissPreview.current?.()}
        player={player}
        style={styles.video}
        contentFit="contain"
        nativeControls={ready}
        allowsFullscreen={false}
        allowsPictureInPicture={false}
        startsPictureInPictureAutomatically={false}
        allowsVideoFrameAnalysis={false}
        useExoShutter
        accessibilityLabel="Private chapter video"
      />
      {playback.captions.length ? (
        <>
          <Button
            tone="secondary"
            accessibilityState={{ expanded: showCaptions }}
            onPress={toggleCaptions}
          >
            {showCaptions ? "Hide caption text" : "Show caption text"}
          </Button>
          {showCaptions ? <Text accessibilityLiveRegion="polite">{caption}</Text> : null}
        </>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  preview: { width: "100%", maxWidth: 320, aspectRatio: 16 / 9, alignSelf: "center" },
  video: { width: "100%", aspectRatio: 16 / 9, backgroundColor: "#000" },
});
