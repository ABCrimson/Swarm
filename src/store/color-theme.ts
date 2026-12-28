import * as z from "zod";
import { atomWithSettings } from "#store/persisted";
import { mediaAtom } from "#store/ui";

/** Whether the system asks for a light window. */
export const lightSchemeAtom = mediaAtom("(prefers-color-scheme: light)");

export const COLOR_THEMES = ["system", "dark", "light"] as const;
export type ColorTheme = (typeof COLOR_THEMES)[number];

/** The thread shell's colours. The classic view has one set and takes no part in it. */
export const colorThemeAtom = atomWithSettings<ColorTheme>("swarm:ui:color-theme", "system", {
  label: "Color Theme",
  schema: z.enum(COLOR_THEMES),
});
