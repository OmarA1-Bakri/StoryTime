import * as Notifications from "expo-notifications";
import { useNavigationContainerRef, useRouter } from "expo-router";
import { useLayoutEffect } from "react";
import { AppState } from "react-native";
import { listenForCallNotificationResponses } from "../../lib/callNotificationResponse";

type ListenerOptions = Parameters<typeof listenForCallNotificationResponses>[0];
type Props = Pick<ListenerOptions, "environment" | "handled" | "isActive" | "read">;

const source: ListenerOptions["source"] = {
  subscribe(receive) {
    const subscription = Notifications.addNotificationResponseReceivedListener(receive);
    return () => subscription.remove();
  },
  startup: Notifications.getLastNotificationResponseAsync,
};

export function CallNotificationListener({ environment, handled, isActive, read }: Props) {
  const navigation = useNavigationContainerRef();
  const router = useRouter();
  useLayoutEffect(() => {
    let stop: (() => void) | undefined;
    const start = () => {
      if (stop || !navigation.isReady()) return;
      stop = listenForCallNotificationResponses({
        source,
        environment,
        defaultAction: Notifications.DEFAULT_ACTION_IDENTIFIER,
        handled,
        isActive: () => navigation.isReady() && AppState.currentState === "active" && isActive(),
        read,
        open: (callId) => router.navigate({ pathname: "/call/incoming", params: { callId } }),
      });
    };
    const removeReady = navigation.addListener("ready", start);
    start();
    return () => {
      removeReady();
      stop?.();
    };
  }, [environment, handled, isActive, navigation, read, router]);
  return null;
}
