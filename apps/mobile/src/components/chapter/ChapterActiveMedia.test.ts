import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { Modal, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initialChapterEntryState,
  type ChapterEntryState,
  type ChapterEntryView,
} from "../../lib/chapterEntry";
import { initialRecordingState, type RecordingView } from "../../lib/chapterRecording";
import type { CallId } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { ChapterActiveMedia } from "./ChapterActiveMedia";
import { ChapterSetupPanel } from "./ChapterSetupPanel";

const harness = vi.hoisted(() => ({
  palette: {
    background: "#D9F5FF",
    surface: "#FFFFFF",
    text: "#222459",
    textMuted: "#4F527B",
    border: "#696C96",
    accent: "#5745D7",
    focus: "#222459",
    danger: "#B03535",
  },
  coordinator: {
    getRoom: vi.fn(() => ({})),
    join: vi.fn(async () => ({ kind: "applied" as const })),
    rejoin: vi.fn(async () => ({ kind: "applied" as const })),
    refresh: vi.fn(async () => ({ kind: "applied" as const, view: null })),
    leave: vi.fn(() => ({ kind: "applied" as const })),
    refreshRecording: vi.fn(async () => undefined),
    recordingCommand: vi.fn(async () => undefined),
  },
}));

const setupPanelMock = vi.hoisted(() => vi.fn(() => null));
vi.mock("./ChapterSetupPanel", () => ({ ChapterSetupPanel: setupPanelMock }));
vi.mock("@livekit/react-native", () => ({
  VideoTrack: vi.fn(),
  useTracks: vi.fn(() => []),
}));
vi.mock("livekit-client", () => ({
  Track: { Source: { Camera: "camera" } },
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: vi.fn(),
  ScrollView: vi.fn(),
  Modal: vi.fn(),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: vi.fn() }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, useContext: () => harness.palette };
});
vi.mock("../ui/Text", () => ({ Text: vi.fn() }));
vi.mock("../ui/Button", () => ({ Button: vi.fn() }));

const callId = "call_active_1" as CallId;
const participantSid = "PA_native_active_1";

function chapterView(overrides: Partial<ChapterEntryView> = {}): ChapterEntryView {
  return {
    callId,
    version: 9,
    authorityRevision: 3,
    role: "remote",
    stage: "ready",
    remotePresent: true,
    childPresent: true,
    ...overrides,
  };
}

function recordingView(overrides: Partial<RecordingView> = {}): RecordingView {
  return {
    callId,
    version: 9,
    authorityRevision: 3,
    boundaryVersion: 1,
    role: "remote",
    phase: "recording",
    canPublish: true,
    canStart: false,
    canStop: true,
    activeStreams: 4,
    ...overrides,
  };
}

function state(overrides: Partial<ChapterEntryState> = {}): ChapterEntryState {
  return {
    ...initialChapterEntryState("adult_session_1"),
    enabled: true,
    callId,
    access: { kind: "available", view: chapterView() },
    ...overrides,
  };
}

type ElementProps = {
  children?: ReactNode;
  loading?: boolean;
  loadingLabel?: string;
  onPress?: () => void;
  [key: string]: unknown;
};
type TestElement = ReactElement<ElementProps>;
const hostTypes = new Set<unknown>([
  Text,
  Button,
  View,
  ScrollView,
  Modal,
  SafeAreaView,
  ChapterSetupPanel,
]);

function flatten(node: ReactNode, result: TestElement[] = []): TestElement[] {
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, result);
    return result;
  }
  if (isValidElement(node)) {
    const type = node.type;
    if (typeof type === "function" && !hostTypes.has(type)) {
      return flatten((type as (props: unknown) => ReactNode)(node.props), result);
    }
    const element = node as TestElement;
    result.push(element);
    if (element.props.children !== undefined) flatten(element.props.children, result);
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

function render(entry: ChapterEntryState, inline = false) {
  return flatten(
    ChapterActiveMedia({
      coordinator: harness.coordinator as never,
      state: entry,
      enabled: true,
      account: "adult_session_1",
      inline,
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

function button(elements: TestElement[], label: string) {
  return buttons(elements).find((element) => elementText(element.props.children).includes(label));
}

function setupPanels(elements: TestElement[]) {
  return elements.filter((element) => element.type === ChapterSetupPanel);
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  for (const method of Object.values(harness.coordinator)) method.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("active chapter rejoin and setup gating", () => {
  it("shows a visible rejoin on a fresh mount while the call is reconnecting", () => {
    const elements = render(state({ recordingActivated: true }));
    expect(texts(elements)).toContain("This phone is not connected to the chapter.");
    expect(texts(elements)).toContain("Rejoin with fresh chapter access.");
    const rejoin = button(elements, "Rejoin the chapter");
    expect(rejoin).toBeDefined();
    rejoin?.props.onPress?.();
    expect(harness.coordinator.rejoin).toHaveBeenCalledTimes(1);
    expect(setupPanels(elements)).toHaveLength(0);
  });

  it("offers an explicit rejoin while the SDK is still reconnecting", () => {
    const elements = render(state({ connection: "reconnecting" }));
    expect(texts(elements)).toContain("This is taking longer than expected.");
    const rejoin = button(elements, "Rejoin now");
    expect(rejoin).toBeDefined();
    rejoin?.props.onPress?.();
    expect(harness.coordinator.rejoin).toHaveBeenCalled();
  });

  it("clears the setup panel and offers rejoin after a signed loss", () => {
    const elements = render(
      state({
        connection: "disconnected",
        failure: {
          message: "This phone disconnected from the chapter.",
          code: "chapter_room_disconnected",
          denied: false,
        },
        recording: {
          ...initialRecordingState,
          view: recordingView(),
          read: "ready",
          canRequestStop: true,
        },
        recordingActivated: true,
        mediaStatus: "off",
      }),
    );
    expect(button(elements, "Rejoin the chapter")).toBeDefined();
    expect(texts(elements)).toContain("Stop and help return when this phone rejoins the chapter.");
    expect(setupPanels(elements)).toHaveLength(0);
    expect(button(elements, "Stop recording")).toBeUndefined();
  });

  it.each(["reconnecting", "disconnected"] as const)(
    "separates chapter safety controls from media recovery when the child view is %s",
    (connection) => {
      const elements = render(
        state({
          connection,
          localParticipantSid: participantSid,
          recording: {
            ...initialRecordingState,
            view: recordingView({ role: "child" }),
            read: "ready",
            canRequestStop: true,
          },
        }),
        true,
      );

      expect(texts(elements)).toContain(
        "Use the chapter’s stop and help controls when available, even while media reconnects.",
      );
      expect(texts(elements)).toContain(
        "If this phone is offline, reconnect to the internet or ask the other grown-up to stop.",
      );
      expect(texts(elements)).not.toContain("Stop and help return when this phone rejoins");
      expect(button(elements, "Stop recording")).toBeUndefined();
      expect(button(elements, "Ask for help and stop")).toBeUndefined();
    },
  );

  it("links rejoin to a fresh access retry when the entry projection is denied", () => {
    const elements = render(
      state({
        connection: "disconnected",
        access: {
          kind: "denied",
          message: "This phone cannot see this chapter.",
          code: "chapter_access_denied",
        },
      }),
    );
    expect(texts(elements)).toContain("This phone cannot see this chapter.");
    expect(button(elements, "Rejoin the chapter")).toBeUndefined();
    button(elements, "Check chapter access again")?.props.onPress?.();
    expect(harness.coordinator.refresh).toHaveBeenCalled();
  });

  it("shows the setup panel only after the four provider streams are live", () => {
    const threeStreams = render(
      state({
        connection: "connected",
        localParticipantSid: participantSid,
        recording: {
          ...initialRecordingState,
          view: recordingView({ activeStreams: 3 }),
          read: "ready",
          canRequestStop: true,
        },
        mediaStatus: "live",
        recordingActivated: true,
      }),
    );
    expect(setupPanels(threeStreams)).toHaveLength(1);
    expect(setupPanels(threeStreams)[0]?.props).toMatchObject({
      enabled: false,
      role: "remote",
      participantSid,
    });

    const fourStreams = render(
      state({
        connection: "connected",
        localParticipantSid: participantSid,
        recording: {
          ...initialRecordingState,
          view: recordingView(),
          read: "ready",
          canRequestStop: true,
        },
        mediaStatus: "live",
        recordingActivated: true,
      }),
    );
    expect(setupPanels(fourStreams)).toHaveLength(1);
    expect(setupPanels(fourStreams)[0]?.props).toMatchObject({
      enabled: true,
      role: "remote",
      participantSid,
    });
  });

  it("keeps recording status, stop and help reachable on the active connection", () => {
    const elements = render(
      state({
        connection: "connected",
        localParticipantSid: participantSid,
        recording: {
          ...initialRecordingState,
          view: recordingView(),
          read: "ready",
          canRequestStop: true,
        },
        mediaStatus: "live",
        recordingActivated: true,
      }),
    );
    expect(texts(elements)).toContain("Recording in progress");
    expect(texts(elements)).toContain("Family chapter");
    const stop = button(elements, "Stop recording");
    expect(stop).toBeDefined();
    stop?.props.onPress?.();
    expect(harness.coordinator.recordingCommand).toHaveBeenCalledWith("stop");
    const help = button(elements, "Ask for help and stop");
    expect(help).toBeDefined();
    help?.props.onPress?.();
    expect(harness.coordinator.recordingCommand).toHaveBeenCalledWith("help");
  });

  it("drops the story subtree when foreground or the matching recording authority is lost", () => {
    const connected = {
      connection: "connected",
      localParticipantSid: participantSid,
      recording: {
        ...initialRecordingState,
        view: recordingView(),
        read: "ready",
        canRequestStop: true,
      },
      mediaStatus: "live",
      recordingActivated: true,
    } as const;
    expect(setupPanels(render(state({ ...connected, foreground: false })))).toHaveLength(0);
    expect(
      setupPanels(
        render(
          state({
            ...connected,
            access: { kind: "available", view: chapterView({ authorityRevision: 4 }) },
          }),
        ),
      ),
    ).toHaveLength(0);
  });

  it("offers rejoin after the adult left this phone's chapter", () => {
    const elements = render(
      state({
        connection: "idle",
        notice: {
          kind: "left",
          message:
            "You left the chapter waiting room on this phone. Camera and microphone are off.",
        },
      }),
    );
    expect(texts(elements)).toContain("You left the chapter on this phone.");
    const rejoin = button(elements, "Rejoin the chapter");
    expect(rejoin).toBeDefined();
    rejoin?.props.onPress?.();
    expect(harness.coordinator.rejoin).toHaveBeenCalled();
  });
});
