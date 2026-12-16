import { useAuth, useSession } from "@clerk/expo";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Image, Platform, StyleSheet, View } from "react-native";
import { accountDeletionEnabled } from "../../lib/accountDeletion";
import { accountDeletionSession, type AccountDeletionFlow } from "../../lib/accountDeletionFlow";
import {
  createSettingsScope,
  settingsAccess,
  settingsEnvironment,
  withSettingsApi,
  type SettingsApi,
} from "../../lib/accountSettings";
import { useChildModeHandoffPending } from "../../lib/AuthRouter";
import { callNotificationEnvironment } from "../../lib/callNotificationResponse";
import { nativeCallPlatform } from "../../lib/foregroundCalls";
import { isPrivacyExportEnabled } from "../../lib/privacyExport";
import { ProfileManager } from "../profile/ProfileManager";
import { SetupCard, SetupStatus } from "../profile/SetupControls";
import { Button } from "../ui/Button";
import { Screen } from "../ui/Screen";
import { Text } from "../ui/Text";
import { AccountDeletionPanel } from "./AccountDeletionPanel";
import {
  DevicesPanel,
  FamilyLimitsPanel,
  NotificationsPanel,
  SessionSignOut,
  type SettingsRequest,
} from "./AccountSettingsPanels";
import { AccountRemovalReceipt } from "./AccountStatusGate";
import { CallNotificationSettings } from "./CallNotificationSettings";

const storyMark = require("../../../assets/storytime/story-mark.png");
const sections = ["Account", "Security", "Notifications", "Family limits", "Privacy"] as const;
type Section = (typeof sections)[number];
type Session = NonNullable<ReturnType<typeof useSession>["session"]>;
const subscribeWithoutDeletion = () => () => {};
const withoutDeletion = () => null;

export function AccountSettings() {
  const auth = useAuth({ treatPendingAsSignedOut: true });
  const { session, isLoaded } = useSession();
  const handoffPending = useChildModeHandoffPending();
  const [deletion, setDeletion] = useState<{ key: string; flow: AccountDeletionFlow } | null>(null);
  const access = settingsAccess({
    loaded: auth.isLoaded && isLoaded,
    signedIn: auth.isSignedIn,
    childLocked: handoffPending,
    userId: auth.userId,
    sessionId: auth.sessionId,
    session: session ? { userId: session.user.id, sessionId: session.id } : null,
  });
  const deletionEnabled = accountDeletionEnabled(
    process.env.EXPO_PUBLIC_APP_ENV,
    Platform.OS,
    process.env.EXPO_PUBLIC_CONVEX_URL,
    process.env.EXPO_PUBLIC_STORYTIME_API_URL,
  );
  const userId = auth.userId;
  const sessionId = auth.sessionId;
  const sessionKey = JSON.stringify([userId, sessionId]);
  useLayoutEffect(() => {
    if (access === "ready" && deletionEnabled && userId && sessionId) {
      setDeletion({ key: sessionKey, flow: accountDeletionSession.select({ userId, sessionId }) });
    }
  }, [access, deletionEnabled, sessionId, sessionKey, userId]);
  const deletionFlow = deletionEnabled && deletion?.key === sessionKey ? deletion.flow : null;

  if (access === "locked") return null;
  return (
    <Screen>
      <View style={styles.heading}>
        <Image source={storyMark} accessible={false} style={styles.mark} />
        <Text variant="title" style={styles.title}>
          Settings
        </Text>
      </View>
      {access === "ready" && session && (!deletionEnabled || deletionFlow) ? (
        <AdultSettings
          key={sessionKey}
          session={session}
          convexAudience={auth.sessionClaims?.aud === "convex"}
          deletionFlow={deletionFlow}
          signOut={async () => {
            await auth.signOut({ sessionId: session.id });
            accountDeletionSession.clear({ userId: session.user.id, sessionId: session.id });
          }}
        />
      ) : access === "denied" ? (
        <>
          <Text accessibilityRole="alert">Sign in as an adult to open Settings.</Text>
          <Link href="/(auth)/onboarding" replace asChild>
            <Button>Adult sign in</Button>
          </Link>
        </>
      ) : (
        <SetupStatus>Checking adult sign-in…</SetupStatus>
      )}
    </Screen>
  );
}

function AdultSettings({
  session,
  convexAudience,
  deletionFlow,
  signOut,
}: {
  session: Session;
  convexAudience: boolean;
  deletionFlow: AccountDeletionFlow | null;
  signOut: () => Promise<void>;
}) {
  const [section, setSection] = useState<Section | null>(null);
  const [scope, setScope] = useState<ReturnType<typeof createSettingsScope> | null>(null);
  const credentials = useRef({ session, convexAudience });
  useLayoutEffect(() => {
    credentials.current = { session, convexAudience };
  }, [session, convexAudience]);
  useFocusEffect(
    useCallback(() => {
      const current = createSettingsScope();
      setScope(current);
      return () => {
        current.close();
        setScope(null);
      };
    }, []),
  );
  useLayoutEffect(() => () => scope?.close(), [scope]);
  const deletion = useSyncExternalStore(
    deletionFlow?.subscribe ?? subscribeWithoutDeletion,
    deletionFlow?.snapshot ?? withoutDeletion,
  );
  useFocusEffect(
    useCallback(() => {
      if (!deletionFlow) return;
      const update = (active: boolean) => {
        if (active) deletionFlow.resume();
        else deletionFlow.suspend();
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
        deletionFlow.suspend();
      };
    }, [deletionFlow]),
  );
  useLayoutEffect(() => () => deletionFlow?.suspend(), [deletionFlow]);

  const url = process.env.EXPO_PUBLIC_CONVEX_URL;
  const environment = settingsEnvironment(process.env.EXPO_PUBLIC_APP_ENV);
  const platform = nativeCallPlatform(Platform.OS);
  const request: SettingsRequest = useCallback(
    <T,>(run: (api: SettingsApi) => Promise<T>, command?: boolean) => {
      if (!scope || !url || !environment || !platform) {
        return Promise.resolve({ kind: "inactive" });
      }
      return scope.run(
        (signal) =>
          withSettingsApi(
            url,
            { environment, platform },
            () => {
              const current = credentials.current;
              return current.session.getToken({
                skipCache: true,
                ...(current.convexAudience ? {} : { template: "convex" }),
              });
            },
            signal,
            run,
          ),
        command,
      );
    },
    [scope, url, environment, platform],
  );

  if (!scope) return null;
  const supported = Boolean(url && environment && platform);
  const deletionView = deletion?.view;
  const showOnlyRemoval =
    deletionView?.kind === "confirm" ||
    deletionView?.kind === "submitting" ||
    deletionView?.kind === "unconfirmed" ||
    deletionView?.kind === "received";
  return (
    <>
      {showOnlyRemoval ? null : section === null ? (
        <>
          {sections.map((name) => (
            <Button key={name} tone="secondary" onPress={() => setSection(name)}>
              {name}
            </Button>
          ))}
          <Link href="/(adult)/dashboard" dismissTo asChild>
            <Button tone="secondary">Back to adult dashboard</Button>
          </Link>
        </>
      ) : (
        <>
          <Button tone="secondary" onPress={() => setSection(null)}>
            All settings
          </Button>
          <Text variant="label" accessibilityRole="header" style={styles.section}>
            {section}
          </Text>
          {section === "Account" ? (
            <SetupCard>
              <Text variant="label">Adult profile</Text>
              <Text>{session.user.fullName || "Signed-in adult"}</Text>
              {session.user.primaryEmailAddress ? (
                <Text>{session.user.primaryEmailAddress.emailAddress}</Text>
              ) : null}
              <Link href="/(adult)/dashboard" dismissTo asChild>
                <Button tone="secondary">Manage family profiles</Button>
              </Link>
              <Button tone="secondary" onPress={() => setSection("Security")}>
                Open account security
              </Button>
            </SetupCard>
          ) : null}
          {section === "Security" ? (
            <>
              <SessionSignOut scope={scope} signOut={signOut} />
              {supported ? (
                <DevicesPanel request={request} />
              ) : (
                <Text>Trusted device controls are unavailable in this build.</Text>
              )}
            </>
          ) : null}
          {section === "Notifications" ? (
            <>
              <CallNotificationSettings
                request={
                  supported && callNotificationEnvironment(environment ?? undefined)
                    ? request
                    : null
                }
                platform={platform}
              />
              <NotificationsPanel request={supported ? request : null} />
            </>
          ) : null}
          {section === "Family limits" ? (
            supported && (environment === "development" || environment === "test") ? (
              <FamilyLimitsPanel request={request} />
            ) : (
              <Text>Family credits and storage are unavailable in this build.</Text>
            )
          ) : null}
          {section === "Privacy" ? (
            <>
              <Text variant="label" accessibilityRole="header">
                Privacy exports
              </Text>
              {isPrivacyExportEnabled(process.env.EXPO_PUBLIC_APP_ENV) ? (
                <ProfileManager privacyOnly />
              ) : (
                <Text>Privacy exports are unavailable in this build.</Text>
              )}
              {environment === "development" || environment === "test" ? (
                !deletionFlow ? (
                  <Text>Account removal is unavailable in this build.</Text>
                ) : null
              ) : null}
            </>
          ) : null}
        </>
      )}
      {deletionFlow && deletion?.active && (section === "Privacy" || showOnlyRemoval) ? (
        deletionView?.kind === "received" ? (
          <AccountRemovalReceipt scope={scope} signOut={signOut} />
        ) : url && (environment === "development" || environment === "test") ? (
          <AccountDeletionPanel
            environment={environment}
            convexUrl={url}
            context={{ userId: session.user.id, sessionId: session.id }}
            getToken={(options) => session.getToken(options)}
            usesConvexAudience={convexAudience}
            flow={deletionFlow}
            view={deletion.view}
          />
        ) : null
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  heading: { flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 4 },
  mark: { width: 56, height: 56 },
  title: { flexShrink: 1 },
  section: { fontSize: 22, lineHeight: 30, marginTop: 4 },
});
