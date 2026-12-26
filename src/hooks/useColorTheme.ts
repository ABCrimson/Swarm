import { useAtomValue, useStore } from "jotai";
import { useLayoutEffect } from "react";
import { type ColorTheme, colorThemeAtom, lightSchemeAtom } from "#store/color-theme";
import { frameCommandsAtom, type PaletteCommand } from "#store/ui";

/**
 * The colour theme of the frame that has one, and the palette's commands that
 * set it. While the frame is on screen `<html>` carries `data-shell` and
 * `data-theme`, which tokens.css reads; a hidden `<Activity>` runs the
 * cleanups, and the classic view has its own colours and commands back in the
 * same frame.
 */
export function useColorTheme(): void {
  const store = useStore();
  const theme = useAtomValue(colorThemeAtom);
  const light = useAtomValue(lightSchemeAtom);
  const shown = theme === "system" ? (light ? "light" : "dark") : theme;
  useLayoutEffect(() => {
    const { documentElement: root } = document;
    root.setAttribute("data-shell", "");
    root.setAttribute("data-theme", shown);
    return () => {
      root.removeAttribute("data-shell");
      root.removeAttribute("data-theme");
    };
  }, [shown]);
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
