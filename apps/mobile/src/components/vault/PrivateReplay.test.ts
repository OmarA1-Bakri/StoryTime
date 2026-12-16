import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openPrivateReplay, type PlaybackResult } from "../../lib/chapterVault";
import { PrivateReplay } from "./PrivateReplay";

type Effect = {
  deps: readonly unknown[];
  cleanup?: () => void;
};

const fixture = vi.hoisted(() => ({
  native: vi.fn(),
  listeners: new Map<string, Set<(state: string) => void>>(),
  videoListeners: new Map<string, Set<(payload: unknown) => void>>(),
  playerState: { playing: false, playbackRate: 1 },
  appState: "active",
  play: vi.fn(),
  slots: [] as unknown[],
  cursor: 0,
  effects: new Map<number, Effect>(),
  commits: [] as (() => void)[],
}));

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof React>();
  return {
    ...original,
    useCallback: <T>(callback: T) => callback,
    useState: <T>(initial: T | (() => T)) => {
      const index = fixture.cursor++;
      if (!(index in fixture.slots))
        fixture.slots[index] = initial instanceof Function ? initial() : initial;
      return [
        fixture.slots[index],
        (next: T | ((value: T) => T)) => {
          fixture.slots[index] = next instanceof Function ? next(fixture.slots[index] as T) : next;
        },
      ];
    },
    useRef: <T>(current: T) => {
      const index = fixture.cursor++;
      if (!(index in fixture.slots)) fixture.slots[index] = { current };
      return fixture.slots[index];
    },
    useLayoutEffect: (run: () => void | (() => void), deps: readonly unknown[]) => {
      const index = fixture.cursor++;
      const previous = fixture.effects.get(index);
      if (previous && deps.every((value, i) => Object.is(previous.deps[i], value))) return;
      fixture.commits.push(() => {
        previous?.cleanup?.();
        fixture.effects.set(index, { deps, cleanup: run() ?? undefined });
      });
    },
  };
});
vi.mock("expo", () => ({ requireOptionalNativeModule: fixture.native }));
vi.mock("expo-video", () => {
  const player = {
    status: "readyToPlay",
    play: fixture.play,
    pause: vi.fn(),
    replace: vi.fn(),
    get playing() {
      return fixture.playerState.playing;
    },
    get playbackRate() {
      return fixture.playerState.playbackRate;
    },
    addListener: (event: string, listener: (payload: unknown) => void) => {
      const group = fixture.videoListeners.get(event) ?? new Set();
      fixture.videoListeners.set(event, group);
      group.add(listener);
      return { remove: () => group.delete(listener) };
    },
  };
  return { VideoView: "video", useVideoPlayer: () => player };
});
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Image: "image",
  StyleSheet: { create: (styles: unknown) => styles },
  AppState: {
    get currentState() {
      return fixture.appState;
    },
    addEventListener: (event: string, listener: (state: string) => void) => {
      const group = fixture.listeners.get(event) ?? new Set<(state: string) => void>();
      fixture.listeners.set(event, group);
      group.add(listener);
      return { remove: () => group.delete(listener) };
    },
  },
}));
vi.mock("../../lib/chapterContinuation", () => ({ canReviewContinuation: () => false }));
vi.mock("./ChapterContinuation", () => ({ ChapterContinuation: "continuation" }));
vi.mock("./VaultRoute", () => ({ VaultLoading: "loading" }));
vi.mock("../ui/Button", () => ({ Button: "button" }));
vi.mock("../ui/Text", () => ({ Text: "text" }));
vi.mock("../../lib/chapterVault", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/chapterVault")>()),
  openPrivateReplay: vi.fn(),
}));

function barrier<T>() {
  let release!: (value: T) => void;
  const waiting = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { waiting, release };
}
const transport = { fetchThumbnail: vi.fn(), reportPlayed: vi.fn(), cancel: vi.fn() };
const url = "https://storytime.test/api/replay/chapter_01";
const playback = {
  kind: "ready",
  deadline: 10000,
  captions: [],
  source: {
    uri: url + "/video",
    headers: { Authorization: "Bearer synthetic", "x-storytime-playback-id": "grant_1" },
    useCaching: false,
  },
} as const;
type Props = {
  children?: React.ReactNode;
  onPress?: () => void;
  onFirstFrameRender?: () => void;
  source?: unknown;
  nativeControls?: boolean;
};
function unmount() {
  for (const effect of fixture.effects.values()) effect.cleanup?.();
  fixture.effects.clear();
  fixture.slots = [];
}
// Mount the actual component tree down to the mocked native hosts. Run committed
// effects and dispose hooks when a conditional child leaves the tree.
function render() {
  fixture.cursor = 0;
  const hosts: Props[] = [];
  function visit(node: React.ReactNode) {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement<Props>(child)) return;
      if (typeof child.type === "function") {
        visit((child.type as (props: Props) => React.ReactNode)(child.props));
        return;
      }
      hosts.push(child.props);
      visit(child.props.children);
    });
  }
  visit(
    React.createElement(PrivateReplay, {
      chapterId: "chapter_01",
      replay: { canPlay: true, durationMs: 12000, captionCueCount: 0, sizeBytes: 99000 },
      getBearer: async () => null,
      checkAccess: vi.fn(),
    }),
  );
  for (const [index, effect] of fixture.effects) {
    if (index >= fixture.cursor) {
      effect.cleanup?.();
      fixture.effects.delete(index);
    }
  }
  fixture.slots.length = fixture.cursor;
  for (const commit of fixture.commits.splice(0)) commit();
  return {
    image: hosts.find((p) => p.source),
    video: hosts.find((p) => p.onFirstFrameRender),
    press(label: string) {
      const button = hosts.find((p) => p.children === label);
      if (!button?.onPress) throw Error("Missing button " + label);
      button.onPress();
    },
  };
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("React", React);
  vi.stubGlobal("__DEV__", false);
  vi.stubGlobal("fetch", vi.fn());
  fixture.appState = "active";
  fixture.playerState = { playing: false, playbackRate: 1 };
  transport.reportPlayed.mockResolvedValue(true);
  fixture.native.mockReturnValue(transport);
});
afterEach(() => {
  unmount();
  expect([...fixture.videoListeners.values()].every((group) => group.size === 0)).toBe(true);
  expect([...fixture.listeners.values()].every((group) => group.size === 0)).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetAllMocks();
});
async function start(result: PlaybackResult = { ...playback, captions: [] }) {
  const access = barrier<PlaybackResult>();
  const preview = barrier<string | null>();
  transport.fetchThumbnail.mockReturnValueOnce(preview.waiting);
  vi.mocked(openPrivateReplay).mockReturnValueOnce(access.waiting);
  const idle = render();
  expect(openPrivateReplay).not.toHaveBeenCalled();
  expect(fixture.native).not.toHaveBeenCalled();
  idle.press("Play private replay");
  expect(render().image).toBeUndefined();
  expect(transport.fetchThumbnail).not.toHaveBeenCalled();
  access.release(result);
  await access.waiting;
  expect(fixture.slots[0]).toEqual(result);
  render();
  return preview;
}
it("uses only authorized playback and shows the image separately until the first frame", async () => {
  const preview = await start();
  expect(fixture.native).toHaveBeenCalledWith("StoryTimeThumbnail");
  expect(transport.fetchThumbnail).toHaveBeenCalledWith(
    expect.any(String),
    url + "/thumbnail",
    "Bearer synthetic",
    "grant_1",
  );
  expect(fixture.play).toHaveBeenCalledOnce();
  preview.release("/9j/2Q==");
  await preview.waiting;
  const tree = render();
  expect(tree.image?.source).toEqual({ uri: "data:image/jpeg;base64,/9j/2Q==", cache: "reload" });
  expect(tree.video?.nativeControls).toBe(true);
  tree.video?.onFirstFrameRender?.();
  expect(render().image).toBeUndefined();
  expect(transport.cancel).toHaveBeenCalledWith(transport.fetchThumbnail.mock.calls[0][0]);
});
it("drops completion when the grant expires before timers run", async () => {
  const preview = await start();
  vi.spyOn(performance, "now").mockReturnValue(playback.deadline);
  try {
    preview.release("/9j/2Q==");
    await preview.waiting;
    expect(render().image).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
  }
});
it("does not request a preview after denial", async () => {
  await start({ kind: "denied" });
  expect(fixture.native).not.toHaveBeenCalled();
  expect(render().video).toBeUndefined();
});
it.each(["frame", "background", "blur", "close", "renewal", "unmount"])(
  "discards late completion on %s",
  async (reason) => {
    const preview = await start();
    const tree = render();
    if (reason === "frame") tree.video?.onFirstFrameRender?.();
    else if (reason === "close") tree.press("Close player");
    else if (reason === "renewal") {
      vi.mocked(openPrivateReplay).mockResolvedValueOnce({ kind: "expired" });
      vi.advanceTimersByTime(8000);
    } else if (reason === "unmount") unmount();
    else
      fixture.listeners
        .get(reason === "blur" ? "blur" : "change")
        ?.forEach((listener) => listener("background"));
    render();
    expect(transport.cancel).toHaveBeenCalledOnce();
    expect(transport.cancel).toHaveBeenCalledWith(transport.fetchThumbnail.mock.calls[0][0]);
    preview.release("/9j/2Q==");
    await preview.waiting;
    expect(render().image).toBeUndefined();
  },
);
it.each(["missing", "legacy", "error"])(
  "keeps playback available for %s preview",
  async (reason) => {
    if (reason === "missing") fixture.native.mockReturnValue(null);
    if (reason === "error") transport.fetchThumbnail.mockRejectedValueOnce(Error());
    const preview = await start();
    preview.release(null);
    await preview.waiting;
    expect(render().image).toBeUndefined();
    expect(render().video?.nativeControls).toBe(true);
    expect(fixture.play).toHaveBeenCalledOnce();
  },
);

function videoEvent(event: string, payload?: unknown) {
  fixture.videoListeners.get(event)?.forEach((listener) => listener(payload));
}

function playing(isPlaying: boolean) {
  fixture.playerState.playing = isPlaying;
  videoEvent("playingChange", { isPlaying });
}

function sample(currentTime: number, elapsed = 100) {
  vi.advanceTimersByTime(elapsed);
  videoEvent("timeUpdate", { currentTime });
}

it("reports two successive advancing foreground samples once using the current grant", async () => {
  await start();
  videoEvent("sourceChange", { source: playback.source });
  render().video?.onFirstFrameRender?.();
  sample(0);
  sample(0.1);
  sample(0.2);
  expect(transport.reportPlayed).not.toHaveBeenCalled();

  playing(true);
  sample(0.2);
  sample(0.3);
  expect(transport.reportPlayed).not.toHaveBeenCalled();
  sample(0.4);
  expect(transport.reportPlayed).toHaveBeenCalledOnce();
  expect(transport.reportPlayed).toHaveBeenCalledWith(
    expect.stringMatching(/^played_\d+$/),
    `${url}/played`,
    "Bearer synthetic",
    "grant_1",
  );
  expect(transport.reportPlayed.mock.calls[0][0]).not.toBe(
    transport.fetchThumbnail.mock.calls[0][0],
  );
  render();
  sample(0.5);
  videoEvent("playToEnd");
  sample(0.6);
  expect(transport.reportPlayed).toHaveBeenCalledOnce();
});

it.each([
  { label: "a forward seek", position: 6, elapsed: 100 },
  { label: "a backward seek", position: 0, elapsed: 100 },
  { label: "a stalled callback", position: 1.9, elapsed: 800 },
  { label: "a duplicate callback", position: 1.1, elapsed: 100 },
  { label: "a callback at the same monotonic time", position: 1.2, elapsed: 0 },
])("starts a new sequence after $label", async ({ position, elapsed }) => {
  await start();
  playing(true);
  sample(1);
  sample(1.1);
  sample(position, elapsed);
  sample(position + 0.1);
  expect(transport.reportPlayed).not.toHaveBeenCalled();
  sample(position + 0.2);
  expect(transport.reportPlayed).toHaveBeenCalledOnce();
});

it("does not count an advancement across pause and an immediate resume-position jump", async () => {
  await start();
  playing(true);
  sample(1);
  sample(1.1);
  playing(false);
  sample(5);
  playing(true);
  sample(7);
  sample(7.1);
  expect(transport.reportPlayed).not.toHaveBeenCalled();
  sample(7.2);
  expect(transport.reportPlayed).toHaveBeenCalledOnce();
});

it("ignores the initial frame, play-to-end, and trailing callbacks without sustained progress", async () => {
  await start();
  render().video?.onFirstFrameRender?.();
  playing(true);
  sample(0.1);
  sample(0.2);
  videoEvent("playToEnd");
  sample(0.3);
  sample(0.4);
  expect(transport.reportPlayed).not.toHaveBeenCalled();
});

it.each(["background", "android blur", "deadline"])(
  "stops pending reporting and ignores later callbacks at %s",
  async (reason) => {
    await start();
    transport.reportPlayed.mockReturnValueOnce(barrier<boolean>().waiting);
    playing(true);
    sample(1);
    sample(1.1);
    sample(1.2);
    const id = transport.reportPlayed.mock.calls[0][0];
    expect(transport.cancel).not.toHaveBeenCalledWith(id);
    if (reason === "deadline") {
      const clock = vi.spyOn(performance, "now").mockReturnValue(playback.deadline);
      try {
        sample(1.3, 0);
      } finally {
        clock.mockRestore();
      }
    } else if (reason === "android blur") {
      fixture.listeners.get("blur")?.forEach((listener) => listener("blur"));
    } else {
      fixture.appState = "background";
      fixture.listeners.get("change")?.forEach((listener) => listener("background"));
    }
    expect(transport.cancel).toHaveBeenCalledWith(id);
    sample(1.4);
    sample(1.5);
    expect(transport.reportPlayed).toHaveBeenCalledOnce();
  },
);

it("requires an active app state and a live deadline before sending", async () => {
  await start();
  playing(true);
  sample(1);
  sample(1.1);
  fixture.appState = "background";
  sample(1.2);
  fixture.appState = "active";
  sample(1.3);
  sample(1.4);
  const clock = vi.spyOn(performance, "now").mockReturnValue(playback.deadline);
  try {
    sample(1.5, 0);
    expect(transport.reportPlayed).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it("invalidates the grant synchronously on close before the player effect cleans up", async () => {
  await start();
  playing(true);
  sample(1);
  sample(1.1);
  render().press("Close player");
  sample(1.2);
  expect(transport.reportPlayed).not.toHaveBeenCalled();
  expect(render().video).toBeUndefined();
});

function nextPlayback() {
  return {
    ...playback,
    captions: [],
    deadline: 20000,
    source: {
      ...playback.source,
      headers: { Authorization: "Bearer renewed", "x-storytime-playback-id": "grant_2" },
    },
  };
}

async function renew() {
  vi.mocked(openPrivateReplay).mockResolvedValueOnce(nextPlayback());
  await vi.advanceTimersByTimeAsync(8000 - performance.now());
  render();
}

it("does not report if the native player changes to an unbound source at the same URL", async () => {
  await start();
  playing(true);
  sample(1);
  sample(1.1);
  videoEvent("sourceChange", { source: nextPlayback().source });
  sample(1.2);
  sample(1.3);
  sample(1.4);
  expect(transport.reportPlayed).not.toHaveBeenCalled();
  expect(render().video?.nativeControls).toBe(true);
});

it("drops old samples and listeners on renewal and reports with the replacement source", async () => {
  await start();
  playing(true);
  sample(1);
  sample(1.1);
  const oldListener = [...(fixture.videoListeners.get("timeUpdate") ?? [])][0];
  await renew();
  expect(fixture.videoListeners.get("timeUpdate")?.size).toBe(1);
  expect(fixture.videoListeners.get("timeUpdate")?.has(oldListener)).toBe(false);
  oldListener({ currentTime: 1.2 });
  expect(transport.reportPlayed).not.toHaveBeenCalled();
  playing(true);
  sample(8);
  sample(8.1);
  expect(transport.reportPlayed).not.toHaveBeenCalled();
  sample(8.2);
  expect(transport.reportPlayed).toHaveBeenCalledOnce();
  expect(transport.reportPlayed).toHaveBeenCalledWith(
    expect.stringMatching(/^played_\d+$/),
    `${url}/played`,
    "Bearer renewed",
    "grant_2",
  );
});

it("keeps playback usable after a failed report and does not resubmit on grant renewal", async () => {
  await start();
  transport.reportPlayed.mockRejectedValueOnce(new Error("synthetic request error"));
  playing(true);
  sample(1);
  sample(1.1);
  sample(1.2);
  await renew();
  playing(true);
  sample(1.3);
  sample(1.4);
  sample(1.5);
  expect(transport.reportPlayed).toHaveBeenCalledOnce();
  expect(render().video?.nativeControls).toBe(true);
});

it("keeps playback usable without the report method on an older native build", async () => {
  fixture.native.mockReturnValue({
    fetchThumbnail: transport.fetchThumbnail,
    cancel: transport.cancel,
  });
  await start();
  playing(true);
  sample(1);
  sample(1.1);
  sample(1.2);
  expect(transport.reportPlayed).not.toHaveBeenCalled();
  expect(render().video?.nativeControls).toBe(true);
});
