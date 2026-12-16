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
import { IncomingAccess } from "../components/calls/IncomingCall";
import { ProfileManager } from "../components/profile/ProfileManager";
import { Button } from "../components/ui/Button";
import { Text } from "../components/ui/Text";

const { useAuth, replace, useLocalSearchParams, convexAuth } = vi.hoisted(() => ({
  useAuth: vi.fn(),
  replace: vi.fn(),
  useLocalSearchParams: vi.fn(),
  convexAuth: { value: { isLoading: false, isAuthenticated: false } },
}));

vi.mock("@clerk/expo", () => ({ useAuth }));
vi.mock("convex/react", () => ({
  useConvexAuth: () => convexAuth.value,
  useConvex: () => ({}),
}));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
  Platform: { OS: "ios" },
  StyleSheet: { create: (styles: unknown) => styles },
  View: vi.fn(),
}));
vi.mock("expo-router", () => ({
  Link: vi.fn(),
  useRouter: () => ({ replace }),
  useLocalSearchParams,
  useFocusEffect: vi.fn(),
}));
vi.mock("../components/profile/ProfileManager", () => ({ ProfileManager: vi.fn() }));
vi.mock("../components/ui/Button", () => ({ Button: vi.fn() }));
vi.mock("../components/ui/Screen", () => ({ Screen: vi.fn() }));
vi.mock("../components/ui/Text", () => ({ Text: vi.fn() }));

function screenChildren(screen: ReactElement<{ children: ReactNode }>) {
  return Children.toArray(screen.props.children).filter(
    (
      child,
    ): child is ReactElement<{
      children?: ReactNode;
      onPress?: () => void;
      href?: string;
      access?: unknown;
    }> => isValidElement(child),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  useLocalSearchParams.mockReturnValue({});
  convexAuth.value = { isLoading: false, isAuthenticated: false };
  // Vitest uses the classic JSX transform for Expo's preserved JSX.
  vi.stubGlobal("React", React);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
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

describe("incoming call entry", () => {
  it("checks adult sign-in before reading server call state", () => {
    useAuth.mockReturnValue({ isLoaded: false, isSignedIn: undefined, sessionId: undefined });

    const children = screenChildren(Incoming());

    expect(children.map((child) => child.type)).toEqual([Text, IncomingAccess]);
    expect(children[0]?.props.children).toBe("Family calls");
    expect(children[1]?.props.access).toEqual({ kind: "checking" });
    expect(replace).not.toHaveBeenCalled();
  });

  it("offers adult sign-in without rendering any deep-link call data", () => {
    useAuth.mockReturnValue({
      isLoaded: true,
      isSignedIn: false,
      sessionId: undefined,
      userId: undefined,
    });
    useLocalSearchParams.mockReturnValue({ callId: "call_1", status: "ACCEPTED" });

    const children = screenChildren(Incoming());

    expect(children[1]?.props.access).toEqual({ kind: "signed_out" });
    expect(replace).not.toHaveBeenCalled();
  });

  it("does not open call data when Convex has not verified the adult session", () => {
    useAuth.mockReturnValue({
      isLoaded: true,
      isSignedIn: true,
      sessionId: "session_1",
      userId: "user_1",
    });
    convexAuth.value = { isLoading: false, isAuthenticated: false };

    const children = screenChildren(Incoming());

    expect(children[1]?.props.access).toEqual({ kind: "unverified" });
    expect(replace).not.toHaveBeenCalled();
  });

  it("continues to the server-validated screen only after both auth layers", () => {
    useAuth.mockReturnValue({
      isLoaded: true,
      isSignedIn: true,
      sessionId: "session_1",
      userId: "user_1",
    });
    convexAuth.value = { isLoading: false, isAuthenticated: true };

    const children = screenChildren(Incoming());

    expect(children).toHaveLength(2);
    expect(children[1]?.type).not.toBe(IncomingAccess);
  });

  it("offers only sign-in or dashboard actions from the unauthenticated panel", () => {
    const panel = IncomingAccess({ access: { kind: "signed_out" } }) as ReactElement<{
      children?: ReactNode;
    }>;
    const actions = Children.toArray(panel.props.children) as ReactElement<{ href?: string }>[];

    expect(actions.map((child) => child.type)).toEqual([Text, Link, Link]);
    expect(actions[1]?.props.href).toBe("/(auth)/onboarding");
    expect(actions[2]?.props.href).toBe("/(adult)/dashboard");
  });
});

it("keeps profile management, calls and the Vault as the dashboard actions", () => {
  const children = screenChildren(Dashboard());
  const actions = children.filter((child) => child.type !== Text);

  expect(actions.map((child) => child.type)).toEqual([ProfileManager, Link, Link]);
  expect(actions[1]?.props.href).toBe("/(adult)/calls");
  expect(actions[2]?.props.href).toBe("/(adult)/memory-vault");
});
