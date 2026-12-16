"use client";
import { useLayoutEffect, useRef, useState } from "react";
import { watchPlayback, type PlaybackGrant } from "./model";
import { watchPlaybackProgress } from "./playbackProgress";

type PlayerProps = {
  chapterId: string;
  captions: boolean;
  onFailure: (denied: boolean) => void;
};

export function Player(props: PlayerProps) {
  // A chapter change must drop the old grant before rendering either media URL.
  return <ChapterPlayer key={props.chapterId} {...props} />;
}

function ChapterPlayer({ chapterId, captions, onFailure }: PlayerProps) {
  const base = "/api/replay/" + encodeURIComponent(chapterId);
  const [ready, setReady] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const grant = useRef<PlaybackGrant | null>(null);
  const [show, setShow] = useState(true);
  useLayoutEffect(() => {
    const stop = watchPlayback(
      base,
      () => setReady(true),
      onFailure,
      (next) => {
        grant.current = next;
      },
    );
    return () => {
      grant.current = null;
      stop();
    };
  }, [base, onFailure]);

  useLayoutEffect(() => {
    const el = video.current;
    if (!el) return;
    const sync = () => setShow(el.textTracks[0]?.mode === "showing");
    el.textTracks.addEventListener("change", sync);
    const stopProgress = watchPlaybackProgress(el, base, () => grant.current);
    // Unload even detached players, including buffered media and active cues.
    return () => {
      stopProgress();
      el.textTracks.removeEventListener("change", sync);
      el.pause();
      el.querySelector("track")?.removeAttribute("src");
      el.removeAttribute("poster");
      el.removeAttribute("src");
      el.load();
    };
  }, [base, ready]);
  if (!ready) return <p role="status">Checking replay access…</p>;
  function seek(delta: number) {
    const el = video.current;
    if (el && Number.isFinite(el.duration))
      el.currentTime = Math.max(0, Math.min(el.duration, el.currentTime + delta));
  }
  return (
    <section aria-label="Private replay">
      <video
        ref={video}
        controls
        playsInline
        preload="metadata"
        controlsList="nodownload noremoteplayback"
        disablePictureInPicture
        disableRemotePlayback
        aria-label="Chapter replay"
        poster={base + "/thumbnail"}
        src={base + "/video"}
        onError={() => onFailure(false)}
      >
        {captions ? (
          <track
            kind="captions"
            label="English"
            srcLang="en"
            src={base + "/captions"}
            default
            onError={() => onFailure(false)}
          />
        ) : null}
      </video>
      <div className="vault-controls">
        <button onClick={() => seek(-10)}>Back 10 seconds</button>
        <button onClick={() => seek(10)}>Forward 10 seconds</button>
        {captions ? (
          <button
            onClick={() => {
              const track = video.current?.textTracks[0];
              if (track) track.mode = show ? "disabled" : "showing";
            }}
          >
            {show ? "Hide captions" : "Show captions"}
          </button>
        ) : null}
      </div>
      <p>Family voices and reactions are recorded. Story scenes and captions are AI-assisted.</p>
    </section>
  );
}
