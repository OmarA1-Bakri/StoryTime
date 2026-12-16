const sources = ["camera", "microphone"] as const;
export type LobbyMediaSource = (typeof sources)[number];

type LobbyMedia = {
  enable: (source: LobbyMediaSource, mayPublish: () => boolean) => Promise<void>;
  stop: (source: LobbyMediaSource) => void;
  disable: (source: LobbyMediaSource) => Promise<void>;
  onLateFailure: () => void;
};

/** Owns every capture request for one adult lobby participant. */
export function createLobbyHandoffMedia(media: LobbyMedia) {
  const allowed = new Map<LobbyMediaSource, symbol>();
  const changes = new Map<LobbyMediaSource, Promise<void>>();
  let started = false;
  let pending = false;
  let disposed = false;
  let pauseAttempt: Promise<void> | undefined;
  let pauseWork: Promise<void> | undefined;
  let latePublications = 0;

  function setEnabled(source: LobbyMediaSource, enabled: boolean): Promise<void> {
    if (disposed || pending || pauseWork || changes.has(source)) return Promise.resolve();
    const capture = Symbol();
    if (enabled) allowed.set(source, capture);
    else allowed.delete(source);
    const work = Promise.resolve()
      .then(async () => {
        if (!enabled) {
          await media.disable(source);
          return;
        }
        const mayPublish = () => !disposed && !pending && allowed.get(source) === capture;
        if (mayPublish()) await media.enable(source, mayPublish);
      })
      .catch((error: unknown) => {
        allowed.delete(source);
        throw error;
      })
      .finally(() => changes.delete(source));
    changes.set(source, work);
    return work;
  }

  async function silence() {
    const results = await Promise.allSettled(sources.map((source) => media.disable(source)));
    if (results.some((result) => result.status === "rejected")) {
      throw new Error("The nearby lobby media could not be paused");
    }
  }

  function pause(): Promise<void> {
    if (disposed) return Promise.reject(new Error("The nearby lobby changed"));
    if (pauseAttempt) return pauseAttempt;
    pending = true;
    started = true;
    allowed.clear();
    if (!pauseWork) {
      // Stop capture immediately even if LiveKit is still waiting on signaling.
      const stopped = stopCapture();
      const inFlight = [...changes.values()];
      pauseWork = Promise.resolve()
        .then(async () => {
          await Promise.allSettled(inFlight);
          let observed: number;
          do {
            observed = latePublications;
            await silence();
          } while (observed !== latePublications && !disposed);
          if (disposed) throw new Error("The nearby lobby changed");
          if (!stopped) throw new Error("The nearby lobby media could not be paused");
        })
        .finally(() => {
          pauseWork = undefined;
        });
    }
    pauseAttempt = pauseWork;
    return pauseAttempt;
  }

  function stopCapture(): boolean {
    let stopped = true;
    for (const source of sources) {
      try {
        media.stop(source);
      } catch {
        stopped = false;
      }
    }
    return stopped;
  }

  return {
    async start() {
      if (started || pending || disposed) return;
      started = true;
      await Promise.all(sources.map((source) => setEnabled(source, true)));
    },
    setEnabled,
    pause,
    setPending(next: boolean) {
      if (next) {
        // The registered barrier observes this same result before sending the mutation.
        void pause().catch(() => {});
      } else {
        pending = false;
        pauseAttempt = undefined;
      }
    },
    handlePublication(source: LobbyMediaSource) {
      if (allowed.has(source) && !pending && !disposed) return;
      media.stop(source);
      latePublications++;
      if (!pauseWork && !disposed) void media.disable(source).catch(media.onLateFailure);
    },
    dispose() {
      disposed = true;
      allowed.clear();
      stopCapture();
    },
  };
}
