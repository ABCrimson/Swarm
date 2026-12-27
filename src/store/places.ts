// What is open in the shell. Pure moves over one value; nothing here is stored.

import { atom } from "jotai";

export type Place = { readonly kind: "home" } | { readonly kind: "thread"; readonly id: string };

export interface Tiles {
  /** One to four, left to right. */
  readonly open: readonly Place[];
  readonly focus: number;
  /** Shares of the row, one per tile. */
  readonly sizes: readonly number[];
}

export type TileAction =
  { readonly do: "open"; readonly place: Place } | { readonly do: "focus"; readonly index: number };

function samePlace(a: Place, b: Place): boolean {
  return a.kind === "thread" && b.kind === "thread" ? a.id === b.id : a.kind === b.kind;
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

export const tilesAtom = atom<Tiles>({ open: [{ kind: "home" }], focus: 0, sizes: [1] });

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
