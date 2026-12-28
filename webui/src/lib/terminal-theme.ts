import type { ITheme } from "@xterm/xterm";

/** ANSI palettes tuned to the WebUI's neutral, muted palette. */
const LIGHT_ANSI = {
  black: "#262626",
  red: "#c2410c",
  green: "#2f7d4f",
  yellow: "#9a6a00",
  blue: "#3457a8",
  magenta: "#8b4f9e",
  cyan: "#207781",
  white: "#e5e5e5",
  brightBlack: "#6b7280",
  brightRed: "#d64541",
  brightGreen: "#3d8f5f",
  brightYellow: "#b8860b",
  brightBlue: "#4a6fc0",
  brightMagenta: "#a86bb5",
  brightCyan: "#2e8b96",
  brightWhite: "#ffffff",
} as const;

const DARK_ANSI = {
  black: "#111111",
  red: "#e0655f",
  green: "#5fb878",
  yellow: "#f4a949",
  blue: "#7aa2e8",
  magenta: "#c09be8",
  cyan: "#91d6de",
  white: "#e5e5e5",
  brightBlack: "#9ca3af",
  brightRed: "#ff9d97",
  brightGreen: "#8fe3b0",
  brightYellow: "#ffd27a",
  brightBlue: "#a8c6f5",
  brightMagenta: "#d8b4f0",
  brightCyan: "#b5e6ec",
  brightWhite: "#ffffff",
} as const;

/**
 * Build the xterm theme from the WebUI's live CSS variables so the terminal
 * follows light/dark and theme styles (paper, sunset, …) instead of a fixed
 * black background. The variables hold `h` `s%` `l%` triplets and are
 * resolved by getComputedStyle, so var() chains (e.g. `--card`) work too.
 */
export function readTerminalTheme(dark: boolean): ITheme {
  const styles = getComputedStyle(document.documentElement);
  const hsl = (name: string, fallback: string): string => {
    const value = styles.getPropertyValue(name).trim();
    if (!value) return fallback;
    // Most tokens are `h` `s%` `l%` triplets; a few (e.g. --content-link)
    // are already complete colors.
    return value.startsWith("#") || value.includes("(") ? value : `hsl(${value})`;
  };
  const alpha = (name: string, amount: number, fallback: string): string => {
    const value = styles.getPropertyValue(name).trim();
    return value ? `hsl(${value} / ${amount})` : fallback;
  };
  const background = hsl("--background", dark ? "hsl(0 0% 19%)" : "hsl(0 0% 100%)");
  const foreground = hsl("--foreground", dark ? "hsl(240 4% 96%)" : "hsl(240 3% 12%)");
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: alpha("--muted-foreground", 0.3, dark ? "rgba(255, 255, 255, 0.25)" : "rgba(0, 0, 0, 0.18)"),
    selectionForeground: foreground,
    selectionInactiveBackground: alpha("--muted-foreground", 0.18, dark ? "rgba(255, 255, 255, 0.15)" : "rgba(0, 0, 0, 0.1)"),
    ...(dark ? DARK_ANSI : LIGHT_ANSI),
  };
}
