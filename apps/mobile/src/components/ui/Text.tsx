import { useContext } from "react";
import { StyleSheet, Text as NativeText, type TextProps } from "react-native";
import { PaletteContext } from "./theme";

export function Text({
  variant = "body",
  accessibilityRole = variant === "title" ? "header" : undefined,
  style,
  ...props
}: TextProps & { variant?: "title" | "body" | "label" }) {
  const palette = useContext(PaletteContext);

  return (
    <NativeText
      {...props}
      accessibilityRole={accessibilityRole}
      style={[
        styles[variant],
        { color: variant === "body" ? palette.textMuted : palette.text },
        style,
      ]}
    />
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 34, fontWeight: "800", lineHeight: 39 },
  body: { fontSize: 17, lineHeight: 25 },
  label: { fontSize: 15, fontWeight: "700", lineHeight: 21 },
});
