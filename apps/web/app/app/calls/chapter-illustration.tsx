"use client";

import { useEffect, useState } from "react";
import type { ChapterTurnsView } from "./chapter-turns";

const maxImageBytes = 4 * 1024 * 1024;
const artTitle = {
  garden: "The lantern garden",
  ocean: "The moonlit cove",
  stars: "The star trail",
};

type IllustrationRequest = { callId: string; participantSid: string; sceneVersion: number };
type LocalImage = { bindingKey: string; url: string; decoded: boolean; release: () => void };

export function ChapterIllustration({
  request,
  scene,
  bindingKey,
}: {
  request: IllustrationRequest | null;
  scene: ChapterTurnsView["scene"];
  bindingKey: string;
}) {
  const [loadedImage, setImage] = useState<LocalImage | null>(null);
  const callId = request?.callId;
  const participantSid = request?.participantSid;
  const sceneVersion = request?.sceneVersion;

  useEffect(() => {
    if (callId === undefined || participantSid === undefined || sceneVersion === undefined) return;
    const abort = new AbortController();
    let objectUrl: string | null = null;
    const release = () => {
      if (objectUrl === null) return;
      const url = objectUrl;
      objectUrl = null;
      URL.revokeObjectURL(url);
      setImage((current) => (current?.url === url ? null : current));
    };

    async function load() {
      try {
        const response = await fetch("/api/chapter-illustration", {
          method: "POST",
          mode: "same-origin",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callId, participantSid, sceneVersion }),
          signal: abort.signal,
        });
        if (
          abort.signal.aborted ||
          response.status !== 200 ||
          response.redirected ||
          response.headers.get("content-type") !== "image/webp"
        ) {
          void response.body?.cancel().catch(() => undefined);
          return;
        }
        const blob = await response.blob();
        if (abort.signal.aborted || blob.size === 0 || blob.size > maxImageBytes) return;
        objectUrl = URL.createObjectURL(blob);
        setImage({ bindingKey, url: objectUrl, decoded: false, release });
      } catch {
        // The approved catalogue art stays visible when private bytes are unavailable.
      }
    }

    void load();
    return () => {
      abort.abort();
      release();
    };
  }, [bindingKey, callId, participantSid, sceneVersion]);

  // Hide old bytes in the render that changes authority, before the effect releases the URL.
  const image = loadedImage?.bindingKey === bindingKey ? loadedImage : null;
  const showPrivate = image?.decoded;
  return (
    <figure className="calls-turn-picture">
      {showPrivate ? null : (
        <div className="calls-turn-art" data-art={scene?.art ?? "waiting"} aria-hidden="true">
          <span className="calls-turn-orb" />
          <span className="calls-turn-landscape" />
          <span className="calls-turn-details" />
        </div>
      )}
      {image ? (
        // eslint-disable-next-line @next/next/no-img-element -- Private object URLs stay in this document.
        <img
          key={image.url}
          className="calls-turn-private-art"
          src={image.url}
          alt=""
          hidden={!showPrivate}
          onLoad={() =>
            setImage((current) =>
              current?.url === image.url ? { ...current, decoded: true } : current,
            )
          }
          onError={image.release}
        />
      ) : null}
      <figcaption aria-live="polite" aria-atomic="true">
        {scene ? (
          <>
            {showPrivate ? null : <strong>{artTitle[scene.art]}</strong>}
            <span>{scene.caption}</span>
            {scene.fallback ? <small>Showing a backup sample illustration.</small> : null}
          </>
        ) : (
          <span>The first sample picture appears after a submitted turn.</span>
        )}
      </figcaption>
    </figure>
  );
}
