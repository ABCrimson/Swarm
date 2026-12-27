import { type RefObject, useLayoutEffect } from "react";

/** The box of a tile's message. A question that asks why it is denied has one of its own, before it. */
const MESSAGE = "textarea:not([data-ask] *)";

/**
 * Gives the focus to the tile that `from` stands in: to its message box, or to
 * its transcript where it has none, or where a finger is what presses and the
 * box would raise a keyboard over the thread.
 */
export function focusTile(from: Element | null): void {
  const coarse = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;
  focusPart(from, coarse ? null : MESSAGE);
}

function focusPart(from: Element | null, first: string | null): void {
  const tile = from?.closest("[data-tile]");
  // Two questions, not one selector: the transcript comes first in the document.
  const box = first === null ? null : tile?.querySelector<HTMLElement>(first);
  const to = box ?? tile?.querySelector<HTMLElement>('[role="log"]');
  to?.focus({ preventScroll: true });
}

/**
 * For a part of a tile that can leave while it holds the focus: a question that
 * ends by itself, a button that its own press takes away. The focus would drop
 * to `<body>`; it goes to the tile instead. A layout effect's cleanup runs
 * before the part leaves the document, while the focus is still in it.
 *
 * Whoever types in a text box of that part gets the transcript: the rest of the
 * sentence would stand in the message box, and its Enter would send it.
 */
export function useHandOff(leavingRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const leaving = leavingRef.current;
    return () => {
      const holder = document.activeElement;
      if (leaving?.contains(holder) !== true) return;
      if (holder instanceof HTMLTextAreaElement) focusPart(leaving, null);
      else focusTile(leaving);
    };
  }, [leavingRef]);
}
