import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { AppState, Modal, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chapterBoundaryAcknowledgedMessage,
  chapterBoundaryAssistiveFailedMessage,
  chapterBoundaryCancelledMessage,
  chapterBoundaryExpiredMessage,
  chapterBoundaryNoticeSentences,
  chapterBoundaryUnavailableMessage,
  chapterBoundaryWaitingMessage,
  initialChapterBoundaryState,
  type ChapterBoundaryState,
  type ChapterBoundaryView,
} from "../../lib/chapterBoundary";
import type { CallId } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { ChapterRecordingNotice } from "./ChapterRecordingNotice";

const harness = vi.hoisted(() => ({
  state: { value: null as unknown },
  cleanups: [] as (() => void)[],
  appState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  palette: {
    surface: "#ffffff",
    border: "#dddddd",
    text: "#111111",
    textMuted: "#444444",
    focus: "#0055ff",
    accent: "#0055ff",
    accentPressed: "#0044cc",
    onAccent: "#ffffff",
  },
  coordinator: {
    begin: vi.fn(async () => ({ kind: "applied" as const })),
    acknowledge: vi.fn(async () => ({ kind: "applied" as const })),
    cancel: vi.fn(async () => ({ kind: "applied" as const })),
    refresh: vi.fn(async () => ({ kind: "applied" as const, view: null })),
    markNoticeVisible: vi.fn(),
    clearNoticeVisibility: vi.fn(),
    requestAnnouncement: vi.fn(),
    getState: vi.fn((): unknown => harness.state.value),
  },
}));

vi.mock("./useChapterBoundary", () => ({
  useChapterBoundary: () => ({
    coordinator: harness.coordinator,
    state: harness.state.value,
  }),
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useContext: () => harness.palette,
    useRef: (current: unknown) => ({ current }),
    useCallback: (callback: unknown) => callback,
    useLayoutEffect: (effect: () => () => void) => {
      harness.cleanups.push(effect());
    },
  };
});
vi.mock("react-native", () => ({
  AppState: harness.appState,
  Modal: vi.fn(),
  ScrollView: vi.fn(),
  StyleSheet: { create: (styles: unknown) => styles },
  View: vi.fn(),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: vi.fn() }));
vi.mock("../ui/Text", () => ({ Text: vi.fn() }));
vi.mock("../ui/Button", () => ({ Button: vi.fn() }));

const callId = "call_chapter_1" as CallId;
const participantSid = "PA_local_adult_1";

beforeEach(() => {
  vi.stubGlobal("React", React);
  harness.appState.currentState = "active";
});

afterEach(() => {
  for (const cleanup of harness.cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  for (const method of Object.values(harness.coordinator)) method.mockClear();
});

function boundaryView(overrides: Partial<ChapterBoundaryView> = {}): ChapterBoundaryView {
  return {
    callId,
    version: 4,
    authorityRevision: 2,
    role: "remote",
    phase: "available",
    boundaryVersion: 0,
    acknowledgedByMe: false,
    acknowledgedByPeer: false,
    expiresAt: null,
    ...overrides,
  };
}

function state(overrides: Partial<ChapterBoundaryState> = {}): ChapterBoundaryState {
  return {
    ...initialChapterBoundaryState(),
    enabled: true,
    callId,
    participantSid,
    role: "remote",
    expectedVersion: 4,
    expectedAuthorityRevision: 2,
    access: { kind: "available", view: boundaryView() },
    ...overrides,
  };
}

function visible(overrides: Partial<ChapterBoundaryState> = {}): ChapterBoundaryState {
  return state({
    access: { kind: "available", view: boundaryView({ phase: "announcing", boundaryVersion: 1 }) },
    visibleVersion: 1,
    announcedVersion: 1,
    announcement: "requested",
    ...overrides,
  });
}

type ElementProps = {
  children?: ReactNode;
  accessibilityLiveRegion?: "none" | "polite" | "assertive";
  accessibilityRole?: string;
  loading?: boolean;
  loadingLabel?: string;
  onPress?: () => void;
  onLayout?: () => void;
  onShow?: () => void;
  onScroll?: () => void;
  ref?: { current: unknown };
  [key: string]: unknown;
};
type TestElement = ReactElement<ElementProps>;

function flatten(node: ReactNode, result: TestElement[] = []): TestElement[] {
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, result);
    return result;
  }
  if (isValidElement(node)) {
    const type = node.type;
    if (
      typeof type === "function" &&
      ![Text, Button, View, Modal, ScrollView, SafeAreaView].some((native) => native === type)
    ) {
      return flatten((type as (props: unknown) => ReactNode)(node.props), result);
    }
    const element = node as TestElement;
    result.push(element);
    if (element.props.children !== undefined) {
      flatten(element.props.children, result);
    }
  }
  return result;
}

function elementText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(elementText).join(" ");
  if (isValidElement(node)) {
    return elementText((node.props as { children?: ReactNode }).children);
  }
  return "";
}

function render(
  entry: ChapterBoundaryState,
  overrides: Partial<Parameters<typeof ChapterRecordingNotice>[0]> = {},
) {
  harness.state.value = entry;
  return flatten(
    ChapterRecordingNotice({
      account: "adult_session_1",
      callId,
      participantSid,
      role: "remote",
      expectedVersion: 4,
      expectedAuthorityRevision: 2,
      enabled: true,
      foreground: true,
      ...overrides,
    }),
  );
}

function texts(elements: TestElement[]) {
  return elements
    .filter((element) => element.type === Text)
    .map((element) => elementText(element.props.children))
    .join("\n");
}

function buttons(elements: TestElement[]) {
  return elements.filter((element) => element.type === Button);
}

function buttonWithLabel(elements: TestElement[], label: string) {
  return buttons(elements).find((button) => elementText(button.props.children).includes(label));
}

type Rect = [x: number, y: number, width: number, height: number];

function nativePresentation(elements: TestElement[]) {
  const modal = elements.find((element) => element.type === Modal);
  const scroll = elements.find((element) => element.type === ScrollView);
  if (!modal || !scroll) throw new Error("Expected a native notice modal");

  function nativeView(name: string, rect: Rect) {
    const node = elements.find((element) => element.props.testID === `chapter-notice-${name}`);
    const geometry = { rect };
    const measureInWindow = vi.fn((callback: (...bounds: Rect) => void) => {
      callback(...geometry.rect);
    });
    if (node?.props.ref) node.props.ref.current = { measureInWindow };
    return { geometry, measureInWindow, layout: () => node?.props.onLayout?.() };
  }

  const viewport = nativeView("viewport", [0, 0, 320, 480]);
  const copy = nativeView("copy", [20, 20, 280, 200]);
  return {
    viewport,
    copy,
    accept: nativeView("accept", [20, 360, 280, 60]),
    show: () => modal.props.onShow?.(),
    scroll: () => scroll.props.onScroll?.(),
    present: () => {
      nativeView("repeat", [20, 240, 280, 60]);
      viewport.layout();
      copy.layout();
      modal.props.onShow?.();
    },
  };
}

describe("chapter recording notice panel", () => {
  it("renders a visible foreground notice heading and the truthful recording line", () => {
    const elements = render(state());
    expect(texts(elements)).toContain("Recording notice");
    expect(texts(elements)).toContain("Recording has not started.");
    const heading = elements.find(
      (element) =>
        element.type === Text && elementText(element.props.children) === "Recording notice",
    );
    expect(heading?.props.accessibilityRole).toBe("header");
  });

  it("renders loading, unavailable and inaccessible states without an acknowledgment", () => {
    const loading = render(state({ access: { kind: "loading" } }));
    expect(texts(loading)).toContain("Checking the recording notice…");
    expect(buttonWithLabel(loading, "I understand")).toBeUndefined();

    const unavailable = render(state({ access: { kind: "unavailable" } }));
    expect(texts(unavailable)).toContain(chapterBoundaryUnavailableMessage);
    const retry = buttonWithLabel(unavailable, "Check the recording notice again");
    expect(retry).toBeDefined();
    retry?.props.onPress?.();
    expect(harness.coordinator.refresh).toHaveBeenCalledTimes(1);

    const denied = render(
      state({
        access: {
          kind: "denied",
          message: "This phone cannot accept the recording notice for this call.",
          code: "chapter_boundary_denied",
        },
      }),
    );
    expect(texts(denied)).toContain("This phone cannot accept the recording notice for this call.");
    const deniedMessage = denied.find(
      (element) =>
        element.type === Text &&
        elementText(element.props.children).includes("cannot accept the recording notice"),
    );
    expect(deniedMessage?.props.accessibilityLiveRegion).toBe("assertive");
    expect(buttonWithLabel(denied, "I understand")).toBeUndefined();

    const failure = render(
      state({
        access: {
          kind: "error",
          message: "StoryTime could not check the recording notice.",
          code: null,
        },
      }),
    );
    expect(texts(failure)).toContain("StoryTime could not check the recording notice.");
  });

  it("shows only the remote role a begin control and calls the exact command", () => {
    const elements = render(state());
    const begin = buttonWithLabel(elements, "Start the recording notice");
    expect(begin).toBeDefined();
    begin?.props.onPress?.();
    expect(harness.coordinator.begin).toHaveBeenCalledTimes(1);

    const pending = render(state({ pending: "begin" }));
    const pendingBegin = buttonWithLabel(pending, "Start the recording notice");
    expect(pendingBegin?.props.loading).toBe(true);
    expect(pendingBegin?.props.loadingLabel).toBe("Starting the recording notice…");

    const child = render(
      state({
        role: "child",
        access: { kind: "available", view: boundaryView({ role: "child" }) },
      }),
      { role: "child" },
    );
    expect(texts(child)).toContain(
      "Waiting for the remote grown-up to start the recording notice.",
    );
    expect(buttonWithLabel(child, "Start the recording notice")).toBeUndefined();
  });

  it("offers a fresh remote notice from the recovering phase without claiming acknowledgment", () => {
    const remote = render(
      state({
        access: {
          kind: "available",
          view: boundaryView({ phase: "recovering", boundaryVersion: 3 }),
        },
      }),
    );
    expect(texts(remote)).toContain(
      "The last recording notice is no longer active. Start a new notice so both grown-ups can read it again.",
    );
    expect(buttonWithLabel(remote, "Start the recording notice")).toBeDefined();
    expect(buttonWithLabel(remote, "I understand the recording notice")).toBeUndefined();

    const child = render(
      state({
        role: "child",
        access: {
          kind: "available",
          view: boundaryView({
            role: "child",
            phase: "recovering",
            boundaryVersion: 3,
          }),
        },
      }),
      { role: "child" },
    );
    expect(texts(child)).toContain(
      "The last recording notice is no longer active. Waiting for the remote grown-up to start a new one.",
    );
    expect(buttonWithLabel(child, "Start the recording notice")).toBeUndefined();
  });

  it("keeps the acknowledgment locked until the round is visible and announced", () => {
    const hidden = render(
      state({
        access: {
          kind: "available",
          view: boundaryView({ phase: "announcing", boundaryVersion: 1 }),
        },
        visibleVersion: null,
        announcement: "idle",
      }),
    );
    expect(texts(hidden)).toContain(chapterBoundaryNoticeSentences[0]);
    expect(texts(hidden)).toContain(
      "The accept button appears after the notice is shown in the foreground and the assistive notice has been requested.",
    );
    expect(buttonWithLabel(hidden, "I understand the recording notice")).toBeUndefined();

    const visibleRound = render(visible());
    expect(buttonWithLabel(visibleRound, "I understand the recording notice")).toBeDefined();
    expect(texts(visibleRound)).toContain(
      "Assistive notice requested from this phone's accessibility settings.",
    );
  });

  it("acknowledges exactly once and shows pending, peer and accepted states truthfully", () => {
    const elements = render(visible());
    nativePresentation(elements).present();
    const acknowledge = buttonWithLabel(elements, "I understand the recording notice");
    acknowledge?.props.onPress?.();
    expect(harness.coordinator.acknowledge).toHaveBeenCalledTimes(1);

    const pending = render(visible({ pending: "acknowledge" }));
    expect(buttonWithLabel(pending, "I understand the recording notice")?.props.loading).toBe(true);

    const mine = render(
      visible({
        access: {
          kind: "available",
          view: boundaryView({
            phase: "announcing",
            boundaryVersion: 1,
            acknowledgedByMe: true,
          }),
        },
      }),
    );
    expect(texts(mine)).toContain("You accepted this notice. Waiting for the other grown-up.");
    expect(buttonWithLabel(mine, "I understand the recording notice")).toBeUndefined();

    const peer = render(
      visible({
        access: {
          kind: "available",
          view: boundaryView({
            phase: "announcing",
            boundaryVersion: 1,
            acknowledgedByPeer: true,
          }),
        },
      }),
    );
    expect(texts(peer)).toContain("The other grown-up accepted this notice. Waiting for you.");
  });

  it("renders both acknowledgments as accepted, never as recording", () => {
    const elements = render(
      state({
        access: {
          kind: "available",
          view: boundaryView({
            phase: "acknowledged",
            boundaryVersion: 1,
            acknowledgedByMe: true,
            acknowledgedByPeer: true,
          }),
        },
      }),
    );
    expect(texts(elements)).toContain(chapterBoundaryAcknowledgedMessage);
    expect(texts(elements)).toContain("Recording has not started.");
    expect(texts(elements)).not.toContain("Recording is on");
    expect(texts(elements)).not.toContain("Recording started");
    expect(buttonWithLabel(elements, "I understand the recording notice")).toBeUndefined();
    expect(buttonWithLabel(elements, "Stop and cancel the recording notice")).toBeDefined();

    nativePresentation(elements).present();
    const repeat = buttonWithLabel(elements, "Repeat the assistive notice");
    repeat?.props.onPress?.();
    expect(harness.coordinator.requestAnnouncement).toHaveBeenCalledTimes(1);
  });

  it("shows the assistive failure honestly and keeps acknowledgment locked", () => {
    const elements = render(visible({ announcement: "failed", announcedVersion: null }));
    expect(texts(elements)).toContain(chapterBoundaryAssistiveFailedMessage);
    expect(buttonWithLabel(elements, "Repeat the assistive notice")).toBeDefined();
    expect(buttonWithLabel(elements, "I understand the recording notice")).toBeUndefined();
    expect(texts(elements).toLowerCase()).not.toContain("spoken");
    expect(texts(elements).toLowerCase()).not.toContain("read aloud");
  });

  it("shows an expired notice without an acknowledgment and offers the stop control", () => {
    const elements = render(
      visible({
        access: {
          kind: "available",
          view: boundaryView({
            phase: "announcing",
            boundaryVersion: 1,
            expiresAt: 10_000,
          }),
        },
      }),
    );
    expect(texts(elements)).toContain(chapterBoundaryExpiredMessage);
    expect(buttonWithLabel(elements, "I understand the recording notice")).toBeUndefined();
    const stop = buttonWithLabel(elements, "Stop and cancel the recording notice");
    expect(stop).toBeDefined();
    nativePresentation(elements).show();
    stop?.props.onPress?.();
    expect(harness.coordinator.cancel).toHaveBeenCalledTimes(1);
  });

  it("stops and cancels an active or acknowledged round", () => {
    const announcing = render(visible());
    nativePresentation(announcing).show();
    const stop = buttonWithLabel(announcing, "Stop and cancel the recording notice");
    expect(stop).toBeDefined();
    stop?.props.onPress?.();
    expect(harness.coordinator.cancel).toHaveBeenCalledTimes(1);

    const pending = render(
      visible({
        pending: "cancel",
        notice: { kind: "info", message: chapterBoundaryCancelledMessage },
      }),
    );
    expect(texts(pending)).toContain(chapterBoundaryCancelledMessage);
    expect(buttonWithLabel(pending, "Stop and cancel the recording notice")?.props.loading).toBe(
      true,
    );
  });

  it("shows the waiting phase without any command controls", () => {
    const elements = render(
      state({ access: { kind: "available", view: boundaryView({ phase: "waiting" }) } }),
    );
    expect(texts(elements)).toContain(chapterBoundaryWaitingMessage);
    expect(buttons(elements)).toHaveLength(0);
  });

  it("pauses and closes without offering acknowledgment in the background or when disabled", () => {
    const background = render(
      state({
        foreground: false,
        access: { kind: "idle" },
        notice: {
          kind: "warning",
          message:
            "The recording notice is paused while StoryTime is in the background. Recording has not started.",
        },
      }),
      { foreground: false },
    );
    expect(texts(background)).toContain(
      "The recording notice is paused while StoryTime is in the background.",
    );
    expect(buttonWithLabel(background, "I understand the recording notice")).toBeUndefined();
    expect(buttons(background)).toHaveLength(0);

    const disabled = render(
      state({
        enabled: false,
        access: { kind: "idle" },
        notice: {
          kind: "info",
          message: "The recording notice is closed on this phone. Recording has not started.",
        },
      }),
      { enabled: false },
    );
    expect(texts(disabled)).toContain("The recording notice is closed on this phone.");
    expect(buttonWithLabel(disabled, "I understand the recording notice")).toBeUndefined();
    expect(buttons(disabled)).toHaveLength(0);
  });

  it("shows child-role notice copy and never implies recording is active", () => {
    const elements = render(
      visible({
        role: "child",
        access: {
          kind: "available",
          view: boundaryView({
            role: "child",
            phase: "announcing",
            boundaryVersion: 1,
          }),
        },
      }),
      { role: "child" },
    );
    expect(texts(elements)).toContain(
      "The grown-up on the other side can see and hear this notice too.",
    );
    expect(texts(elements).toLowerCase()).not.toContain("recording is on");
    expect(texts(elements).toLowerCase()).not.toContain("camera is on");
    expect(texts(elements).toLowerCase()).not.toContain("microphone is on");
  });
});

describe("native notice presentation", () => {
  it("waits for native presentation and layout, ignores clipped copy, and recovers on scroll", () => {
    const elements = render(visible({ visibleVersion: null, announcement: "idle" }));
    const native = nativePresentation(elements);
    native.show();
    native.viewport.layout();
    expect(harness.coordinator.markNoticeVisible).not.toHaveBeenCalled();
    native.copy.geometry.rect = [20, 480, 280, 250];
    native.copy.layout();
    expect(harness.coordinator.markNoticeVisible).not.toHaveBeenCalled();

    // A large-text notice can be taller than the viewport.
    native.copy.geometry.rect = [20, 0, 280, 680];
    native.scroll();
    expect(harness.coordinator.markNoticeVisible).toHaveBeenCalledTimes(1);
    expect(harness.coordinator.markNoticeVisible).toHaveBeenCalledWith(1);
  });

  it("rejects offscreen and stale acknowledgment presses before permitting a visible retry", () => {
    const elements = render(visible());
    const native = nativePresentation(elements);
    const accept = buttonWithLabel(elements, "I understand")?.props.onPress;
    expect(accept).toBeDefined();
    accept?.();
    expect(harness.coordinator.acknowledge).not.toHaveBeenCalled();
    native.present();

    native.accept.geometry.rect = [20, 480, 280, 60];
    accept?.();
    expect(harness.coordinator.acknowledge).not.toHaveBeenCalled();

    let measured: ((...bounds: Rect) => void) | undefined;
    native.accept.measureInWindow.mockImplementationOnce((callback) => {
      measured = callback;
    });
    accept?.();
    expect(measured).toBeDefined();
    native.scroll();
    measured?.(20, 360, 280, 60);
    expect(harness.coordinator.acknowledge).not.toHaveBeenCalled();

    native.accept.geometry.rect = [20, 360, 280, 60];
    accept?.();
    expect(harness.coordinator.acknowledge).toHaveBeenCalledTimes(1);
  });

  it.each(["scroll", "background", "replacement", "unmount"])(
    "drops a native measurement delivered after %s",
    (event) => {
      const native = nativePresentation(render(visible({ visibleVersion: null })));
      let measured: ((...bounds: Rect) => void) | undefined;
      native.copy.measureInWindow.mockImplementationOnce((callback) => {
        measured = callback;
      });
      native.present();
      expect(measured).toBeDefined();
      if (event === "scroll") {
        native.copy.geometry.rect = [20, 480, 280, 200];
        native.scroll();
      }
      if (event === "background") AppState.currentState = "background";
      if (event === "replacement") harness.state.value = state({ participantSid: "PA_next" });
      if (event === "unmount") harness.cleanups.pop()?.();
      measured?.(20, 20, 280, 200);
      expect(harness.coordinator.markNoticeVisible).not.toHaveBeenCalled();
      expect(harness.coordinator.acknowledge).not.toHaveBeenCalled();
    },
  );
});
