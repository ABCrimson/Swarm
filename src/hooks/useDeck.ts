import { useStore } from "zustand";
import { asOf, type SwarmAt } from "#lib/recorder/as-of";
import { type Deck, type DeckState, pointOf } from "#lib/recorder/deck";

/** One value of the deck; the component renders again only when that value changes. */
export function useDeck<T>(deck: Deck, select: (state: DeckState) => T): T {
  return useStore(deck.store, select);
}

/** The swarm at the playhead: on every frame of a drag, or at the calmer pace of what stands under the strip. */
export function useSwarmAt(deck: Deck, pace: "head" | "desk"): SwarmAt {
  const recording = useDeck(deck, (state) => state.recording);
  const live = useDeck(deck, (state) => state.live);
  const head = useDeck(deck, (state) => state[pace]);
  return asOf(recording, pointOf(head), live);
}
