import type { ReactNode } from "react";
import { ScrollView, StatusBar, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { palettes, PaletteContext, type Appearance } from "./theme";

export function Screen({
  children,
  appearance = "night",
}: {
  children: ReactNode;
  appearance?: Appearance;
}) {
  const palette = palettes[appearance];

  return (
    <PaletteContext.Provider value={palette}>
      <SafeAreaView style={[styles.safe, { backgroundColor: palette.background }]}>
        <StatusBar barStyle={appearance === "night" ? "light-content" : "dark-content"} />
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View style={styles.stack}>{children}</View>
        </ScrollView>
      </SafeAreaView>
    </PaletteContext.Provider>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  content: { flexGrow: 1, padding: 20 },
  stack: { flexGrow: 1, gap: 12 },
});
