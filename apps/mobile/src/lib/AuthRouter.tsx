import { useAuth, useSession } from "@clerk/expo";
import type { ChildModeReturnPayload } from "@storytime/validators/src/recentAuth";
import { ConvexHttpClient } from "convex/browser";
import { useConvex, useConvexAuth, useConvexConnectionState } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Stack, useNavigationContainerRef, useRouter, useSegments, useSitemap } from "expo-router";
import * as SecureStore from "expo-secure-store";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AppState, BackHandler, Platform, StatusBar, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { AccountStatusGate } from "../components/account/AccountStatusGate";
import { AdultSafetyAlerts } from "../components/calls/AdultSafetyAlerts";
import { CallNotificationListener } from "../components/calls/CallNotificationListener";
import { CallPushRefresh } from "../components/calls/CallPushRefresh";
import { ChildModeGate } from "../components/chapter/ChildModeGate";
import { Button } from "../components/ui/Button";
import { Text } from "../components/ui/Text";
import { PaletteContext, palettes } from "../components/ui/theme";
import { AdultIdentityBootstrap } from "./AdultIdentityBootstrap";
import { accountDeletionEnabled, createAccountDeletionTransport } from "./accountDeletion";
import { accountDeletionSession } from "./accountDeletionFlow";
import { acknowledgeSafetyAlert, pendingSafetyAlerts } from "./adultSafetyAlerts";
import { tokenMatchesAdultSession } from "./adultReverification";
import { callNotificationEnvironment } from "./callNotificationResponse";
import { createCallPushSerial } from "./callPushRefresh";
import {
  createChildModeGate,
  createHandoffLobby,
  parseChildHandoffIntent,
  withinChildModeDeadline,
  type ChildHandoffIntent,
  type ChildModeGateState,
  type ChildSafetyAction,
  type ChildSafetyRequest,
  type PauseLobby,
  type RunChildHandoff,
} from "./childMode";
import { nativeCallPlatform, type CallId } from "./foregroundCalls";

const stateQuery = makeFunctionReference<"query">("childMode:state");
const notificationCallQuery = makeFunctionReference<"query", { callId: CallId }, unknown>(
  "callInbox:detail",
);
const reconcile = makeFunctionReference<"mutation", ChildHandoffIntent, unknown>(
  "childMode:reconcileHandoff",
);
const returnMutation = makeFunctionReference<
  "mutation",
  ChildModeReturnPayload & { recentAuthProof: string },
  unknown
>("childMode:returnToAdult");
const safetyMutation = makeFunctionReference<"mutation", ChildSafetyRequest, unknown>(
  "childMode:requestSafetyStop",
);

let pendingStoreWork: Promise<unknown> = Promise.resolve();
function serializedStore<Result>(run: () => Promise<Result>): Promise<Result> {
  const work = pendingStoreWork.then(run, run);
  pendingStoreWork = work;
  return work;
}

type HandoffAccess = {
  run: RunChildHandoff;
  pending: boolean;
  registerPause: (callId: CallId, pause: PauseLobby) => () => void;
};
const HandoffContext = createContext<HandoffAccess | null>(null);
export const ChildModeHandoffCall = createContext<CallId | null>(null);
const unavailableHandoff: RunChildHandoff = async () => {
  throw new Error("Child mode status unavailable");
};
const unregisterNoop = () => {};

export function useChildModeHandoff(): RunChildHandoff {
  return useContext(HandoffContext)?.run ?? unavailableHandoff;
}

export function useChildModeHandoffPending(): boolean {
  return useContext(HandoffContext)?.pending ?? false;
}

export function useRegisterChildModeHandoffPause() {
  const callId = useContext(ChildModeHandoffCall);
  const registerPause = useContext(HandoffContext)?.registerPause;
  return useCallback(
    (pause: PauseLobby) =>
      callId && registerPause ? registerPause(callId, pause) : unregisterNoop,
    [callId, registerPause],
  );
}

export function AuthRouter() {
  const auth = useAuth({ treatPendingAsSignedOut: true });
  const { session } = useSession();
  if (!auth.isLoaded) return <ChildModeGate state={{ kind: "checking" }} />;
  if (!auth.isSignedIn) return <RouteStack signedIn={false} />;
  if (
    !session ||
    session.id !== auth.sessionId ||
    session.user.id !== auth.userId ||
    !/^[A-Za-z0-9_-]+$/.test(session.id)
  ) {
    return <ChildModeGate state={{ kind: "checking" }} />;
  }
  return (
    <SessionRouter
      key={`${session.user.id}:${session.id}`}
      session={session}
      usesConvexAudience={auth.sessionClaims?.aud === "convex"}
      signOut={() => auth.signOut({ sessionId: session.id })}
    />
  );
}

function SessionRouter({
  session,
  usesConvexAudience,
  signOut,
}: {
  session: NonNullable<ReturnType<typeof useSession>["session"]>;
  usesConvexAudience: boolean;
  signOut: () => Promise<void>;
}) {
  const convex = useConvex();
  const { isAuthenticated } = useConvexAuth();
  const { isWebSocketConnected } = useConvexConnectionState();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const allowed = foreground && isAuthenticated && isWebSocketConnected;
  const credentials = useRef({ session, usesConvexAudience });
  const [lobby] = useState(createHandoffLobby);
  const [handledNotifications] = useState(() => new Map<CallId, number>());
  const [serializeCallPush] = useState(() => createCallPushSerial());
  const userId = session.user.id;
  const sessionId = session.id;
  useLayoutEffect(
    () => () => accountDeletionSession.clear({ userId, sessionId }),
    [userId, sessionId],
  );
  useLayoutEffect(() => {
    credentials.current = { session, usesConvexAudience };
  }, [session, usesConvexAudience]);
  const storageKey = `storytime.child.handoff.${session.id}`;
  const secureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

  const withFreshSession = useCallback(async function <Result>(
    run: (client: ConvexHttpClient, token: string) => Promise<Result>,
    isCurrent?: () => boolean,
  ) {
    const url = process.env.EXPO_PUBLIC_CONVEX_URL;
    if (!url) throw new Error("Child mode status unavailable");
    const current = credentials.current;
    const token = await current.session.getToken({
      skipCache: true,
      ...(current.usesConvexAudience ? {} : { template: "convex" }),
    });
    if (!token) throw new Error("Child mode status unavailable");
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 12_000);
    try {
      return await run(
        new ConvexHttpClient(url, {
          auth: token,
          logger: false,
          fetch: (input, init) => {
            if (isCurrent && !isCurrent())
              return Promise.reject(new Error("Adult session unavailable"));
            return fetch(input, { ...init, cache: "no-store", signal: controller.signal });
          },
        }),
        token,
      );
    } finally {
      clearTimeout(deadline);
    }
  }, []);

  const [gate] = useState(() =>
    createChildModeGate({
      async loadIntent() {
        if (Platform.OS === "web") return null;
        const raw = await serializedStore(() =>
          SecureStore.getItemAsync(storageKey, secureStoreOptions),
        );
        if (raw === null) return null;
        const pending = parseChildHandoffIntent(JSON.parse(raw));
        if (!pending) throw new Error("Handoff status unavailable");
        return pending;
      },
      async saveIntent(intent) {
        await serializedStore(() =>
          SecureStore.setItemAsync(storageKey, JSON.stringify(intent), secureStoreOptions),
        );
      },
      async clearIntent() {
        await serializedStore(() => SecureStore.deleteItemAsync(storageKey, secureStoreOptions));
      },
      pauseLobby: lobby.pauseLobby,
      read: () => withFreshSession((client) => client.query(stateQuery, {})),
      reconcile: (intent) => withFreshSession((client) => client.mutation(reconcile, intent)),
    }),
  );
  const state = useSyncExternalStore(gate.subscribe, gate.snapshot);
  const accountEnvironment = process.env.EXPO_PUBLIC_APP_ENV;
  const notificationPlatform = nativeCallPlatform(Platform.OS);
  const notificationEnvironment = notificationPlatform
    ? callNotificationEnvironment(accountEnvironment)
    : null;
  const accountUrl = process.env.EXPO_PUBLIC_CONVEX_URL;
  const checkAccountStatus = accountDeletionEnabled(
    accountEnvironment,
    Platform.OS,
    accountUrl,
    process.env.EXPO_PUBLIC_STORYTIME_API_URL,
  );
  const isAdult = useCallback(() => gate.snapshot().kind === "adult", [gate]);
  const withCallPushClient = useCallback(
    async <Result,>(
      current: () => boolean,
      run: (client: ConvexHttpClient, canSend: () => boolean) => Promise<Result>,
    ) => {
      let closed = false;
      const canSend = () => !closed && current();
      try {
        return await withinChildModeDeadline(
          () =>
            withFreshSession((client, token) => {
              if (!canSend()) return Promise.resolve(null);
              if (!tokenMatchesAdultSession(token, { userId, sessionId })) {
                throw new ConvexError({ code: "authentication_required" });
              }
              return run(client, canSend);
            }, canSend),
          "Call notification settings unavailable",
        );
      } finally {
        closed = true;
      }
    },
    [sessionId, userId, withFreshSession],
  );
  const readNotificationCall = useCallback(
    (callId: CallId, isCurrent: () => boolean) =>
      withinChildModeDeadline(
        () =>
          withFreshSession(async (client, token) => {
            if (!isCurrent() || !tokenMatchesAdultSession(token, { userId, sessionId }))
              return null;
            try {
              // The inbox requires an active adult, unlocked session and trusted device.
              return await client.query(notificationCallQuery, { callId });
            } catch (error) {
              if (error instanceof ConvexError) return null;
              throw error;
            }
          }),
        "Incoming call status unavailable",
      ),
    [sessionId, userId, withFreshSession],
  );
  const readAccountStatus = useCallback(
    (isActive: () => boolean) => {
      const current = credentials.current;
      const context = { userId: current.session.user.id, sessionId: current.session.id };
      return createAccountDeletionTransport({
        environment: accountEnvironment,
        convexUrl: accountUrl ?? "",
        context,
        getContext: () => ({
          userId: credentials.current.session.user.id,
          sessionId: credentials.current.session.id,
        }),
        isActive,
        getToken: (options) => current.session.getToken(options),
        usesConvexAudience: current.usesConvexAudience,
      }).status();
    },
    [accountEnvironment, accountUrl],
  );
  const readSafetyAlerts = useCallback(
    () =>
      withFreshSession((client) => {
        if (gate.snapshot().kind !== "adult") throw new Error("Adult mode unavailable");
        return client.query(pendingSafetyAlerts, {});
      }),
    [gate, withFreshSession],
  );
  const dismissSafetyAlert = useCallback(
    (callId: CallId) =>
      withFreshSession((client) => {
        if (gate.snapshot().kind !== "adult") throw new Error("Adult mode unavailable");
        return client.mutation(acknowledgeSafetyAlert, { callId });
      }),
    [gate, withFreshSession],
  );

  useLayoutEffect(() => {
    const update = (active: boolean) => {
      if (!active) gate.suspend();
      setForeground(active);
    };
    const change = AppState.addEventListener("change", (next) => update(next === "active"));
    const blur = AppState.addEventListener("blur", () => update(false));
    const focus = AppState.addEventListener("focus", () =>
      update(AppState.currentState === "active"),
    );
    update(AppState.currentState === "active");
    return () => {
      change.remove();
      blur.remove();
      focus.remove();
    };
  }, [gate]);

  useLayoutEffect(() => {
    if (!allowed) return;
    void gate.activate();
    return () => gate.suspend();
  }, [allowed, gate]);

  useEffect(() => {
    if (!allowed) return;
    // Subscription results only invalidate the view. Only a fresh read using this exact Clerk
    // session can grant adult access, even when the shared Convex client has a cached query.
    const watch = convex.watchQuery(stateQuery, {});
    return watch.onUpdate(() => void gate.invalidate());
  }, [allowed, convex, gate]);

  if (allowed && (state.kind === "adult" || state.kind === "pending")) {
    const pending = state.kind === "pending";
    const routes = (
      <>
        {!pending ? (
          <AdultSafetyAlerts read={readSafetyAlerts} acknowledge={dismissSafetyAlert} />
        ) : null}
        <RouteStack
          signedIn
          handoffPending={pending}
          resetNavigation={state.kind === "adult" && state.resetNavigation}
          navigationReset={gate.navigationReset}
          notificationListener={
            notificationEnvironment ? (
              <CallNotificationListener
                environment={notificationEnvironment}
                handled={handledNotifications}
                isActive={isAdult}
                read={readNotificationCall}
              />
            ) : null
          }
        />
      </>
    );
    const adultRoutes =
      notificationEnvironment && notificationPlatform && accountUrl ? (
        <CallPushRefresh
          enabled={!pending}
          environment={notificationEnvironment}
          platform={notificationPlatform}
          isAdult={isAdult}
          withClient={withCallPushClient}
          serialize={serializeCallPush}
        >
          {routes}
        </CallPushRefresh>
      ) : (
        routes
      );
    return (
      <HandoffContext.Provider
        value={{
          pending,
          registerPause: lobby.registerPause,
          // Convex can retry an unanswered mutation. Reconciliation atomically fences the
          // exact request if the server has yet to commit it when this response window expires.
          run: (intent, send) =>
            gate.handoff(intent, () =>
              withinChildModeDeadline(send, "Handoff response unavailable"),
            ),
        }}
      >
        <View style={styles.root}>
          <View
            style={pending ? styles.hidden : styles.root}
            pointerEvents={pending ? "none" : "auto"}
            accessibilityElementsHidden={pending}
            importantForAccessibility={pending ? "no-hide-descendants" : "auto"}
          >
            {checkAccountStatus ? (
              <AccountStatusGate
                pending={pending}
                read={readAccountStatus}
                isAdult={isAdult}
                signOut={signOut}
              >
                {adultRoutes}
              </AccountStatusGate>
            ) : (
              <AdultIdentityBootstrap>{adultRoutes}</AdultIdentityBootstrap>
            )}
          </View>
          {pending ? <ChildModeGate state={state} /> : null}
        </View>
      </HandoffContext.Provider>
    );
  }

  const childGate = (
    <ChildModeGate
      state={
        allowed ? state : { kind: foreground && !isWebSocketConnected ? "unavailable" : "checking" }
      }
      account={`${session.user.id}:${session.id}`}
      retry={allowed ? () => void gate.check() : undefined}
      returnToAdult={gate.returnToAdult}
      mutateReturn={(payload, canSend) =>
        withFreshSession(async (client) => {
          canSend();
          await client.mutation(returnMutation, payload);
        })
      }
    />
  );
  if (allowed && state.kind === "child" && !state.lock.canReturn) {
    return (
      <LockedChapterSafety
        state={state}
        onRequest={(action) =>
          void gate.requestSafetyStop(state.lock, action, (request, canSend) =>
            withFreshSession(async (client) => {
              canSend();
              return client.mutation(safetyMutation, request);
            }),
          )
        }
      >
        {childGate}
      </LockedChapterSafety>
    );
  }
  return childGate;
}

function LockedChapterSafety({
  state: { safety },
  onRequest,
  children,
}: {
  state: Extract<ChildModeGateState, { kind: "child" }>;
  onRequest: (action: ChildSafetyAction) => void;
  children: ReactNode;
}) {
  useLayoutEffect(() => {
    if (!safety) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => back.remove();
  }, [safety]);

  return (
    <PaletteContext.Provider value={palettes.night}>
      <View style={styles.lockedChapter}>
        {safety ? (
          <SafeAreaView style={styles.safetyHeading} edges={["top", "left", "right"]}>
            <StatusBar barStyle="light-content" />
            <Text variant="title" accessibilityRole="header">
              Family chapter
            </Text>
          </SafeAreaView>
        ) : (
          children
        )}
        <SafeAreaView style={styles.safetyBar} edges={["bottom", "left", "right"]}>
          {safety?.kind === "sending" ? (
            <Text accessibilityLiveRegion="polite">Sending your request…</Text>
          ) : safety?.kind === "accepted" ? (
            <Text accessibilityLiveRegion="polite">
              Request received. StoryTime is checking that the chapter has closed.
            </Text>
          ) : safety?.kind === "failed" ? (
            <>
              <Text accessibilityLiveRegion="assertive">
                StoryTime couldn’t confirm your request. Try again or ask the grown-up nearby.
              </Text>
              <Button tone="danger" onPress={() => onRequest(safety.request.action)}>
                {safety.request.action === "stop" ? "Retry Stop" : "Retry Help"}
              </Button>
            </>
          ) : (
            <View style={styles.safetyActions}>
              <View style={styles.root}>
                <Button tone="danger" onPress={() => onRequest("stop")}>
                  Stop
                </Button>
              </View>
              <View style={styles.root}>
                <Button tone="secondary" onPress={() => onRequest("help")}>
                  Help
                </Button>
              </View>
            </View>
          )}
        </SafeAreaView>
      </View>
    </PaletteContext.Provider>
  );
}

function RouteStack({
  signedIn,
  handoffPending = false,
  resetNavigation = false,
  navigationReset,
  notificationListener,
}: {
  signedIn: boolean;
  handoffPending?: boolean;
  resetNavigation?: boolean;
  navigationReset?: () => void;
  notificationListener?: ReactNode;
}) {
  const segments = useSegments();
  const router = useRouter();
  const sitemap = useSitemap();
  const navigation = useNavigationContainerRef();
  const [resetting, setResetting] = useState(resetNavigation);
  const openDashboard = useRef(resetNavigation);

  useEffect(() => {
    if (resetting || handoffPending) return;
    if (resetNavigation) navigationReset?.();
    if (openDashboard.current) {
      openDashboard.current = false;
      router.replace("/(adult)/dashboard");
      return;
    }
    const protectedRoute = ["(adult)", "call", "story"].includes(segments[0] ?? "");
    if (!signedIn && protectedRoute) router.replace("/(auth)/onboarding");
  }, [handoffPending, navigationReset, resetNavigation, resetting, signedIn, router, segments]);

  useEffect(() => {
    if (!resetting) return;
    const finish = () => {
      if (!navigation.isReady()) return;
      const route = navigation.getCurrentRoute() as { name: string } | undefined;
      if (route?.name !== "index") return;
      navigationReset?.();
      setResetting(false);
    };
    const removeReady = navigation.addListener("ready", finish);
    const removeState = navigation.addListener("state", finish);
    finish();
    return () => {
      removeReady();
      removeState();
    };
  }, [navigation, navigationReset, resetting]);

  // The root NavigationContainer can still hold the cold-start URL when the Stack was never
  // mounted. Give it only the welcome route until that stale navigation state has been discarded.
  // A pending handoff keeps the current Calls screen mounted under the shield. The nearby
  // participant must retain live lobby presence until the server can commit the handoff.
  const onlyRoute = handoffPending ? "(adult)/calls" : resetting ? "index" : undefined;
  if (onlyRoute && !sitemap) return <ChildModeGate state={{ kind: "checking" }} />;
  return (
    <>
      <Stack initialRouteName={onlyRoute} screenOptions={{ headerShown: false }}>
        <Stack.Protected guard={false}>
          {(onlyRoute ? sitemap?.children : [])
            ?.map(({ filename }) =>
              filename.replace(/\/_layout\.[jt]sx?$/, "").replace(/\.[jt]sx?$/, ""),
            )
            .filter((name) => name !== onlyRoute)
            .map((name) => (
              <Stack.Screen key={name} name={name} />
            ))}
        </Stack.Protected>
      </Stack>
      {signedIn && !onlyRoute ? notificationListener : null}
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  hidden: { display: "none" },
  lockedChapter: { flex: 1, backgroundColor: palettes.night.background },
  safetyHeading: { flex: 1, paddingHorizontal: 20 },
  safetyBar: { paddingHorizontal: 20, paddingVertical: 8, gap: 8 },
  safetyActions: { flexDirection: "row", gap: 12 },
});
