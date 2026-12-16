import type { PlaybackGrant } from "./model";

const maxSampleGapMs = 2000;
const mediaTimeTolerance = 0.05;

function coversProgress(played: TimeRanges, from: number, to: number) {
  for (let index = 0; index < played.length; index++) {
    const start = played.start(index);
    const end = played.end(index);
    if (
      start <= from + mediaTimeTolerance &&
      end >= to - mediaTimeTolerance &&
      Math.min(end, to) > Math.max(start, from)
    ) {
      return true;
    }
  }
  return false;
}

export function watchPlaybackProgress(
  video: HTMLVideoElement,
  base: string,
  getGrant: () => PlaybackGrant | null,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  let previous: { at: number; position: number; grant: PlaybackGrant } | undefined;
  let advances = 0;
  let attempted = false;

  function reset() {
    previous = undefined;
    advances = 0;
  }

  async function report(remaining: number) {
    try {
      await fetch(base + "/played", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.min(5000, Math.ceil(remaining))),
        ]),
      });
    } catch {
      // Reporting is best effort. The player's recovery still follows media and grant failures.
    }
  }

  function sample() {
    if (attempted || signal.aborted) return;
    const grant = getGrant();
    const at = performance.now();
    const position = video.currentTime;
    const rate = video.playbackRate;
    if (
      !grant ||
      at >= grant.deadline ||
      document.visibilityState !== "visible" ||
      video.paused ||
      video.seeking ||
      video.ended ||
      video.readyState < video.HAVE_CURRENT_DATA ||
      !Number.isFinite(position) ||
      position < 0 ||
      !Number.isFinite(rate) ||
      rate <= 0
    ) {
      reset();
      return;
    }

    const prior = previous;
    previous = { at, position, grant };
    const elapsed = prior ? at - prior.at : 0;
    const expected = (elapsed / 1000) * rate;
    if (
      prior?.grant !== grant ||
      elapsed <= 0 ||
      elapsed > maxSampleGapMs ||
      position <= prior.position ||
      position - prior.position > expected + Math.min(expected, mediaTimeTolerance) ||
      !coversProgress(video.played, prior.position, position)
    ) {
      advances = 0;
      return;
    }

    advances++;
    if (advances === 2) {
      attempted = true;
      void report(grant.deadline - at);
    }
  }

  video.addEventListener("timeupdate", sample, { signal });
  for (const event of [
    "play",
    "playing",
    "pause",
    "waiting",
    "seeking",
    "seeked",
    "ended",
    "emptied",
    "ratechange",
  ]) {
    video.addEventListener(event, reset, { signal });
  }
  video.addEventListener("error", stop, { signal });
  document.addEventListener("visibilitychange", reset, { signal });
  window.addEventListener("pagehide", reset, { signal });
  return stop;
}
