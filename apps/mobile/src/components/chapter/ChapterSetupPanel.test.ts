import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chapterSetupCategoryLabels,
  chapterSetupCategoryOrder,
  initialChapterSetupState,
  type ChapterSetupChoice,
  type ChapterSetupRole,
  type ChapterSetupState,
  type ChapterSetupView,
} from "../../lib/chapterSetup";
import type { CallId } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { ChapterSetupPanel } from "./ChapterSetupPanel";
import { ChapterTurnsPanel } from "./ChapterTurnsPanel";

const harness = vi.hoisted(() => ({
  state: { value: null as unknown },
  palette: {
    background: "#D9F5FF",
    surface: "#FFFFFF",
    text: "#222459",
    textMuted: "#4F527B",
    border: "#696C96",
    accent: "#5745D7",
    focus: "#222459",
    disabled: "#515473",
    disabledSurface: "#E9EBF4",
    danger: "#B03535",
  },
  coordinator: {
    refresh: vi.fn(async () => ({ kind: "applied" as const, view: null })),
    choose: vi.fn(async (_optionId: string) => ({ kind: "applied" as const, view: null })),
    lock: vi.fn(async () => ({ kind: "applied" as const, view: null })),
  },
}));

vi.mock("./useChapterSetup", () => ({
  useChapterSetup: () => ({
    coordinator: harness.coordinator,
    state: harness.state.value,
  }),
}));
vi.mock("./ChapterTurnsPanel", () => ({ ChapterTurnsPanel: vi.fn() }));
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: vi.fn(),
  Pressable: vi.fn(),
}));
vi.mock("react-native-svg", () => {
  const svg = vi.fn();
  return {
    default: svg,
    Svg: svg,
    Circle: vi.fn(),
    Ellipse: vi.fn(),
    G: vi.fn(),
    Path: vi.fn(),
    Rect: vi.fn(),
  };
});
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, useContext: () => harness.palette };
});
vi.mock("../ui/Text", () => ({ Text: vi.fn() }));
vi.mock("../ui/Button", () => ({ Button: vi.fn() }));

const callId = "call_setup_panel" as CallId;
const participantSid = "PA_native_setup_1";
const continuation = {
  chapterNumber: 2,
  title: "The Moon Garden",
  summary: "A moon cat searched the garden for the last star.",
};

const fullChoices: ChapterSetupChoice[] = [
  {
    category: "character",
    optionId: "char-moon-cat",
    label: "A moon cat",
    role: "child",
  },
  {
    category: "setting",
    optionId: "set-moon-garden",
    label: "A moon garden",
    role: "remote",
  },
  {
    category: "problem",
    optionId: "prob-lost-star",
    label: "The last star is lost",
    role: "child",
  },
  {
    category: "tone",
    optionId: "tone-cozy",
    label: "Cozy and brave",
    role: "remote",
  },
  {
    category: "visualFormat",
    optionId: "visual-watercolor",
    label: "Soft watercolor pictures",
    role: "child",
  },
];

function view(overrides: Partial<ChapterSetupView> = {}): ChapterSetupView {
  return {
    callId,
    version: 9,
    authorityRevision: 3,
    chapterVersion: 7,
    role: "child",
    phase: "choosing",
    actor: "child",
    category: "character",
    options: [
      { id: "char-moon-cat", label: "A moon cat" },
      { id: "char-rocket-pilot", label: "A rocket pilot" },
    ],
    choices: [],
    batonVersion: 0,
    ...overrides,
  };
}

function state(overrides: Partial<ChapterSetupState> = {}): ChapterSetupState {
  return {
    ...initialChapterSetupState(),
    enabled: true,
    foreground: true,
    callId,
    participantSid,
    role: "child",
    expectedAuthorityRevision: 3,
    access: { kind: "available", view: view() },
    fresh: true,
    expiresAt: Date.now() + 6_000,
    ...overrides,
  };
}

type ElementProps = {
  children?: ReactNode;
  loading?: boolean;
  loadingLabel?: string;
  disabled?: boolean;
  accessibilityRole?: unknown;
  accessibilityState?: { checked?: boolean; disabled?: boolean };
  onPress?: () => void;
  [key: string]: unknown;
};
type TestElement = ReactElement<ElementProps>;

const hostTypes = new Set<unknown>([Text, Button, View, Pressable, ChapterTurnsPanel]);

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
  overrides: Partial<ChapterSetupState> = {},
  props: {
    enabled?: boolean;
    foreground?: boolean;
    role?: ChapterSetupRole;
    account?: string | null;
    callId?: CallId;
    participantSid?: string;
    expectedAuthorityRevision?: number;
  } = {},
) {
  const role = props.role ?? (overrides.role as ChapterSetupRole | null) ?? "child";
  harness.state.value = state({ role, ...overrides });
  return flatten(
    ChapterSetupPanel({
      account: props.account === undefined ? "adult_session_1" : props.account,
      callId: props.callId ?? callId,
      participantSid: props.participantSid ?? participantSid,
      role,
      expectedAuthorityRevision: props.expectedAuthorityRevision ?? 3,
      enabled: props.enabled ?? true,
      foreground: props.foreground ?? true,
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

function radios(elements: TestElement[]) {
  return elements.filter(
    (element) => element.type === Pressable && element.props.accessibilityRole === "radio",
  );
}

function button(elements: TestElement[], label: string) {
  return buttons(elements).find((element) => elementText(element.props.children).includes(label));
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  harness.coordinator.refresh.mockClear();
  harness.coordinator.choose.mockClear();
  harness.coordinator.lock.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("chapter story-setup panel", () => {
  it("keeps the five choices hidden until four confirmed streams are available", () => {
    const elements = render({}, { enabled: false });
    expect(texts(elements)).toContain(
      "Story choices unlock when this phone is in the chapter and all four audio and video streams are confirmed.",
    );
    expect(radios(elements)).toHaveLength(0);
    expect(texts(elements)).not.toContain("A moon cat");
    expect(harness.coordinator.choose).not.toHaveBeenCalled();
  });

  it("pauses on background and while signed out without leaving a control", () => {
    const paused = render({}, { foreground: false });
    expect(texts(paused)).toContain(
      "Story choices are paused while StoryTime is in the background.",
    );
    expect(radios(paused)).toHaveLength(0);

    const signedOut = render({}, { account: null });
    expect(texts(signedOut)).toContain("Sign in again to see this chapter's story.");
    expect(radios(signedOut)).toHaveLength(0);
  });

  it("renders loading, empty, unavailable, denied and error states truthfully", () => {
    const loading = render({ access: { kind: "loading" } });
    expect(texts(loading)).toContain("Checking story choices…");
    expect(radios(loading)).toHaveLength(0);

    const empty = render({ access: { kind: "available", view: view({ options: [] }) } });
    expect(texts(empty)).toContain(
      "Waiting for StoryTime to add the approved choices for this step.",
    );
    expect(radios(empty)).toHaveLength(0);

    const unavailable = render({ access: { kind: "unavailable" } });
    expect(texts(unavailable)).toContain(
      "There are no story choices available for this connection.",
    );
    const retry = button(unavailable, "Check story choices again");
    expect(retry).toBeDefined();
    retry?.props.onPress?.();
    expect(harness.coordinator.refresh).toHaveBeenCalledTimes(1);

    const denied = render({
      access: {
        kind: "denied",
        message: "This phone cannot see the story choices for this chapter.",
        code: "chapter_setup_denied",
      },
    });
    expect(texts(denied)).toContain("This phone cannot see the story choices for this chapter.");
    expect(radios(denied)).toHaveLength(0);

    const error = render({
      access: {
        kind: "error",
        message: "StoryTime could not check the story choices.",
        code: null,
      },
    });
    expect(texts(error)).toContain("StoryTime could not check the story choices.");
  });

  it("shows the child's turn and all approved options", () => {
    const elements = render();
    expect(texts(elements)).toContain("Choice 1 of 5");
    expect(texts(elements)).not.toContain("Previously in");
    expect(texts(elements)).toContain("Character");
    expect(texts(elements)).toContain("Who is this story about?");
    expect(texts(elements)).toContain("Your turn. The child chooses first, then you take turns.");
    expect(texts(elements)).toContain("A moon cat");
    expect(texts(elements)).toContain("A rocket pilot");
    const choices = radios(elements);
    expect(choices).toHaveLength(2);
    expect(choices[0]?.props.accessibilityState).toMatchObject({ checked: false, disabled: false });
    choices[0]?.props.onPress?.();
    expect(harness.coordinator.choose).toHaveBeenCalledWith("char-moon-cat");
    expect(elements.some((element) => element.type === Pressable && element.props.disabled)).toBe(
      false,
    );
  });

  it.each(["child", "remote"] as const)(
    "shows an accessible recap to the %s during the first fresh choice",
    (role) => {
      const elements = render({
        role,
        access: { kind: "available", view: view({ role, continuation }) },
      });
      const heading = elements.find(
        (element) => element.type === Text && elementText(element.props.children) === "Chapter 2",
      );
      expect(heading?.props.accessibilityRole).toBe("header");
      expect(texts(elements)).toContain("Previously in The Moon Garden");
      expect(texts(elements)).toContain(continuation.summary);
      expect(texts(elements)).toContain("Choice 1 of 5");
      expect(texts(elements).match(/Waiting for this choice/g)).toHaveLength(5);
      expect(radios(elements)).toHaveLength(2);
      expect(radios(elements)[0]?.props.accessibilityState).toMatchObject({
        checked: false,
        disabled: role !== "child",
      });
      expect(button(elements, "Lock in this story")).toBeUndefined();
      expect(elements.indexOf(radios(elements)[0]!)).toBeLessThan(elements.indexOf(heading!));
    },
  );

  it("shows the peer's turn as waiting, with attribution already on the board", () => {
    const waiting = render({
      role: "remote",
      access: {
        kind: "available",
        view: view({
          role: "remote",
          actor: "child",
          category: "character",
          choices: [],
        }),
      },
    });
    expect(texts(waiting)).toContain("The child is choosing now.");
    expect(radios(waiting).every((element) => element.props.disabled === true)).toBe(true);

    const synced = render(
      {
        access: {
          kind: "available",
          view: view({
            role: "remote",
            actor: "remote",
            category: "setting",
            choices: [fullChoices[0]],
            options: [
              { id: "set-moon-garden", label: "A moon garden" },
              { id: "set-cloud-sea", label: "A sea of clouds" },
            ],
          }),
        },
      },
      { role: "remote" },
    );
    expect(texts(synced)).toContain("Choice 2 of 5");
    expect(texts(synced)).toContain("A moon cat");
    expect(texts(synced)).toContain("Chosen by the child");
    expect(texts(synced)).toContain("Your story so far");
    expect(radios(synced)).toHaveLength(2);
    expect(texts(synced)).toContain("Your turn.");
  });

  it("lets only the remote adult lock after all five choices and shows the child waiting", () => {
    const confirming = render({
      role: "remote",
      access: {
        kind: "available",
        view: view({
          role: "remote",
          phase: "confirming",
          actor: "remote",
          category: null,
          options: [],
          choices: fullChoices,
          continuation,
        }),
      },
    });
    expect(texts(confirming)).toContain("All five choices are in");
    const lock = button(confirming, "Lock in this story");
    expect(lock).toBeDefined();
    expect(texts(confirming)).toContain(continuation.summary);
    lock?.props.onPress?.();
    expect(harness.coordinator.lock).toHaveBeenCalledTimes(1);
    expect(button(confirming, "Lock in this story")?.props.loading).toBe(false);

    const child = render({
      role: "child",
      access: {
        kind: "available",
        view: view({
          role: "child",
          phase: "confirming",
          actor: "remote",
          category: null,
          options: [],
          choices: fullChoices,
          continuation,
        }),
      },
    });
    expect(texts(child)).toContain("The other grown-up can lock in the story");
    expect(texts(child)).toContain(continuation.summary);
    expect(button(child, "Lock in this story")).toBeUndefined();
  });

  it("keeps the locked choices and binds both roles to their live turn panel", () => {
    const locked = view({
      phase: "locked",
      category: null,
      options: [],
      choices: fullChoices,
      batonVersion: 1,
    });
    const remote = render({
      role: "remote",
      access: { kind: "available", view: { ...locked, role: "remote", actor: "remote" } },
    });
    expect(texts(remote)).toContain("Story locked");
    expect(texts(remote)).not.toContain("Previously in");
    expect(remote.find((element) => element.type === ChapterTurnsPanel)?.props).toMatchObject({
      callId,
      participantSid,
      role: "remote",
      authorityRevision: 3,
      lockedChapterVersion: locked.chapterVersion,
    });
    expect(button(remote, "Lock in this story")).toBeUndefined();
    expect(texts(remote)).toContain("Chosen by the child");

    const child = render({
      role: "child",
      access: { kind: "available", view: { ...locked, role: "child", actor: "child" } },
    });
    expect(child.find((element) => element.type === ChapterTurnsPanel)?.props).toMatchObject({
      callId,
      participantSid,
      role: "child",
      authorityRevision: 3,
    });
    expect(texts(child)).toContain("Chosen by the other grown-up");
  });

  it("hides locked choices and the turn panel after authority or freshness is lost", () => {
    const locked = view({ phase: "locked", category: null, options: [], choices: fullChoices });
    const snapshots: Partial<ChapterSetupState>[] = [
      { fresh: false, access: { kind: "available", view: locked } },
      { access: { kind: "available", view: { ...locked, authorityRevision: 2 } } },
      { access: { kind: "denied", message: "Story access closed.", code: null } },
    ];
    for (const changes of snapshots) {
      const elements = render(changes);
      expect(elements.some((element) => element.type === ChapterTurnsPanel)).toBe(false);
      expect(texts(elements)).not.toContain("A moon cat");
    }
  });

  it("disables every option and asks for a fresh check when the read lease lapses", () => {
    const stale = render({ fresh: false });
    expect(texts(stale)).toContain(
      "The latest choices need a fresh check before anyone can choose.",
    );
    expect(radios(stale).every((element) => element.props.disabled === true)).toBe(true);
    const retry = button(stale, "Check story choices again");
    retry?.props.onPress?.();
    expect(harness.coordinator.refresh).toHaveBeenCalled();
  });

  it("hides the recap through loading, validation failure and stale retry until a fresh view arrives", () => {
    const access = { kind: "available", view: view({ continuation }) } as const;
    expect(texts(render({ access }))).toContain(continuation.summary);

    const loading = render({ access: { kind: "loading" } });
    expect(texts(loading)).toContain("Checking story choices…");
    expect(texts(loading)).not.toContain(continuation.summary);

    const failed = render({
      access: { kind: "error", message: "Story choices could not be verified.", code: null },
    });
    expect(texts(failed)).toContain("Story choices could not be verified.");
    expect(texts(failed)).not.toContain(continuation.summary);
    expect(radios(failed)).toHaveLength(0);
    button(failed, "Check story choices again")?.props.onPress?.();

    const failedRefresh = render({
      access,
      failure: { kind: "error", message: "Connection interrupted.", code: null },
      notice: { kind: "warning", message: "Connection interrupted." },
    });
    expect(texts(failedRefresh)).toContain("Connection interrupted.");
    expect(texts(failedRefresh)).not.toContain(continuation.summary);
    expect(radios(failedRefresh)).toHaveLength(2);

    expect(texts(render({ access, expiresAt: 0 }))).not.toContain(continuation.summary);
    const stale = render({ access, fresh: false });
    expect(texts(stale)).not.toContain(continuation.summary);
    expect(texts(stale)).toContain("The latest choices need a fresh check");
    button(stale, "Check story choices again")?.props.onPress?.();
    expect(harness.coordinator.refresh).toHaveBeenCalledTimes(2);
    expect(texts(render({ access }))).toContain(continuation.summary);
  });

  it("does not reuse a recap from a gated or replaced setup", () => {
    const access = { kind: "available", view: view({ continuation }) } as const;
    for (const props of [
      { enabled: false },
      { foreground: false },
      { account: null },
      { callId: "another_call" as CallId },
      { participantSid: "PA_native_setup_replacement" },
      { expectedAuthorityRevision: 4 },
      { role: "remote" as const },
    ]) {
      const elements = render({ access }, props);
      expect(texts(elements)).not.toContain(continuation.summary);
      expect(radios(elements)).toHaveLength(0);
    }
    expect(texts(render())).not.toContain(continuation.summary);
  });

  it("shows command progress without optimistically adding the choice", () => {
    const pending = render({ pending: "choose" });
    expect(texts(pending)).toContain("Saving your choice…");
    expect(texts(pending)).not.toContain("Chosen by the child");
    expect(radios(pending).every((element) => element.props.disabled === true)).toBe(true);
    expect(radios(pending)).toHaveLength(2);
  });

  it("renders all five categories only from the server's ordered choices", () => {
    const synced = render({
      access: {
        kind: "available",
        view: view({
          phase: "locked",
          category: null,
          options: [],
          choices: fullChoices,
          batonVersion: 1,
        }),
      },
    });
    for (const category of chapterSetupCategoryOrder) {
      expect(texts(synced)).toContain(chapterSetupCategoryLabels[category]);
    }
    expect(texts(synced)).toContain("Soft watercolor pictures");
  });
});
