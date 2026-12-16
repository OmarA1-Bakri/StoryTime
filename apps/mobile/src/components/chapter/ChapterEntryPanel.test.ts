import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initialChapterEntryState,
  type ChapterEntryState,
  type ChapterEntryView,
  type ChapterReadPayload,
} from "../../lib/chapterEntry";
import type { CallId } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { View } from "react-native";
import { ChapterEntryPanel } from "./ChapterEntryPanel";

const harness = vi.hoisted(() => ({
  state: { value: null as unknown },
  palette: {
    surface: "#ffffff",
    border: "#dddddd",
    text: "#111111",
    textMuted: "#444444",
    focus: "#0055ff",
  },
  coordinator: {
    join: vi.fn(async () => ({ kind: "applied" as const })),
    leave: vi.fn(() => ({ kind: "applied" as const })),
    refresh: vi.fn(async () => ({ kind: "applied" as const, view: null })),
  },
  notice: vi.fn((_props: Record<string, unknown>) => null),
}));

vi.mock("./useChapterEntry", () => ({
  useChapterEntry: () => ({
    coordinator: harness.coordinator,
    state: harness.state.value,
  }),
}));
vi.mock("./ChapterRecordingNotice", () => ({
  ChapterRecordingNotice: harness.notice,
}));
vi.mock("./ChapterActiveMedia", () => ({
  ChapterActiveMedia: () => React.createElement(Text, null, "Active chapter controls"),
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, useContext: () => harness.palette };
});
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: vi.fn(),
}));
vi.mock("../ui/Text", () => ({ Text: vi.fn() }));
vi.mock("../ui/Button", () => ({ Button: vi.fn() }));

const callId = "call_chapter_1" as CallId;

beforeEach(() => {
  vi.stubGlobal("React", React);
  harness.notice.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function chapterView(overrides: Partial<ChapterEntryView> = {}): ChapterEntryView {
  return {
    callId,
    version: 4,
    authorityRevision: 2,
    role: "remote",
    stage: "ready",
    remotePresent: false,
    childPresent: false,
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

function read(access: ChapterReadPayload): ChapterEntryState {
  return state({
    access:
      access.kind === "available"
        ? { kind: "available", view: access.view }
        : access.kind === "unavailable"
          ? { kind: "unavailable" }
          : { kind: "error", message: "Invalid chapter entry", code: null },
  });
}

type ElementProps = {
  children?: ReactNode;
  loading?: boolean;
  loadingLabel?: string;
  onPress?: () => void;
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
    if (typeof type === "function" && type !== Text && type !== Button && type !== View) {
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

function render(entry: ChapterEntryState, enabled = true) {
  harness.state.value = entry;
  return flatten(
    ChapterEntryPanel({
      account: "adult_session_1",
      callId,
      enabled,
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

describe("chapter waiting room panel", () => {
  it("uses active chapter controls before the call detail poll catches up", () => {
    const elements = render(state({ recordingActivated: true }));
    expect(texts(elements)).toContain("Active chapter controls");
    expect(texts(elements)).not.toContain("Recording off");
    expect(harness.notice).not.toHaveBeenCalled();
  });
  it("renders accessible loading, retry and empty states", () => {
    const loading = render(state({ access: { kind: "loading" } }));
    expect(texts(loading)).toContain("Checking chapter access…");
    expect(buttons(loading)).toHaveLength(0);

    const empty = render(read({ kind: "unavailable" }));
    expect(texts(empty)).toContain(
      "There is no chapter waiting room available for this call on this phone.",
    );
    const retry = buttons(empty).find((button) =>
      elementText(button.props.children).includes("Check chapter access again"),
    );
    expect(retry).toBeDefined();
    retry?.props.onPress?.();
    expect(harness.coordinator.refresh).toHaveBeenCalled();
  });

  it("renders denied and failure states without exposing join", () => {
    const denied = render(
      state({
        access: {
          kind: "denied",
          message: "This phone does not have access to the chapter waiting room.",
          code: "chapter_access_denied",
        },
      }),
    );
    expect(texts(denied)).toContain("This phone does not have access to the chapter waiting room.");
    expect(
      buttons(denied).some((button) => elementText(button.props.children).includes("Join")),
    ).toBe(false);

    const failure = render(
      state({
        access: {
          kind: "error",
          message: "StoryTime could not check chapter entry.",
          code: null,
        },
      }),
    );
    expect(texts(failure)).toContain("StoryTime could not check chapter entry.");
  });

  it("renders preparing and failed stage copy with a retry", () => {
    const preparing = render(
      state({ access: { kind: "available", view: chapterView({ stage: "preparing" }) } }),
    );
    expect(texts(preparing)).toContain(
      "StoryTime is preparing the chapter waiting room for this call.",
    );
    expect(
      buttons(preparing).some((button) =>
        elementText(button.props.children).includes("Check chapter access again"),
      ),
    ).toBe(true);
    expect(
      buttons(preparing).some((button) =>
        elementText(button.props.children).includes("Join the chapter"),
      ),
    ).toBe(false);

    const failed = render(
      state({ access: { kind: "available", view: chapterView({ stage: "failed" }) } }),
    );
    expect(texts(failed)).toContain("StoryTime could not prepare the chapter waiting room.");
  });

  it("offers one explicit join and no media controls before joining", () => {
    const elements = render(state());
    expect(texts(elements)).toContain("Recording off");
    expect(texts(elements)).toContain(
      "Camera and microphone stay off, and the child can enter only when the nearby adult chooses to join with them.",
    );
    expect(texts(elements)).toContain(
      "StoryTime's server does not show this phone's side in the waiting room yet.",
    );
    expect(texts(elements).toLowerCase()).not.toContain("camera on");
    expect(texts(elements).toLowerCase()).not.toContain("microphone on");
    const join = buttons(elements).find((button) =>
      elementText(button.props.children).includes("Join the chapter waiting room"),
    );
    expect(join).toBeDefined();
    expect(join?.props.loading).toBe(false);
    join?.props.onPress?.();
    expect(harness.coordinator.join).toHaveBeenCalledTimes(1);
  });

  it("shows waiting, connected, reconnect and leave states truthfully", () => {
    const waiting = render(state({ connection: "connected" }));
    expect(texts(waiting)).toContain("Waiting for the other side to arrive.");
    expect(
      buttons(waiting).some((button) =>
        elementText(button.props.children).includes("Leave waiting room on this phone"),
      ),
    ).toBe(true);

    const connected = render(
      state({
        connection: "connected",
        access: {
          kind: "available",
          view: chapterView({ remotePresent: true, childPresent: true }),
        },
      }),
    );
    expect(texts(connected)).toContain("the other side has arrived");

    const reconnecting = render(state({ connection: "reconnecting" }));
    expect(texts(reconnecting)).toContain("Reconnecting to the chapter waiting room.");
    const leave = buttons(reconnecting).find((button) =>
      elementText(button.props.children).includes("Leave waiting room on this phone"),
    );
    leave?.props.onPress?.();
    expect(harness.coordinator.leave).toHaveBeenCalled();

    const joining = render(state({ connection: "joining" }));
    expect(
      buttons(joining).some(
        (button) => button.props.loading === true && button.props.loadingLabel?.includes("Joining"),
      ),
    ).toBe(true);
    expect(
      buttons(joining).some((button) =>
        elementText(button.props.children).includes("Leave waiting room"),
      ),
    ).toBe(true);
  });

  it("offers rejoin after a disconnect and after a local leave", () => {
    const disconnected = render(
      state({
        connection: "disconnected",
        failure: {
          message: "This phone disconnected from the chapter waiting room.",
          code: "chapter_room_disconnected",
          denied: false,
        },
      }),
    );
    expect(texts(disconnected)).toContain("This phone disconnected from the chapter waiting room.");
    const rejoin = buttons(disconnected).find((button) =>
      elementText(button.props.children).includes("Rejoin the chapter waiting room"),
    );
    expect(rejoin).toBeDefined();

    const left = render(
      state({
        notice: {
          kind: "left",
          message:
            "You left the chapter waiting room on this phone. Camera and microphone are off.",
        },
      }),
    );
    expect(texts(left)).toContain("You left the chapter waiting room on this phone.");
    expect(
      buttons(left).some((button) =>
        elementText(button.props.children).includes("Join the chapter waiting room"),
      ),
    ).toBe(true);
  });

  it("pauses without offering join when the screen is disabled", () => {
    const elements = render(state(), false);
    expect(texts(elements)).toContain("Chapter entry is paused on this phone.");
    expect(
      buttons(elements).some((button) => elementText(button.props.children).includes("Join")),
    ).toBe(false);
    const cancelling = flatten(
      ChapterEntryPanel({
        account: "adult_session_1",
        callId,
        enabled: false,
        cancelling: true,
      }),
    );
    expect(texts(cancelling)).toContain("Cancelling the family call.");
  });

  it("renders the recording notice only after the restricted connection exposes the local SID", () => {
    render(state({ connection: "connected" }));
    expect(harness.notice).not.toHaveBeenCalled();

    render(
      state({
        connection: "connected",
        localParticipantSid: "PA_local_adult_1",
      }),
    );
    expect(harness.notice).toHaveBeenCalledTimes(1);
    expect(harness.notice.mock.calls[0][0]).toMatchObject({
      account: "adult_session_1",
      callId,
      participantSid: "PA_local_adult_1",
      role: "remote",
      expectedVersion: 4,
      expectedAuthorityRevision: 2,
      enabled: true,
      foreground: true,
    });

    render(state({ connection: "disconnected" }));
    expect(harness.notice).toHaveBeenCalledTimes(1);
  });

  it("shows child-role adult-mediated copy without implying the child is present", () => {
    const elements = render(
      state({ access: { kind: "available", view: chapterView({ role: "child" }) } }),
    );
    expect(texts(elements)).toContain(
      "Nearby adult: join only when you are ready for the child to enter.",
    );
    expect(texts(elements)).toContain("Waiting for the remote adult.");
    expect(texts(elements)).not.toContain("The child is here");
  });
});
