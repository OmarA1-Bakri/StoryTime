import { Component, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, TextInput, View, type TextInputProps } from "react-native";
import { createSetupCommand, setupErrorMessage } from "../../lib/profileSetup";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";

export function SetupCard({ children }: { children: ReactNode }) {
  const colors = useContext(PaletteContext);
  return (
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      {children}
    </View>
  );
}

export function SetupField({ style, ...props }: TextInputProps) {
  const colors = useContext(PaletteContext);
  const [focused, setFocused] = useState(false);
  return (
    <TextInput
      {...props}
      placeholderTextColor={colors.textMuted}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={[
        styles.field,
        { color: colors.text, borderColor: focused ? colors.focus : colors.border },
        style,
      ]}
    />
  );
}

export function SetupStatus({ children }: { children: ReactNode }) {
  return <Text accessibilityLiveRegion="polite">{children}</Text>;
}

export class SetupQueryBoundary extends Component<
  { children: ReactNode; message: string },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <SetupCard>
        <SetupStatus>{this.props.message}</SetupStatus>
        <Button tone="secondary" onPress={() => this.setState({ failed: false })}>
          Retry
        </Button>
      </SetupCard>
    );
  }
}

type CommandStatus = { kind: "idle" | "saving" | "done" } | { kind: "error"; message: string };

export function useSetupCommand() {
  const [command] = useState(() =>
    createSetupCommand(
      () =>
        `setup_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`,
    ),
  );
  const [status, setStatus] = useState<CommandStatus>({ kind: "idle" });
  const activeRun = useRef<object | null>(null);
  useLayoutEffect(
    () => () => {
      activeRun.current = null;
      command.cancel();
    },
    [command],
  );

  async function run<Result>(
    send: (requestId: string, canContinue: () => boolean) => Promise<Result>,
    resolve?: (result: Result) => void,
  ) {
    const ticket = command.start();
    if (!ticket) return;
    activeRun.current = ticket;
    const canContinue = () => activeRun.current === ticket;
    setStatus({ kind: "saving" });
    try {
      const result = await send(ticket.requestId, canContinue);
      if (command.finish(ticket, true)) {
        setStatus({ kind: "done" });
        resolve?.(result);
      }
    } catch (error) {
      if (command.finish(ticket, false))
        setStatus({ kind: "error", message: setupErrorMessage(error) });
    } finally {
      if (activeRun.current === ticket) activeRun.current = null;
    }
  }

  function reset() {
    activeRun.current = null;
    command.cancel();
    setStatus({ kind: "idle" });
  }

  return { status, run, reset };
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 20, padding: 16, gap: 12 },
  field: { borderWidth: 2, borderRadius: 14, minHeight: 52, padding: 12, fontSize: 17 },
});
