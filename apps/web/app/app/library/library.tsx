"use client";
import Link from "next/link";
import { useAuth } from "@clerk/nextjs";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { readChapter, readVault } from "./actions";
import { ChapterContinuation } from "./continuation";
import { ChapterDeletionControl, deletionText } from "./deletion";
import { Player } from "./player";
import { VaultStorage } from "./VaultStorage";
import { reconcileDeletion, watchVault, type Entry, type Selection, type Snapshot } from "./model";

const statuses = {
  PROCESSING: "Preparing replay",
  RECOVERABLE_FAILURE: "Replay needs recovery",
  DELETING: "Being deleted",
  READY: "Ready",
};
function bytes(n: number) {
  if (n > 0 && n < 100000) return "<0.1 MB";
  return new Intl.NumberFormat("en", { maximumFractionDigits: 1 }).format(n / 1000000) + " MB";
}
function Chapter({ entry }: { entry: Entry }) {
  const seconds = Math.floor((entry.replay?.durationMs ?? 0) / 1000);
  return (
    <>
      <strong>
        Chapter ·{" "}
        {new Date(entry.createdAt).toLocaleString("en", {
          dateStyle: "medium",
          timeStyle: "short",
        })}
      </strong>
      <span>
        {statuses[entry.status]}
        {entry.replay
          ? " · " +
            Math.floor(seconds / 60) +
            ":" +
            String(seconds % 60).padStart(2, "0") +
            " · " +
            bytes(entry.replay.sizeBytes)
          : ""}
      </span>
    </>
  );
}

type Props = { sessionId: string; chapterId?: string };
export function Library({ sessionId, chapterId }: Props) {
  const auth = useAuth();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const check = () => setVisible(!document.hidden && navigator.onLine);
    const hide = () => setVisible(false);
    check();
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", check);
    window.addEventListener("online", check);
    window.addEventListener("offline", hide);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("online", check);
      window.removeEventListener("offline", hide);
    };
  }, []);
  return (
    <main className="vault">
      <nav aria-label="Library navigation">
        <Link href="/app" prefetch={false}>
          ← Adult workspace
        </Link>
        {chapterId ? (
          <Link href="/app/library" prefetch={false}>
            All chapters
          </Link>
        ) : (
          <Link href="/app/calls" prefetch={false}>
            Calls
          </Link>
        )}
      </nav>
      <header>
        <p>StoryTime · Private Vault</p>
        <h1>{chapterId ? "Chapter replay" : "Story library"}</h1>
      </header>
      {!auth.isLoaded ? (
        <p role="status">Checking adult session…</p>
      ) : !auth.isSignedIn || sessionId !== auth.sessionId ? (
        <p role="alert">Your session changed. Reload to sign in again.</p>
      ) : !visible ? (
        <p role="status">Open this page online to check access.</p>
      ) : (
        <Shelf
          key={sessionId + ":" + (chapterId ?? "list")}
          sessionId={sessionId}
          chapterId={chapterId}
        />
      )}
    </main>
  );
}
function Shelf({ sessionId, chapterId }: Props) {
  const [selection, select] = useState<Selection>({ chapterId });
  const [snapshot, setSnapshot] = useState<Snapshot>({ kind: "loading" });
  const [playbackSuspended, suspendPlayback] = useState(false);
  const [startingContinuation, setStartingContinuation] = useState(false);
  const quarantine = useRef<Snapshot | undefined>(undefined);
  const focusDeletion = useRef(false);
  const deletionHeading = useRef<HTMLHeadingElement>(null);
  const stop = useRef(() => {});

  const publish = useCallback((value: Snapshot) => {
    const next = reconcileDeletion(quarantine.current, value);
    if (next.kind === "deletion" || (next.kind === "detail" && next.entry.status === "DELETING"))
      quarantine.current = next;
    setSnapshot(next);
  }, []);

  useLayoutEffect(() => {
    stop.current = watchVault(
      () => (chapterId ? readChapter(sessionId, chapterId) : readVault(sessionId, selection)),
      publish,
    );
    return () => stop.current();
  }, [sessionId, chapterId, selection, publish]);

  useLayoutEffect(() => {
    if (focusDeletion.current && deletionHeading.current) {
      focusDeletion.current = false;
      deletionHeading.current.focus();
    }
  }, [snapshot.kind]);

  const fail = useCallback(
    (denied: boolean) => {
      stop.current();
      setSnapshot({ kind: denied ? "denied" : "unavailable" });
      if (!chapterId) return;
      // A failed range, caption load or renewal can be the first signal of quarantine.
      stop.current = watchVault(
        () => readChapter(sessionId, chapterId),
        (value) => {
          if (
            value.kind === "deletion" ||
            (value.kind === "detail" && value.entry.status === "DELETING")
          )
            publish(value);
          else stop.current();
        },
      );
    },
    [chapterId, sessionId, publish],
  );

  function navigate(next: Selection) {
    stop.current();
    setSnapshot({ kind: "loading" });
    select(next);
  }
  switch (snapshot.kind) {
    case "loading":
      return <p role="status">Opening your library…</p>;
    case "denied":
    case "unavailable":
      return (
        <section>
          <p role="alert">
            {snapshot.kind === "denied"
              ? "Access unavailable. Check your adult account and registered browser."
              : "We couldn’t load this chapter or library. Check your connection."}
          </p>
          <div className="vault-controls">
            <button onClick={() => navigate({ ...selection })}>Try again</button>
            <Link href="/app/calls" prefetch={false}>
              Browser registration
            </Link>
          </div>
        </section>
      );
    case "deletion":
      return (
        <article>
          <h2 ref={deletionHeading} tabIndex={-1}>
            Chapter deletion
          </h2>
          <p role="status">{deletionText[snapshot.status.status]}</p>
          {snapshot.status.status !== "completed" && (
            <div className="vault-controls">
              <button type="button" onClick={() => navigate({ ...selection })}>
                Refresh deletion status
              </button>
            </div>
          )}
        </article>
      );
    case "detail": {
      const { entry } = snapshot;
      return (
        <article>
          <div className="vault-row" role="status">
            <Chapter entry={entry} />
          </div>
          {entry.status === "READY" &&
          entry.replay?.canPlay &&
          !playbackSuspended &&
          !startingContinuation ? (
            <Player
              key={entry.profileId + ":" + entry.updatedAt}
              chapterId={entry.chapterId}
              captions={entry.replay.captionCueCount > 0}
              onFailure={fail}
            />
          ) : (
            <p>
              {entry.status === "PROCESSING"
                ? "This page updates as your replay is prepared."
                : entry.status === "RECOVERABLE_FAILURE"
                  ? "Processing was interrupted. Check again after recovery."
                  : playbackSuspended
                    ? "Playback is paused while we check the deletion request."
                    : startingContinuation
                      ? "Playback is stopped while the new call is created."
                      : "Playback is unavailable."}
            </p>
          )}
          {entry.status === "READY" && entry.replay?.canPlay && !playbackSuspended ? (
            <ChapterContinuation
              key={entry.chapterId}
              sessionId={sessionId}
              chapterId={entry.chapterId}
              setStarting={setStartingContinuation}
            />
          ) : null}
          {entry.status !== "DELETING" && !startingContinuation ? (
            <ChapterDeletionControl
              chapterId={entry.chapterId}
              sessionId={sessionId}
              suspendPlayback={suspendPlayback}
              onSaved={(result) => {
                stop.current();
                focusDeletion.current = true;
                publish(result);
                select({ ...selection });
              }}
            />
          ) : null}
        </article>
      );
    }
    case "list": {
      const { page, storage, scope, scopes } = snapshot;
      return (
        <>
          {scopes.length > 1 ? (
            <label>
              Family space{" "}
              <select
                value={scopes.findIndex(
                  (s) => s.familyId === scope?.familyId && s.profileId === scope.profileId,
                )}
                onChange={(event) => navigate({ scope: scopes[Number(event.target.value)] })}
              >
                {scopes.map((s, i) => (
                  <option key={i} value={i}>
                    {s.profileId ? "Shared profile" : "Family"} {i + 1}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <VaultStorage scope={scope} storage={storage} />
          {page?.page.length ? (
            <ul>
              {page.page.map((entry) => (
                <li key={entry.chapterId}>
                  <Link
                    className="vault-row"
                    href={"/app/library/" + encodeURIComponent(entry.chapterId)}
                    prefetch={false}
                  >
                    <Chapter entry={entry} />
                    <span aria-hidden="true">→</span>
                  </Link>
                  {entry.status === "READY" && entry.replay?.canPlay ? (
                    <ChapterContinuation sessionId={sessionId} chapterId={entry.chapterId} />
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p role="status">No saved chapters here yet.</p>
          )}
          <div className="vault-controls">
            {selection.cursor ? (
              <button onClick={() => navigate({ scope })}>Newest chapters</button>
            ) : null}
            {page && !page.isDone ? (
              <button onClick={() => navigate({ scope, cursor: page.continueCursor })}>
                Older chapters
              </button>
            ) : null}
          </div>
        </>
      );
    }
  }
}
