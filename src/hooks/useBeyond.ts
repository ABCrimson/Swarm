import { type RefObject, useEffect } from "react";

/**
 * Calls `told` with a scroller of one child whenever it scrolled, or it or the
 * child has another size, and once at the beginning. Returns the end of that.
 */
export function onReach(
  scroller: HTMLElement | null,
  told: (scroller: HTMLElement) => void,
): (() => void) | undefined {
  const sheet = scroller?.firstElementChild;
  if (!scroller || !sheet || typeof ResizeObserver !== "function") return undefined;
  const tell = (): void => told(scroller);
  const observer = new ResizeObserver(tell);
  observer.observe(scroller);
  observer.observe(sheet);
  scroller.addEventListener("scroll", tell, { passive: true });
  return () => {
    observer.disconnect();
    scroller.removeEventListener("scroll", tell);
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
      }),
    [scrollerRef, key],
  );
}
