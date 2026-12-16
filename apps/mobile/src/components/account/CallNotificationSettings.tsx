import {
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ContextType,
} from "react";
import { Linking } from "react-native";
import type { CallPushIntent } from "../../lib/callPushRefresh";
import { CallPushContext } from "../calls/CallPushRefresh";
import { SetupCard, SetupStatus } from "../profile/SetupControls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import type { SettingsRequest } from "./AccountSettingsPanels";

export function CallNotificationSettings({
  request,
  platform,
}: {
  request: SettingsRequest | null;
  platform: "ios" | "android" | null;
}) {
  const owner = useContext(CallPushContext);
  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Incoming call notifications
      </Text>
      <Text>Allow this device to show a private alert when you receive a StoryTime call.</Text>
      {request && platform && owner ? (
        <CallPushControl owner={owner} />
      ) : (
        <Text>Incoming call notifications are unavailable in this build.</Text>
      )}
    </SetupCard>
  );
}

function CallPushControl({ owner }: { owner: NonNullable<ContextType<typeof CallPushContext>> }) {
  const state = useSyncExternalStore(owner.subscribe, owner.snapshot);
  const [settingsFailed, setSettingsFailed] = useState(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function run(intent: CallPushIntent) {
    setSettingsFailed(false);
    owner.run(intent, () => mounted.current);
  }

  function openSettings() {
    setSettingsFailed(false);
    void Linking.openSettings().catch(() => {
      if (mounted.current) setSettingsFailed(true);
    });
  }

  if (state.kind === "loading") {
    return (
      <SetupStatus>
        {state.intent === "refresh"
          ? "Checking incoming call notifications…"
          : "Updating incoming call notifications…"}
      </SetupStatus>
    );
  }
  if (state.kind === "failure") {
    return (
      <>
        <Text accessibilityRole="alert">
          {state.reason === "denied"
            ? "This adult session has no active trusted device for call notifications."
            : state.reason === "stale"
              ? "This device’s call notification settings changed. Reload to check the current setting."
              : "StoryTime could not confirm this device’s call notification settings."}
        </Text>
        <Button tone="secondary" onPress={() => run("refresh")}>
          Reload call notification settings
        </Button>
      </>
    );
  }

  const { device, permission } = state;
  const enabled = device?.hasPushReference === true;
  const blocked = permission === "denied" || (enabled && permission === "ask");
  return (
    <>
      <SetupStatus>
        Incoming call notifications are {enabled ? "on" : "off"} in StoryTime for this device.
      </SetupStatus>
      {permission === "unavailable" ? (
        <Text>Notification registration is unavailable in this build.</Text>
      ) : null}
      {permission === "error" ? (
        <>
          <Text accessibilityRole="alert">StoryTime could not check or refresh notifications.</Text>
          <Button tone="secondary" onPress={() => run(state.retry)}>
            Retry call notifications
          </Button>
        </>
      ) : null}
      {blocked ? (
        <>
          <Text accessibilityRole="alert">Device settings block StoryTime call alerts.</Text>
          <Button tone="secondary" onPress={() => openSettings()}>
            Open device settings
          </Button>
          {settingsFailed ? (
            <Text accessibilityRole="alert">
              StoryTime could not open device settings. Try again.
            </Text>
          ) : null}
        </>
      ) : null}
      {!enabled && (permission === "allowed" || permission === "ask") ? (
        <Button tone="secondary" onPress={() => run("enable")}>
          Turn on call notifications on this device
        </Button>
      ) : null}
      {enabled ? (
        <Button tone="secondary" onPress={() => run("disable")}>
          Turn off call notifications on this device
        </Button>
      ) : null}
    </>
  );
}
