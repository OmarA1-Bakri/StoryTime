import * as React from "react";
import { isValidElement, type ReactNode } from "react";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterTurnView, ChapterTurnsState } from "../../lib/chapterTurns";
import type { CallId } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { ChapterTurnIllustration } from "./ChapterTurnIllustration";
import { ChapterTurnsPanel } from "./ChapterTurnsPanel";

const harness = vi.hoisted(() => ({
  state: null as ChapterTurnsState | null,
  now: 0,
  send: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useContext: () => ({ background: "#fff", border: "#000" }),
  useMemo: (make: () => unknown) => make(),
  useRef: (current: unknown) => ({ current }),
  useEffect: () => undefined,
  useLayoutEffect: () => undefined,
  useState: () => [null, vi.fn()],
  useSyncExternalStore: () => harness.state,
}));
vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: true, isSignedIn: true }) }));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Platform: { OS: "android" },
  StyleSheet: { create: (styles: unknown) => styles },
  View: vi.fn(),
}));
vi.mock("../ui/Text", () => ({ Text: vi.fn() }));
vi.mock("../ui/Button", () => ({ Button: vi.fn() }));
vi.mock("./ChapterTurnIllustration", () => ({ ChapterTurnIllustration: vi.fn() }));
vi.mock("./chapterSessionClient", () => ({
  chapterSandboxEnabled: () => true,
  chapterSessionClient: vi.fn(),
}));
vi.mock("../../lib/chapterTurns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/chapterTurns")>()),
  chapterTurnNow: () => harness.now,
  createChapterTurnsCoordinator: () => ({ send: harness.send, refresh: harness.refresh }),
}));

const callId = "test_call" as CallId;
const checkpoint: ChapterTurnView = {
  callId,
  role: "remote",
  holder: "child",
  version: 5,
  authorityRevision: 2,
  chapterVersion: 4,
  batonVersion: 8,
  phase: "checkpoint",
  serverNow: 1_000_000,
  expiresAt: null,
  checkpointAt: 1_000_000,
  hardEndAt: 1_900_000,
  scene: { version: 2, art: "ocean", caption: "The boat found the stars.", fallback: false },
};

type Props = { children?: ReactNode; onPress?: () => void; accessibilityLiveRegion?: string };
function render(view: ChapterTurnView, extras: Partial<ChapterTurnsState> = {}) {
  harness.state = {
    access: {
      kind: "ready",
      view,
      timing: { expiresAt: null, checkpointAt: 0, hardEndAt: 900_000 },
    },
    pending: null,
    retry: null,
    ...extras,
  };
  const buttons = new Map<ReactNode, Props>();
  const text = new Map<ReactNode, Props>();
  function visit(node: ReactNode) {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!isValidElement<Props>(node)) return;
    if (node.type === Button) buttons.set(node.props.children, node.props);
    if (node.type === Text) text.set(node.props.children, node.props);
    if (
      typeof node.type === "function" &&
      ![Button, Text, View, ChapterTurnIllustration].some((host) => host === node.type)
    ) {
      visit((node.type as (props: Props) => ReactNode)(node.props));
    } else {
      visit(node.props.children);
    }
  }
  visit(
    ChapterTurnsPanel({
      callId,
      participantSid: "PA_test",
      role: view.role,
      authorityRevision: view.authorityRevision,
      lockedChapterVersion: view.chapterVersion,
    }),
  );
  return { buttons, text };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("React", React);
  harness.now = 0;
});

afterEach(() => vi.unstubAllGlobals());

describe("mobile chapter checkpoint presentation", () => {
  it("offers labeled decisions and forwards the selected action for the remote adult", () => {
    const { buttons, text } = render(checkpoint);
    expect([...buttons.keys()]).toEqual([
      "Continue for up to 5 minutes",
      "Pause and save",
      "Create an ending",
      "End now",
    ]);
    expect(text.get("Time to decide what happens next")?.accessibilityLiveRegion).toBe("polite");
    buttons.get("Create an ending")?.onPress?.();
    expect(harness.send).toHaveBeenCalledWith("ending");

    const retry = render(checkpoint, { retry: "ending" });
    expect([...retry.buttons.keys()]).toEqual(["Try again · Create an ending"]);
    retry.buttons.get("Try again · Create an ending")?.onPress?.();
    expect(harness.send).toHaveBeenCalledTimes(2);
  });

  it("keeps choices private and shows the prior scene throughout waiting and the locked outcome", () => {
    const child = { ...checkpoint, role: "child" } as const;
    const waiting = render(child);
    expect(waiting.buttons.size).toBe(0);
    expect(waiting.text.get("Waiting for your grown-up…")?.accessibilityLiveRegion).toBe("polite");
    expect(waiting.text.has(child.scene?.caption)).toBe(true);

    const locked = render({ ...child, phase: "locked" });
    expect(locked.buttons.size).toBe(0);
    expect(locked.text.has("Story turns are on hold.")).toBe(true);
    expect(locked.text.has(child.scene?.caption)).toBe(true);
    expect(harness.send).not.toHaveBeenCalled();
  });

  it("offers a status check at the hard end without presenting an adult decision", () => {
    harness.now = 900_000;
    const { buttons, text } = render(checkpoint);
    expect([...buttons.keys()]).toEqual(["Check chapter status"]);
    expect(text.has("Time is up. Checking the chapter’s status…")).toBe(true);
    buttons.get("Check chapter status")?.onPress?.();
    expect(harness.refresh).toHaveBeenCalledTimes(1);
  });
});
