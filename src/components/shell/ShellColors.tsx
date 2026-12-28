import { useAtomValue } from "jotai";
import { useLayoutEffect } from "react";
import { colorThemeAtom, lightSchemeAtom } from "#store/color-theme";

/**
 * The colour theme of the threads' frame, and nothing drawn. While it is
 * mounted and shown `<html>` carries `data-shell` and `data-theme`, which
 * tokens.css reads, and the browser's own bars are told the ground those give
 * (`theme-color`); a hidden `<Activity>` runs the cleanup, and the classic view
 * has its own colours back in the same frame.
 */
export function ShellColors(): null {
  const theme = useAtomValue(colorThemeAtom);
  const light = useAtomValue(lightSchemeAtom);
  const shown = theme === "system" ? (light ? "light" : "dark") : theme;
  useLayoutEffect(() => {
    const { documentElement: root } = document;
    root.setAttribute("data-shell", "");
    root.setAttribute("data-theme", shown);
    const bars = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const classic = bars?.content;
    if (bars) bars.content = getComputedStyle(root).getPropertyValue("--color-void").trim();
    return () => {
      if (bars && classic !== undefined) bars.content = classic;
      root.removeAttribute("data-shell");
      root.removeAttribute("data-theme");
    };
  }, [shown]);
  return null;
}
