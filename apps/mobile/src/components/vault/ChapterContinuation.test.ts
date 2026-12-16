import { ConvexError } from "convex/values";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createContinuationRequests,
  type ContinuationRequest,
} from "../../lib/chapterContinuation";
import { Button } from "../ui/Button";
import { ChapterContinuation } from "./ChapterContinuation";

// Retain hook slots across preview notifications. VaultRoute remounts the tree on session changes.
const screen = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  cleanups: [] as (() => void)[],
  access: null as unknown,
  preview: null as unknown,
  replace: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState(initial: unknown) {
    const index = screen.cursor++;
    screen.slots[index] ??= initial;
    return [screen.slots[index], (value: unknown) => (screen.slots[index] = value)];
  },
  useRef: (current: unknown) => (screen.slots[screen.cursor++] ??= { current }),
  useMemo: (create: () => unknown) => create(),
  useCallback: (callback: unknown) => callback,
  useLayoutEffect: (effect: () => () => void) => {
    screen.slots[screen.cursor++] ??= screen.cleanups.push(effect());
  },
}));
vi.mock("expo-router", () => ({
  Link: vi.fn(),
  useRouter: () => ({ replace: screen.replace }),
  useFocusEffect: (effect: () => () => void) => {
    screen.slots[screen.cursor++] ??= screen.cleanups.push(effect());
  },
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: vi.fn() }) },
  Platform: { OS: "ios" },
}));
vi.mock("../ui/Button", () => ({ Button: vi.fn() }));
vi.mock("../ui/Text", () => ({ Text: vi.fn() }));
vi.mock("./VaultRoute", () => ({
  useVaultContinuationAccess: () => screen.access,
  useVaultQuery: () => screen.preview,
  VaultLoading: vi.fn(),
}));

const chapterId = "source_chapter";
const expected = {
  chapterId,
  expectedChapterNumber: 2,
  requestId: "c6ff3b6f-711e-4292-a553-36c605210a26",
};
const receipt = { callId: "saved_call", chapterId: "saved_chapter", chapterNumber: 2 };
function preview(nextChapterNumber: number) {
  return {
    kind: "ready",
    value: { chapterNumber: 1, nextChapterNumber, title: "Trail", summary: "A path." },
  };
}

function render() {
  screen.cursor = 0;
  const buttons = new Map<string, (() => void) | undefined>();
  function visit(node: React.ReactNode) {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement<{ children?: React.ReactNode; onPress?: () => void }>(child))
        return;
      if (child.type === Button) buttons.set(String(child.props.children), child.props.onPress);
      visit(child.props.children);
    });
  }
  const root = ChapterContinuation({ chapterId, children: "Replay" });
  if (typeof root.type === "function") visit(root.type(root.props));
  else visit(root);
  return buttons;
}

function press(label: string) {
  const action = render().get(label);
  expect(action, label).toBeTypeOf("function");
  action?.();
}

function mount({ commit = true } = {}) {
  const uuid = vi.fn(() => expected.requestId);
  const requests = createContinuationRequests(uuid);
  const start = vi.spyOn(requests, "start");
  const response = Promise.withResolvers<typeof receipt>();
  const saved = new Map<string, typeof receipt>();
  const mutation = vi.fn((_ref: unknown, request: ContinuationRequest) => {
    const prior = saved.get(request.requestId);
    if (prior) return Promise.resolve(prior);
    if (commit) saved.set(request.requestId, receipt);
    return response.promise;
  });
  const refresh = vi.fn();
  screen.access = { requests, client: { mutation }, refresh };
  screen.preview = preview(2);
  press("Continue adventure");
  expect(mutation).not.toHaveBeenCalled();
  return { requests, start, response, saved, mutation, uuid, refresh };
}

function unmount() {
  for (const cleanup of screen.cleanups.splice(0)) cleanup();
  screen.slots.length = 0;
}
beforeEach(() => {
  vi.stubGlobal("React", React);
  screen.replace.mockClear();
});
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

describe("ChapterContinuation", () => {
  it.each(["before", "after"])(
    "recovers one saved call when preview advances %s response loss",
    async (order) => {
      const { response, saved, mutation, start, uuid, requests } = mount();
      press("Request new family call");
      expect(saved.size).toBe(1);
      if (order === "before") {
        screen.preview = preview(3);
        expect(render().size).toBe(0);
      }
      response.reject(new Error("transport lost"));
      await start.mock.results[0]!.value;
      if (order === "after") {
        expect(render().has("Retry call request")).toBe(true);
        screen.preview = preview(3);
      }
      expect(render().has("Check Calls")).toBe(true);
      expect(render().has("Request new family call")).toBe(false);
      expect(mutation).toHaveBeenCalledTimes(1);
      expect(screen.replace).not.toHaveBeenCalled();
      press("Retry call request");
      await start.mock.results[1]!.value;
      expect(mutation.mock.calls.map(([, request]) => request)).toEqual([expected, expected]);
      expect(uuid).toHaveBeenCalledTimes(1);
      expect([...saved.values()]).toEqual([receipt]);
      expect(requests.pending(chapterId)).toBeUndefined();
      expect(screen.replace.mock.calls).toEqual([["/(adult)/calls"]]);
    },
  );

  it.each(["call_version_conflict", "call_request_conflict"])(
    "keeps %s definitive",
    async (code) => {
      const { response, start, mutation, refresh, saved } = mount({ commit: false });
      press("Request new family call");
      screen.preview = preview(3);
      response.reject(new ConvexError({ code }));
      await start.mock.results[0]!.value;
      expect(render().has("Retry call request")).toBe(false);
      expect(render().has("Request new family call")).toBe(false);
      if (code === "call_version_conflict") {
        press("Refresh continuation preview");
        expect(refresh).toHaveBeenCalledOnce();
      } else expect(render().has("Check Calls")).toBe(true);
      expect(mutation).toHaveBeenCalledOnce();
      expect(saved.size).toBe(0);
      expect(screen.replace).not.toHaveBeenCalled();
    },
  );

  it.each(["call_access_denied", "call_chapter_unavailable", "call_consent_unavailable"])(
    "requires a fresh preview after %s even if an advanced preview is cached",
    async (code) => {
      const { response, start, mutation, refresh, saved } = mount({ commit: false });
      press("Request new family call");
      screen.preview = preview(3);
      response.reject(new ConvexError({ code }));
      await start.mock.results[0]!.value;
      expect(render().has("Retry call request")).toBe(false);
      expect(render().has("Request new family call")).toBe(false);
      press("Refresh continuation preview");
      expect(refresh).toHaveBeenCalledOnce();
      expect(mutation).toHaveBeenCalledOnce();
      expect(saved.size).toBe(0);
      expect(screen.replace).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "denied" },
    { kind: "ready", value: null },
    { kind: "error" },
    { kind: "loading" },
  ])("withholds retry for %j", async (state) => {
    const { response, start } = mount();
    press("Request new family call");
    response.reject(new Error("transport lost"));
    await start.mock.results[0]!.value;
    screen.preview = state;
    expect(render().has("Retry call request")).toBe(false);
    expect(render().has("Request new family call")).toBe(false);
  });

  it("ignores late success after focus loss and isolates the next adult session", async () => {
    const first = mount();
    press("Request new family call");
    unmount();
    const second = mount();
    screen.preview = preview(3);
    first.response.resolve(receipt);
    await first.start.mock.results[0]!.value;
    expect(screen.replace).not.toHaveBeenCalled();
    expect(render().has("Retry call request")).toBe(false);
    expect(second.requests.pending(chapterId)).toBeUndefined();
    expect(second.mutation).not.toHaveBeenCalled();
  });
});
