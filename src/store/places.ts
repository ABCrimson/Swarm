// What is open in the shell, and how its list is drawn. Both are kept, so the
// app opens where it was left. What is typed, and where each transcript was
// left, live as long as the window.

import { atom } from "jotai";
import * as z from "zod";
import { atomWithSettings } from "#store/persisted";

export type Place =
  | { readonly kind: "home" }
  /**
   * The page that starts a thread. `project`: the folder it opens with, null for
   * the one used last. `from`: the ended thread that it goes on from.
   */
  | { readonly kind: "new"; readonly project: string | null; readonly from: string | null }
  | { readonly kind: "thread"; readonly id: string };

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
  { label: "Open Threads", schema: TilesSchema },
);

/** How the list of threads is drawn. Each part has its own default, so a later one costs none of the others. */
export interface Frame {
  /** A second line under each thread: what it did last, its branch and its cost. */
  readonly dense: boolean;
  /** Grouped by project and not by what each thread needs. */
  readonly byProject: boolean;
}

export const frameAtom = atomWithSettings<Frame>(
  "swarm:ui:frame",
  { dense: false, byProject: false },
  {
    label: "Thread List",
    schema: z.object({ dense: z.boolean().catch(false), byProject: z.boolean().catch(false) }),
  },
);

/** What is typed and not sent, by thread. It lives as long as the window. */
export const draftsAtom = atom<ReadonlyMap<string, string>>(new Map());

/** What a reader left at the top of a transcript: a turn, and how far below that edge it began, in pixels. */
export interface ReadingPlace {
  readonly turn: string;
  readonly top: number;
}

/** Where each thread was left that was not at its end. It lives as long as the window, and nothing on screen depends on it. */
export const readingPlacesAtom = atom(() => new Map<string, ReadingPlace>());

interface Refusal {
  /** Why the newest refused message was not sent; null once another one went out. */
  readonly reason: string | null;
  /** The refused text that stands at the head of the draft, oldest message first. */
  readonly returned: string;
  /** The bubbles of every message whose text came back to the draft. */
  readonly bubbles: ReadonlySet<string>;
}

/** The messages of each thread that were refused. */
export const refusalsAtom = atom<ReadonlyMap<string, Refusal>>(new Map());

/** One text above the other, with an empty line between; a blank one takes no room. */
export const stacked = (...texts: readonly string[]): string =>
  texts.filter((text) => text.trim() !== "").join("\n\n");

/** Sets what is typed for a thread. */
export const writeDraftAtom = atom(null, (get, set, thread: string, text: string) => {
  set(draftsAtom, new Map(get(draftsAtom)).set(thread, text));
  const refusal = get(refusalsAtom).get(thread);
  // The reason speaks of words that stand in the box.
  if (text !== "" || refusal === undefined) return;
  set(
    refusalsAtom,
    new Map(get(refusalsAtom)).set(thread, { ...refusal, reason: null, returned: "" }),
  );
});

/**
 * Gives a refused message back to the draft of its thread, whatever is on
 * screen by then: above what was typed since, and below a message that was
 * refused before it.
 */
export const returnMessageAtom = atom(
  null,
  (
    get,
    set,
    message: {
      readonly thread: string;
      readonly bubble: string;
      readonly text: string;
      readonly reason: string;
    },
  ) => {
    const { thread, bubble, text, reason } = message;
    const draft = get(draftsAtom).get(thread) ?? "";
    const before = get(refusalsAtom).get(thread);
    const head = before !== undefined && draft.startsWith(before.returned) ? before.returned : "";
    const returned = stacked(head, text);
    const typed = draft.slice(head.length).replace(/^\n+/, "");
    set(draftsAtom, new Map(get(draftsAtom)).set(thread, stacked(returned, typed)));
    const bubbles = new Set(before?.bubbles).add(bubble);
    set(refusalsAtom, new Map(get(refusalsAtom)).set(thread, { reason, returned, bubbles }));
  },
);
