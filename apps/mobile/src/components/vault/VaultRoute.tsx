import { useAuth, useSession } from "@clerk/expo";
import { useNetInfo } from "@react-native-community/netinfo";
import { ConvexReactClient } from "convex/react";
import { makeFunctionReference, type FunctionArgs, type FunctionReference } from "convex/server";
import { Link, useFocusEffect } from "expo-router";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AppState, Platform } from "react-native";
import { createContinuationRequests } from "../../lib/chapterContinuation";
import {
  readVaultQuery,
  vaultDenied,
  vaultRouteAccess,
  type VaultQueryState,
} from "../../lib/chapterVault";
import {
  nativeCallPlatform,
  resolveCallEnvironment,
  type CallEnvironment,
  type CallPlatform,
} from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Screen } from "../ui/Screen";
import { Text } from "../ui/Text";

const registerDevice = makeFunctionReference<
  "mutation",
  { environment: CallEnvironment; platform: CallPlatform },
  unknown
>("devices:register");

type ClerkSession = NonNullable<ReturnType<typeof useSession>["session"]>;
type VaultAccess = {
  client: ConvexReactClient;
  getBearer: () => Promise<string | null>;
  refresh: () => void;
};

const ContinuationAccess = createContext<
  (VaultAccess & { requests: ReturnType<typeof createContinuationRequests> }) | null
>(null);

export function useVaultContinuationAccess() {
  return useContext(ContinuationAccess);
}

function useForegroundVault() {
  const [focused, setFocused] = useState(false);
  const [visibility, setVisibility] = useState({ foreground: false, version: 0 });
  const [focusVersion, setFocusVersion] = useState(0);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => {
        setFocused(false);
        setFocusVersion((value) => value + 1);
      };
    }, []),
  );
  useLayoutEffect(() => {
    const update = (foreground: boolean) =>
      setVisibility((previous) => ({
        foreground,
        version: foreground ? previous.version : previous.version + 1,
      }));
    const change = AppState.addEventListener("change", (next) => update(next === "active"));
    const blur =
      Platform.OS === "android" ? AppState.addEventListener("blur", () => update(false)) : null;
    const focus =
      Platform.OS === "android"
        ? AppState.addEventListener("focus", () => update(AppState.currentState === "active"))
        : null;
    update(AppState.currentState === "active");
    return () => {
      change.remove();
      blur?.remove();
      focus?.remove();
    };
  }, []);
  return { focused, foreground: visibility.foreground, version: focusVersion + visibility.version };
}

export function VaultRoute({
  title,
  navigation,
  children,
}: {
  title: string;
  navigation?: ReactNode;
  children: (access: VaultAccess) => ReactNode;
}) {
  const auth = useAuth({ treatPendingAsSignedOut: true });
  const { session, isLoaded: sessionLoaded } = useSession();
  const [continuation, setContinuation] = useState(() => ({
    sessionId: auth.sessionId,
    requests: createContinuationRequests(),
  }));
  if (continuation.sessionId !== auth.sessionId) {
    setContinuation({ sessionId: auth.sessionId, requests: createContinuationRequests() });
  }
  const net = useNetInfo();
  const visibility = useForegroundVault();
  const access = vaultRouteAccess({
    ...visibility,
    authLoaded: auth.isLoaded && sessionLoaded,
    signedIn: auth.isSignedIn === true,
    account: { userId: auth.userId, sessionId: auth.sessionId },
    session: session ? { userId: session.user.id, sessionId: session.id } : null,
    offline: net.isConnected === false || net.isInternetReachable === false,
  });

  let content: ReactNode;
  switch (access) {
    case "inactive":
      content = null;
      break;
    case "loading":
      content = <VaultLoading>Checking your adult session…</VaultLoading>;
      break;
    case "denied":
      content = (
        <>
          <Text accessibilityRole="alert">Sign in as an adult to open the Memory Vault.</Text>
          <Link href="/(auth)/onboarding" asChild>
            <Button>Adult sign in</Button>
          </Link>
        </>
      );
      break;
    case "offline":
      content = <Text accessibilityRole="alert">Reconnect to open the Memory Vault.</Text>;
      break;
    case "ready":
      if (session) {
        content = (
          <VaultSession
            key={`${session.id}:${visibility.version}`}
            session={session}
            convexAudience={auth.sessionClaims?.aud === "convex"}
          >
            {(connection) => (
              <ContinuationAccess.Provider
                value={{ ...connection, requests: continuation.requests }}
              >
                {children(connection)}
              </ContinuationAccess.Provider>
            )}
          </VaultSession>
        );
      }
      break;
  }

  return (
    <Screen>
      <Text variant="title">{title}</Text>
      {content}
      {navigation}
    </Screen>
  );
}

type NetworkState =
  { kind: "loading" | "denied" | "error" } | { kind: "ready"; client: ConvexReactClient };

function VaultSession({
  session,
  convexAudience,
  children,
}: {
  session: ClerkSession;
  convexAudience: boolean;
  children: (access: VaultAccess) => ReactNode;
}) {
  const [attempt, setAttempt] = useState(0);
  const refresh = () => setAttempt((value) => value + 1);
  return (
    <VaultConnection
      key={attempt}
      session={session}
      convexAudience={convexAudience}
      refresh={refresh}
    >
      {children}
    </VaultConnection>
  );
}

function VaultConnection({
  session,
  convexAudience,
  refresh,
  children,
}: {
  session: ClerkSession;
  convexAudience: boolean;
  refresh: () => void;
  children: (access: VaultAccess) => ReactNode;
}) {
  const [state, setState] = useState<NetworkState>({ kind: "loading" });
  const sessionRef = useRef(session);
  useLayoutEffect(() => {
    sessionRef.current = session;
  }, [session]);
  const getBearer = useCallback(() => sessionRef.current.getToken({ skipCache: true }), []);

  useEffect(() => {
    const url = process.env.EXPO_PUBLIC_CONVEX_URL;
    const platform = nativeCallPlatform(Platform.OS);
    if (!url || !platform) {
      setState({ kind: "error" });
      return;
    }

    // Each focused adult session has its own query cache. A different Clerk session, retry, or
    // foreground entry gets a fresh client and cannot display previous cached family data.
    const client = new ConvexReactClient(url, { logger: false });
    const environment = resolveCallEnvironment(process.env.EXPO_PUBLIC_APP_ENV);
    let closed = false;
    let registered = false;
    const connectionTimeout = setTimeout(() => fail("error"), 12_000);
    const unsubscribe = client.subscribeToConnectionState((connection) => {
      if (connection.hasEverConnected && !connection.isWebSocketConnected) fail("error");
    });

    function fail(kind: "error" | "denied") {
      if (!closed) {
        close();
        setState({ kind });
      }
    }

    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(connectionTimeout);
      unsubscribe();
      void client.close();
    }

    client.setAuth(
      async ({ forceRefreshToken }) => {
        if (closed) return null;
        try {
          const token = await sessionRef.current.getToken({
            template: convexAudience ? undefined : "convex",
            skipCache: forceRefreshToken,
          });
          if (!closed && !token) fail("denied");
          return closed ? null : token;
        } catch {
          fail("error");
          return null;
        }
      },
      (authenticated) => {
        if (closed) return;
        if (!authenticated) {
          fail("denied");
          return;
        }
        if (registered) return;
        registered = true;
        void client.mutation(registerDevice, { environment, platform }).then(
          () => {
            if (!closed) {
              clearTimeout(connectionTimeout);
              setState({ kind: "ready", client });
            }
          },
          (error: unknown) => fail(vaultDenied(error) ? "denied" : "error"),
        );
      },
    );
    return close;
  }, [convexAudience]);

  switch (state.kind) {
    case "loading":
      return <VaultLoading>Connecting to the Memory Vault…</VaultLoading>;
    case "denied":
      return <VaultDenied retry={refresh} />;
    case "error":
      return <VaultError retry={refresh} />;
    case "ready":
      return children({ client: state.client, getBearer, refresh });
  }
}

export function useVaultQuery<Query extends FunctionReference<"query">, T>(
  client: ConvexReactClient,
  reference: Query,
  args: FunctionArgs<Query>,
  read: (value: unknown) => T,
): VaultQueryState<T> {
  const [state, setState] = useState<VaultQueryState<T>>({ kind: "loading" });
  useLayoutEffect(() => {
    const watch = client.watchQuery(reference, args);
    const timeout = setTimeout(() => setState({ kind: "error" }), 12_000);
    function update() {
      const latest = readVaultQuery(watch.localQueryResult, read);
      if (latest.kind !== "loading") clearTimeout(timeout);
      setState(latest);
    }
    const stop = watch.onUpdate(update);
    update();
    return () => {
      clearTimeout(timeout);
      stop();
    };
  }, [client, reference, args, read]);
  return state;
}

export function VaultLoading({ children }: { children: ReactNode }) {
  return (
    <Text accessibilityLiveRegion="polite" accessibilityState={{ busy: true }}>
      {children}
    </Text>
  );
}

export function VaultDenied({ retry }: { retry: () => void }) {
  return (
    <>
      <Text accessibilityRole="alert">This content is unavailable to this adult session.</Text>
      <Button tone="secondary" onPress={retry}>
        Check access again
      </Button>
    </>
  );
}

export function VaultError({ retry }: { retry: () => void }) {
  return (
    <>
      <Text accessibilityRole="alert">
        The Memory Vault could not connect. Check your connection and try again.
      </Text>
      <Button tone="secondary" onPress={retry}>
        Retry
      </Button>
    </>
  );
}
