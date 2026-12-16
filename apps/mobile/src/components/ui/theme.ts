import { createContext } from "react";

export type Appearance = "sky" | "night";

type Palette = {
  background: string;
  surface: string;
  text: string;
  textMuted: string;
  border: string;
  accent: string;
  accentPressed: string;
  onAccent: string;
  focus: string;
  danger: string;
  dangerSurface: string;
  disabled: string;
  disabledSurface: string;
};

export const palettes: Record<Appearance, Palette> = {
  sky: {
    background: "#D9F5FF",
    surface: "#FFFFFF",
    text: "#222459",
    textMuted: "#4F527B",
    border: "#696C96",
    accent: "#5745D7",
    accentPressed: "#382998",
    onAccent: "#FFFFFF",
    focus: "#222459",
    danger: "#B03535",
    dangerSurface: "#FFF0F0",
    disabled: "#515473",
    disabledSurface: "#E9EBF4",
  },
  night: {
    background: "#191833",
    surface: "#23234A",
    text: "#F8F5FF",
    textMuted: "#C8C7EB",
    border: "#9D9ECC",
    accent: "#B8ADFF",
    accentPressed: "#A99CFF",
    onAccent: "#222459",
    focus: "#FFCF41",
    danger: "#F29B9B",
    dangerSurface: "#43263D",
    disabled: "#C2C2D9",
    disabledSurface: "#343652",
  },
};

export const PaletteContext = createContext(palettes.night);
