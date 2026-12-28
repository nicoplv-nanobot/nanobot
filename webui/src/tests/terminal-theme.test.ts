import { afterEach, describe, expect, it } from "vitest";

import { readTerminalTheme } from "@/lib/terminal-theme";

function setVars(vars: Record<string, string>): void {
  for (const [name, value] of Object.entries(vars)) {
    document.documentElement.style.setProperty(name, value);
  }
}

afterEach(() => {
  document.documentElement.removeAttribute("style");
});

describe("readTerminalTheme", () => {
  it("follows the light WebUI palette from CSS variables", () => {
    setVars({
      "--background": "0 0% 100%",
      "--foreground": "240 3% 12%",
      "--muted-foreground": "240 4% 40%",
    });
    const theme = readTerminalTheme(false);
    expect(theme.background).toBe("hsl(0 0% 100%)");
    expect(theme.foreground).toBe("hsl(240 3% 12%)");
    expect(theme.cursor).toBe("hsl(240 3% 12%)");
    expect(theme.cursorAccent).toBe("hsl(0 0% 100%)");
    expect(theme.selectionBackground).toBe("hsl(240 4% 40% / 0.3)");
    expect(theme.black).toBe("#262626");
    expect(theme.cyan).toBe("#207781");
  });

  it("follows the dark WebUI palette and switches the ANSI set", () => {
    setVars({
      "--background": "0 0% 19%",
      "--foreground": "240 4% 96%",
      "--muted-foreground": "0 0% 72%",
    });
    const theme = readTerminalTheme(true);
    expect(theme.background).toBe("hsl(0 0% 19%)");
    expect(theme.foreground).toBe("hsl(240 4% 96%)");
    expect(theme.selectionBackground).toBe("hsl(0 0% 72% / 0.3)");
    expect(theme.black).toBe("#111111");
    expect(theme.cyan).toBe("#91d6de");
    expect(theme.yellow).toBe("#f4a949");
  });

  it("falls back to the default WebUI palettes when variables are unset", () => {
    expect(readTerminalTheme(false).background).toBe("hsl(0 0% 100%)");
    expect(readTerminalTheme(true).background).toBe("hsl(0 0% 19%)");
    expect(readTerminalTheme(true).foreground).toBe("hsl(240 4% 96%)");
  });
});
