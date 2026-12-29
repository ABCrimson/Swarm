// What is open in the shell, and how its list is drawn. Both are kept, so the
// app opens where it was left. Where each transcript was left lives as long as
// the window. What is typed is in `compose.ts`.

import { atom } from "jotai";
import * as z from "zod";
import { atomWithSettings } from "#store/persisted";

/** The pages that stand beside the list of threads, in the order of their menu. */
export const VIEW_IDS = [
  "swarm",
  "recorder",
  "diagnostics",
  "sessions",
  "tools",
  "workspace",
  "settings",
] as const;
export type ViewId = (typeof VIEW_IDS)[number];

export type Place =
  | { readonly kind: "home" }
  /**
   * The page that starts a thread. `project`: the folder it opens with, null for
   * the one used last. `from`: the ended thread that it goes on from.
   */
  | { readonly kind: "new"; readonly project: string | null; readonly from: string | null }
  | { readonly kind: "thread"; readonly id: string }
  | { readonly kind: "view"; readonly view: ViewId };

export interface Tiles {
  /** One to four, left to right. */
  readonly open: readonly Place[];
  readonly focus: number;
  /** Shares of the row, one per tile. */
  readonly sizes: readonly number[];
}

export type TileAction =
  { readonly do: "open"; readonly place: Place } | { readonly do: "focus"; readonly index: number };

export function samePlace(a: Place, b: Place): boolean {
  if (a.kind === "thread") return b.kind === "thread" && a.id === b.id;
  if (a.kind === "new") return b.kind === "new" && a.project === b.project && a.from === b.from;
  if (a.kind === "view") return b.kind === "view" && a.view === b.view;
  return a.kind === b.kind;
}

/** A place that is open already is focused, never opened twice; another takes the focused tile. */
export function reduceTiles(tiles: Tiles, action: TileAction): Tiles {
  const index =
    action.do === "focus"
      ? action.index
      : tiles.open.findIndex((open) => samePlace(open, action.place));
  if (tiles.open[index] !== undefined) {
    return index === tiles.focus ? tiles : { ...tiles, focus: index };
  }
  return action.do === "focus"
    ? tiles
    : { ...tiles, open: tiles.open.with(tiles.focus, action.place) };
}

const PlaceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("home") }),
  z.object({
    kind: z.literal("new"),
    project: z.string().nullable(),
    from: z.string().nullable(),
  }),
  z.object({ kind: z.literal("thread"), id: z.string() }),
  z.object({ kind: z.literal("view"), view: z.enum(VIEW_IDS) }),
]);

/** A row whose parts do not fit each other opens nothing. */
const TilesSchema = z
  .object({
    open: z.array(PlaceSchema).min(1).max(4),
    focus: z.int().nonnegative(),
    sizes: z.array(z.number().positive()),
  })
  .refine(({ open, focus, sizes }) => focus < open.length && sizes.length === open.length);

export const tilesAtom = atomWithSettings<Tiles>(
  "swarm:ui:tiles",
  { open: [{ kind: "home" }], focus: 0, sizes: [1] },
  { label: "Open Threads", schema: TilesSchema, ofWindow: true },
);

/** The tabs of the panel, in their order. A tab stands here once there is something in it. */
export const PANEL_TABS = ["why", "changes", "files", "commands", "family"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** Whether the panel beside the thread is open, and on which tab. */
export interface PanelFrame {
  readonly open: boolean;
  readonly tab: PanelTab;
  /** Whether it lies over the thread, as wide as the tile leaves, where it would stand beside it. */
  readonly wide?: boolean | undefined;
}

/** How the frame is drawn. Each part has its own default, so a later one costs none of the others. */
export interface Frame {
  /** A second line under each thread: what it did last, its branch and its cost. */
  readonly dense: boolean;
  /** Grouped by project and not by what each thread needs. */
  readonly byProject: boolean;
  readonly panel: PanelFrame;
}

export const frameAtom = atomWithSettings<Frame>(
  "swarm:ui:frame",
  { dense: false, byProject: false, panel: { open: false, tab: "why" } },
  {
    label: "Thread List",
    schema: z.object({
      dense: z.boolean().catch(false),
      byProject: z.boolean().catch(false),
      panel: z
        .object({
          open: z.boolean().catch(false),
          tab: z.enum(PANEL_TABS).catch("why"),
          wide: z.boolean().optional().catch(undefined),
        })
        .catch({ open: false, tab: "why" }),
    }),
  },
);

/** What a reader left at the top of a transcript: a turn, and how far below that edge it began, in pixels. */
export interface ReadingPlace {
  readonly turn: string;
  readonly top: number;
}

/** Where each thread was left that was not at its end. It lives as long as the window, and nothing on screen depends on it. */
export const readingPlacesAtom = atom(() => new Map<string, ReadingPlace>());
