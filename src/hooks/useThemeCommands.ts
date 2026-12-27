import { useStore } from "jotai";
import { useLayoutEffect } from "react";
import { type ColorTheme, colorThemeAtom } from "#store/color-theme";
import { frameCommandsAtom, type PaletteCommand } from "#store/ui";

/** The palette's commands that set the colour theme, while the frame that has one is on screen. */
export function useThemeCommands(): void {
  const store = useStore();
  useLayoutEffect(() => {
    const command = (value: ColorTheme, label: string): PaletteCommand => ({
      id: `theme:${value}`,
      label: `Theme: ${label}`,
      group: "UI",
      keywords: ["threads", "color", "appearance"],
      action: () => store.set(colorThemeAtom, value),
    });
    store.set(frameCommandsAtom, [
      command("system", "System"),
      command("dark", "Dark"),
      command("light", "Light"),
    ]);
    return () => store.set(frameCommandsAtom, []);
  }, [store]);
}
