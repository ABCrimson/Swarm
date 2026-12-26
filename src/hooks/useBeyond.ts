import { type RefObject, useEffect } from "react";

/**
 * Marks a `column-reverse` scroller with `data-above` and `data-below` while
 * more of its one child lies beyond that edge, for the fade that says so
 * (shell.css). A scroll timeline cannot say it: along such a scroller Chromium
 * counts from the foot and WebKit from the head. It writes the attributes
 * itself, so a scroll renders nothing.
 */
export function useBeyond(scrollerRef: RefObject<HTMLElement | null>, key: string): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` names the scroller, and another one is another element
  useEffect(() => {
    const scroller = scrollerRef.current;
    const sheet = scroller?.firstElementChild;
    if (!scroller || !sheet || typeof ResizeObserver !== "function") return;
    const mark = (): void => {
      // 0 at the foot, and negative above it.
      const { scrollTop, scrollHeight, clientHeight } = scroller;
      scroller.toggleAttribute("data-above", scrollHeight - clientHeight + scrollTop >= 1);
      scroller.toggleAttribute("data-below", scrollTop <= -1);
    };
    const observer = new ResizeObserver(mark);
    observer.observe(scroller);
    observer.observe(sheet);
    scroller.addEventListener("scroll", mark, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", mark);
    };
  }, [scrollerRef, key]);
}
