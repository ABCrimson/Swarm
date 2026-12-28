// What this window knows of the ship it sent last for a thread, and the log cannot say yet: that it
// runs, that an answer to it was lost, or that nothing of it goes on. It outlives the view that sent it.

import { create } from "zustand";
import type { OwnShip } from "#lib/thread/ship";

export const useOwnShips = create<{ readonly ships: ReadonlyMap<string, OwnShip> }>()(() => ({
  ships: new Map(),
}));

/** Notes how the ship of `thread` goes on; null when only the log can say it. */
export function noteShip(thread: string, ship: OwnShip | null): void {
  useOwnShips.setState(({ ships }) => {
    const next = new Map(ships);
    if (ship === null) next.delete(thread);
    else next.set(thread, ship);
    return { ships: next };
  });
}
