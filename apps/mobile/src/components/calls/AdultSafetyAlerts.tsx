import { useConvex } from "convex/react";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Platform, ScrollView, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { createAdultSafetyAlerts, pendingSafetyAlerts } from "../../lib/adultSafetyAlerts";
import type { CallId } from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext, palettes } from "../ui/theme";

const title = "Child safety request";
const message = "A child asked for help or to stop during a family call you participated in.";

export function AdultSafetyAlerts({
  read,
  acknowledge,
}: {
  read: () => Promise<unknown>;
  acknowledge: (callId: CallId) => Promise<unknown>;
}) {
  const convex = useConvex();
  const [alerts] = useState(() => createAdultSafetyAlerts({ read, acknowledge }));
  const { notices, readFailed, dismissing, dismissalFailed } = useSyncExternalStore(
    alerts.subscribe,
    alerts.snapshot,
  );
  const callId = notices?.[0]?.callId;

  useLayoutEffect(() => {
    const stop = alerts.start();
    // Shared Convex query results only invalidate the session-specific read.
    const watch = convex.watchQuery(pendingSafetyAlerts, {});
    const unwatch = watch.onUpdate(() => void alerts.refresh());
    void alerts.refresh();
    return () => {
      unwatch();
      stop();
    };
  }, [alerts, convex]);

  useEffect(() => {
    if (callId && Platform.OS === "ios") {
      AccessibilityInfo.announceForAccessibility(`${title}. ${message}`);
    }
  }, [callId]);

  if (notices?.length === 0 && !readFailed) return null;

  return (
    <PaletteContext.Provider value={palettes.sky}>
      <SafeAreaView edges={["top", "left", "right"]} style={styles.surface}>
        <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
          {callId ? (
            <>
              <Text variant="label" accessibilityRole="header" accessibilityLiveRegion="assertive">
                {title}
              </Text>
              <Text accessibilityLiveRegion="assertive">{message}</Text>
              {dismissalFailed === callId ? (
                <Text accessibilityLiveRegion="polite">
                  Couldn’t dismiss this alert. Try again.
                </Text>
              ) : null}
              <Button
                tone="secondary"
                loading={dismissing === callId}
                loadingLabel="Dismissing alert…"
                disabled={dismissing !== null}
                onPress={() => void alerts.dismiss(callId)}
              >
                Dismiss safety alert
              </Button>
            </>
          ) : null}
          {readFailed ? (
            <>
              <Text accessibilityLiveRegion="polite">Couldn’t check for safety alerts.</Text>
              <Button tone="secondary" onPress={() => void alerts.refresh()}>
                Retry safety alerts
              </Button>
            </>
          ) : notices === undefined ? (
            <Text accessibilityLiveRegion="polite">Checking for safety alerts…</Text>
          ) : null}
        </ScrollView>
      </SafeAreaView>
    </PaletteContext.Provider>
  );
}

const styles = StyleSheet.create({
  surface: { backgroundColor: palettes.sky.dangerSurface, maxHeight: "50%" },
  scroll: { flexGrow: 0 },
  content: { paddingHorizontal: 20, paddingVertical: 12, gap: 8 },
});
