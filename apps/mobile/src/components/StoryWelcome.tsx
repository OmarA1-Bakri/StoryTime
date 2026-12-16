import type { ReactNode } from "react";
import { Image, StyleSheet, useWindowDimensions, View } from "react-native";
import { Screen } from "./ui/Screen";
import { Text } from "./ui/Text";
import { palettes } from "./ui/theme";

const moonGarden = require("../../assets/storytime/moon-garden.png");
const storyMark = require("../../assets/storytime/story-mark.png");

export function StoryWelcome({ children }: { children: ReactNode }) {
  const { width, fontScale } = useWindowDimensions();
  const sideBySide = width >= 760 && fontScale <= 1.3;

  return (
    <Screen appearance="sky">
      <View style={styles.welcome}>
        <View style={styles.brand}>
          <Image source={storyMark} accessible={false} style={styles.mark} />
          <Text variant="label" style={styles.brandName}>
            StoryTime
          </Text>
        </View>

        <View style={[styles.hero, sideBySide && styles.wideHero]}>
          <View style={[styles.art, sideBySide && styles.wideArt]}>
            <Image
              source={moonGarden}
              accessible={false}
              resizeMode="contain"
              style={styles.scene}
            />
          </View>

          <View style={[styles.intro, sideBySide && styles.wideIntro]}>
            <Text variant="title" style={styles.title}>
              Private story calls for families apart.
            </Text>
            <Text>Take turns making up a story together, wherever your family is.</Text>
            <View style={styles.setup}>
              {children}
              <Text style={styles.note}>A grown-up signs in and sets up the family first.</Text>
            </View>
          </View>
        </View>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  welcome: { alignSelf: "center", width: "100%", maxWidth: 920, gap: 16 },
  brand: { flexDirection: "row", alignItems: "center", gap: 10 },
  mark: { width: 38, height: 38 },
  brandName: { flexShrink: 1, fontSize: 23, lineHeight: 29, fontWeight: "800" },
  hero: { alignItems: "center", gap: 16 },
  wideHero: { flexDirection: "row", alignItems: "center", gap: 24 },
  art: {
    width: "100%",
    maxWidth: 520,
    borderRadius: 24,
    overflow: "hidden",
    backgroundColor: "#A4B8FA",
  },
  wideArt: { width: undefined, flex: 1 },
  scene: { width: "100%", aspectRatio: 5 / 4 },
  intro: {
    width: "100%",
    maxWidth: 520,
    gap: 12,
    borderRadius: 24,
    backgroundColor: "#FFF8ED",
    borderWidth: 1,
    borderColor: palettes.sky.border,
    padding: 20,
  },
  wideIntro: { width: undefined, flex: 1, padding: 24 },
  title: { fontSize: 32, lineHeight: 37 },
  setup: { gap: 10, marginTop: 4 },
  note: { fontSize: 14, lineHeight: 20 },
});
