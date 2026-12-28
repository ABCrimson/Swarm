import { type RefObject, useEffect } from "react";

export interface Reach {
  /** Has it told in this frame, too: something changed that moves nothing. */
  readonly again: () => void;
  readonly stop: () => void;
}

/**
 * Calls `told` with a scroller of one child whenever it scrolled, or it or the
 * child has another size, and once at the beginning. It calls once a frame,
 * between the layout and the paint: there every place is only read, and whoever
 * reads one before that has the page laid out once more.
 */
export function onReach(
  scroller: HTMLElement | null,
  told: (scroller: HTMLElement) => void,
): Reach | undefined {
  const sheet = scroller?.firstElementChild;
  if (!scroller || !sheet || typeof ResizeObserver !== "function") return undefined;
  const observer = new ResizeObserver(() => told(scroller));
  // An observer is told of what it observes anew, whatever its size was.
  const again = (): void => {
    observer.unobserve(scroller);
    observer.observe(scroller);
  };
  again();
  observer.observe(sheet);
  scroller.addEventListener("scroll", again, { passive: true });
  return {
    again,
    stop: () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", again);
    },
  };
}

/**
 * Marks a `column-reverse` scroller with `data-above` and `data-below` while
 * more of its one child lies beyond that edge, for the fade that says so
 * (shell.css). A scroll timeline cannot say it: along such a scroller Chromium
 * counts from the foot and WebKit from the head. It writes the attributes
 * itself, so a scroll renders nothing.
 */
export function useBeyond(scrollerRef: RefObject<HTMLElement | null>, key: string): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` names the scroller, and another one is another element
  useEffect(
    () =>
      onReach(scrollerRef.current, (scroller) => {
        // 0 at the foot, and negative above it.
        const { scrollTop, scrollHeight, clientHeight } = scroller;
        scroller.toggleAttribute("data-above", scrollHeight - clientHeight + scrollTop >= 1);
        scroller.toggleAttribute("data-below", scrollTop <= -1);
      })?.stop,
    [scrollerRef, key],
  );
}
