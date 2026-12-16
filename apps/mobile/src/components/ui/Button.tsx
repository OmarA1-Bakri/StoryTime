import { useContext, useState, type ComponentProps, type ReactNode } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { PaletteContext } from "./theme";

type ButtonProps = Omit<ComponentProps<typeof Pressable>, "children" | "style"> & {
  children: ReactNode;
  tone?: "primary" | "secondary" | "danger";
  loading?: boolean;
  loadingLabel?: string;
};

export function Button({
  children,
  tone = "primary",
  disabled = false,
  loading = false,
  loadingLabel = "Loading…",
  accessibilityRole = "button",
  accessibilityLabel,
  accessibilityState,
  onFocus,
  onBlur,
  ...props
}: ButtonProps) {
  const palette = useContext(PaletteContext);
  const [focused, setFocused] = useState(false);
  const inactive = disabled || loading;
  const tones = {
    primary: { background: palette.accent, border: palette.accent, text: palette.onAccent },
    secondary: { background: palette.surface, border: palette.border, text: palette.text },
    danger: { background: palette.dangerSurface, border: palette.danger, text: palette.danger },
  };
  const colors = tones[tone];

  return (
    <Pressable
      {...props}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={loading ? loadingLabel : accessibilityLabel}
      accessibilityState={{ ...accessibilityState, disabled: inactive, busy: loading }}
      disabled={inactive}
      onFocus={(event) => {
        setFocused(true);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        setFocused(false);
        onBlur?.(event);
      }}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: inactive ? palette.disabledSurface : colors.background,
          borderColor: inactive ? palette.disabled : colors.border,
        },
        pressed && !inactive && tone === "primary" && { backgroundColor: palette.accentPressed },
        pressed && !inactive && tone !== "primary" && { borderColor: colors.text },
        focused && !inactive && { borderColor: palette.focus },
      ]}
    >
      <Text style={[styles.text, { color: inactive ? palette.disabled : colors.text }]}>
        {loading ? loadingLabel : children}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: 52,
    borderWidth: 2,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  text: { fontSize: 16, lineHeight: 22, fontWeight: "800", textAlign: "center" },
});
