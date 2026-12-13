import { Link } from "expo-router";
import * as React from "react";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Dashboard from "../app/(adult)/dashboard";
import Confirm from "../app/call/confirm/[sessionId]";
import Connect from "../app/call/connect/[sessionId]";
import Handoff from "../app/call/handoff/[sessionId]";
import Incoming from "../app/call/incoming";
import Waiting from "../app/call/waiting/[sessionId]";
import { ProfileManager } from "../components/profile/ProfileManager";
import { Button } from "../components/ui/Button";
import { Text } from "../components/ui/Text";

const { useAuth, replace, useLocalSearchParams } = vi.hoisted(() => ({
  useAuth: vi.fn(),
  replace: vi.fn(),
  useLocalSearchParams: vi.fn(),
}));

vi.mock("@clerk/expo", () => ({ useAuth }));
vi.mock("expo-router", () => ({
  Link: vi.fn(),
  useRouter: () => ({ replace }),
  useLocalSearchParams,
}));
vi.mock("../components/profile/ProfileManager", () => ({ ProfileManager: vi.fn() }));
vi.mock("../components/ui/Button", () => ({ Button: vi.fn() }));
vi.mock("../components/ui/Screen", () => ({ Screen: vi.fn() }));
vi.mock("../components/ui/Text", () => ({ Text: vi.fn() }));

function screenChildren(screen: ReactElement<{ children: ReactNode }>) {
  return Children.toArray(screen.props.children).filter(
    (child): child is ReactElement<{ children?: ReactNode; onPress?: () => void; href?: string }> =>
      isValidElement(child),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  // Vitest uses the classic JSX transform for Expo's preserved JSX.
  vi.stubGlobal("React", React);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ["incoming", Incoming],
  ["connect", Connect],
  ["waiting", Waiting],
  ["confirm", Confirm],
  ["handoff", Handoff],
] as const)("%s call entry", (_name, Route) => {
  it("waits for adult auth before offering any navigation", () => {
    useAuth.mockReturnValue({ isLoaded: false, isSignedIn: undefined });

    const children = screenChildren(Route());

    expect(children.map((child) => child.type)).toEqual([Text]);
    expect(children[0]?.props.children).toBe("Checking adult sign-in…");
    expect(replace).not.toHaveBeenCalled();
  });

  it("offers adult sign-in when signed out", () => {
    useAuth.mockReturnValue({ isLoaded: true, isSignedIn: false });

    const children = screenChildren(Route());

    expect(children.map((child) => child.type)).toEqual([Text, Text, Button]);
    expect(children[2]?.props.children).toBe("Adult sign in");
    expect(replace).not.toHaveBeenCalled();
    children[2]?.props.onPress?.();
    expect(replace.mock.calls).toEqual([["/(auth)/onboarding"]]);
  });

  it.each([
    ["missing", {}],
    ["invalid", { sessionId: ["unexpected", "route-text"] }],
    ["unverified", { sessionId: "session-123" }],
  ])("ignores %s session data and offers only the adult dashboard", (_kind, params) => {
    useAuth.mockReturnValue({ isLoaded: true, isSignedIn: true });
    useLocalSearchParams.mockReturnValue(params);

    const children = screenChildren(Route());

    expect(children.map((child) => child.type)).toEqual([Text, Text, Button]);
    expect(children.map((child) => child.props.children)).toEqual([
      "Adventure Call unavailable",
      "Calls require a session confirmed by StoryTime.",
      "Back to adult dashboard",
    ]);
    expect(useLocalSearchParams).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    children[2]?.props.onPress?.();
    expect(replace.mock.calls).toEqual([["/(adult)/dashboard"]]);
  });
});

it("keeps profile management and the Vault as the dashboard actions", () => {
  const children = screenChildren(Dashboard());
  const actions = children.filter((child) => child.type !== Text);

  expect(actions.map((child) => child.type)).toEqual([ProfileManager, Link]);
  expect(actions[1]?.props.href).toBe("/(adult)/memory-vault");
});
