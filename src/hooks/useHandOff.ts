import { type RefObject, useLayoutEffect } from "react";

/**
 * Gives the focus to the tile that `from` stands in: to its message box, or to
 * its transcript where it has none, or where a finger is what presses and the
 * box would raise a keyboard over the thread.
 */
export function focusTile(from: Element | null): void {
  const tile = from?.closest("[data-tile]");
  const coarse = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;
  // Two questions, not one selector: the transcript comes first in the document.
  const box = coarse ? null : tile?.querySelector<HTMLElement>("textarea");
  const to = box ?? tile?.querySelector<HTMLElement>('[role="log"]');
  to?.focus({ preventScroll: true });
}

/**
 * For a part of a tile that can leave while it holds the focus: a question that
 * ends by itself, a button that its own press takes away. The focus would drop
 * to `<body>`; it goes to the tile instead. A layout effect's cleanup runs
 * before the part leaves the document, while the focus is still in it.
 */
export function useHandOff(leavingRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const leaving = leavingRef.current;
    return () => {
      if (leaving?.contains(document.activeElement) === true) focusTile(leaving);
    };
  }, [leavingRef]);
}
