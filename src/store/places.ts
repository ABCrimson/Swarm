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
