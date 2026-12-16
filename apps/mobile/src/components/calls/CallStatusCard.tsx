import { useContext } from "react";
import { StyleSheet, View } from "react-native";
import {
  callActions,
  callPresentation,
  isAwaitingAnswer,
  type CallView,
  type CallsNotice,
  type CommandState,
} from "../../lib/foregroundCalls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";

export function CallStatusCard({
  view,
  now,
  command,
  notice,
  statusNote,
  onAccept,
  onDecline,
  onCancel,
  onRetryAcknowledge,
}: {
  view: CallView;
  now: number;
  command: CommandState;
  notice?: CallsNotice | null;
  statusNote?: string | null;
  onAccept?: () => void;
  onDecline?: () => void;
  onCancel?: () => void;
  onRetryAcknowledge?: () => void;
}) {
  const palette = useContext(PaletteContext);
  const presentation = callPresentation(view, now);
  const actions = callActions(view, now);
  const busy = command.kind === "running";
  const error = command.kind === "error" ? command.message : null;
  const expired = isAwaitingAnswer(view.status) && view.expiresAt <= now;

  return (
    <View
      style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
      accessibilityLabel={`${presentation.title}. ${presentation.detail}`}
    >
      <Text variant="label" accessibilityRole="header" accessibilityLiveRegion="polite">
        {presentation.title}
      </Text>
      <Text accessibilityLiveRegion="polite">{presentation.detail}</Text>
      {statusNote ? <Text accessibilityLiveRegion="polite">{statusNote}</Text> : null}
      {notice ? <Text accessibilityLiveRegion="assertive">{notice.message}</Text> : null}
      {error ? <Text accessibilityLiveRegion="assertive">{error}</Text> : null}
      {expired ? (
        <Text accessibilityLiveRegion="polite">
          This call can no longer be answered. Start a new call when you are both ready.
        </Text>
      ) : null}
      {actions.accept && onAccept ? (
        <Button
          loading={busy && command.kind === "running" && command.action === "accept"}
          loadingLabel="Accepting call…"
          onPress={onAccept}
        >
          Accept call
        </Button>
      ) : null}
      {actions.decline && onDecline ? (
        <Button
          tone="danger"
          loading={busy && command.kind === "running" && command.action === "decline"}
          loadingLabel="Declining call…"
          onPress={onDecline}
        >
          Decline call
        </Button>
      ) : null}
      {actions.cancel && onCancel ? (
        <Button
          tone="danger"
          loading={busy && command.kind === "running" && command.action === "cancel"}
          loadingLabel="Cancelling call…"
          onPress={onCancel}
        >
          Cancel call
        </Button>
      ) : null}
      {error &&
      command.kind === "error" &&
      command.action === "acknowledge" &&
      onRetryAcknowledge ? (
        <Button tone="secondary" onPress={onRetryAcknowledge}>
          Retry call setup
        </Button>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 20,
    padding: 16,
    gap: 12,
  },
});
