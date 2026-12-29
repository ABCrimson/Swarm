// What this window knows of the ships it sent, and the log cannot say yet: of the last one for a thread
// that it runs, that an answer to it was lost, or that nothing of it goes on, and of each one before it
// that it is over. It outlives the view that sent them.

import { create } from "zustand";
import type { OwnShip } from "#lib/thread/ship";

interface OwnShips {
  /** The last one of each thread. */
  readonly ships: ReadonlyMap<string, OwnShip>;
  /** The ids of all of which nothing goes on. */
  readonly over: ReadonlySet<string>;
}

export const useOwnShips = create<OwnShips>()(() => ({ ships: new Map(), over: new Set() }));

/** Notes how the ship of `thread` goes on; null when only the log can say it. */
export function noteShip(thread: string, ship: OwnShip | null): void {
  useOwnShips.setState(({ ships, over }) => {
    const next = new Map(ships);
    if (ship === null) next.delete(thread);
    else next.set(thread, ship);
    return { ships: next, over: ship?.how === "over" ? new Set(over).add(ship.id) : over };
  });
}
