import { useAtom, useAtomValue } from "jotai";
import { useLayoutEffect } from "react";
import { type ColorTheme, colorThemeAtom, lightSchemeAtom } from "#store/ui";

/**
 * The colour theme and its setter, for the frame that has one. While the frame
 * is on screen `<html>` carries `data-shell` and `data-theme`, which
 * tokens.css reads; a hidden `<Activity>` runs the cleanup, and the classic
 * view has its own colours back in the same frame.
 */
export function useColorTheme(): readonly [ColorTheme, (theme: ColorTheme) => void] {
  const [theme, setTheme] = useAtom(colorThemeAtom);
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
  return [theme, setTheme];
}
