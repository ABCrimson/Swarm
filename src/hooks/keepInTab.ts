import { SELECTED_TAB } from "#hooks/useHandOff";

/** What of a tab says what stands there now: first of the part `.ship`, else of the list over it. */
const HEADINGS = '.changed-view > [aria-pressed="true"], .changed-head > h3';
const SHIP = ".ship";

const isGone = (one: Element): boolean => !one.isConnected || one.matches(":disabled");

/** What had the focus last. */
interface Held {
  readonly by: Element;
  /** Its part of the tab: what is gone stands in none. */
  readonly inShip: boolean;
  /** Whether it is in the sight of its reader, who may have gone on by the wheel. */
  isSeen: boolean;
}

/**
 * The `ref` of a tab that keeps the focus, while its controls come and go: with a press, with an
 * answer, with a list that is read again. One that leaves the page, or is disabled, while it has the
 * focus gives it to the heading of the part that it stood in, and without one to the selected tab. It
 * hears of every change in the tab, so that no control has to see to it by itself. The heading comes
 * into sight only where the control was: who reads elsewhere in the tab by then is not moved.
 *
 * The observer runs when React has done all of a change, before anything is painted or typed. What
 * else is drawn in the same change may have the focus by then, and keeps it, as a notice does that
 * was just heard; but not the rail, which takes any focus that is nowhere.
 */
export function keepInTab(root: HTMLElement | null): (() => void) | undefined {
  if (root === null) return;
  let held: Held | null = null;
  const sight = globalThis.IntersectionObserver
    ? new IntersectionObserver((entries) => {
        const last = entries.at(-1);
        if (held !== null && held.by === last?.target) held.isSeen = last.isIntersecting;
      })
    : null;
  const hold = (target: EventTarget | null): void => {
    if (target instanceof Element && root.contains(target)) {
      // Whoever goes to it or presses it is there, until the next frame tells otherwise.
      held = { by: target, inShip: target.closest(SHIP) !== null, isSeen: true };
      sight?.disconnect();
      sight?.observe(target);
      // Whoever leaves goes from what is still there.
    } else if (held !== null && !isGone(held.by)) held = null;
  };
  const observer = new MutationObserver(() => {
    if (held === null || !isGone(held.by)) return;
    const { by, inShip, isSeen } = held;
    const at = document.activeElement;
    if (at === null || at === document.body || at === by || at.closest(".rail") !== null) {
      const to =
        (inShip ? root.querySelector<HTMLElement>(`${SHIP} > h3`) : null) ??
        root.querySelector<HTMLElement>(HEADINGS) ??
        root.closest(".panel")?.querySelector<HTMLElement>(SELECTED_TAB);
      to?.focus({ preventScroll: true });
      if (isSeen) to?.scrollIntoView({ block: "nearest" });
    }
    held = null;
    // A window that somebody left tells of no focus that is given in it.
    hold(document.activeElement);
  });
  const listeners = new AbortController();
  const { signal } = listeners;
  document.addEventListener("focusin", ({ target }) => hold(target), { signal });
  // Before the press takes the control away.
  root.addEventListener("click", () => hold(document.activeElement), { signal, capture: true });
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["disabled"],
  });
  return () => {
    listeners.abort();
    observer.disconnect();
    sight?.disconnect();
  };
}
