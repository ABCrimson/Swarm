import { SELECTED_TAB } from "#hooks/useHandOff";

/** What of a tab says what stands there now: first of the part `.ship`, else of the list over it. */
const HEADINGS = '.changed-view > [aria-pressed="true"], .changed-head > h3';
const SHIP = ".ship";

const isGone = (one: Element): boolean => !one.isConnected || one.matches(":disabled");

/**
 * The `ref` of a tab that keeps the focus, while its controls come and go: with a press, with an
 * answer, with a list that is read again. One that leaves the page, or is disabled, while it has the
 * focus gives it to the heading of the part that it stood in, and without one to the selected tab. It
 * hears of every change in the tab, so that no control has to see to it by itself.
 *
 * The observer runs when React has done all of a change, before anything is painted or typed. What
 * else is drawn in the same change may have the focus by then, and keeps it, as a notice does that
 * was just heard; but not the rail, which takes any focus that is nowhere.
 */
export function keepInTab(root: HTMLElement | null): (() => void) | undefined {
  if (root === null) return;
  /** What had the focus last, and its part of the tab: what is gone stands in none. */
  let held: { readonly by: Element; readonly inShip: boolean } | null = null;
  const hold = (target: EventTarget | null): void => {
    if (target instanceof Element && root.contains(target)) {
      held = { by: target, inShip: target.closest(SHIP) !== null };
      // Whoever leaves goes from what is still there.
    } else if (held !== null && !isGone(held.by)) held = null;
  };
  const onFocusIn = ({ target }: FocusEvent): void => hold(target);
  const observer = new MutationObserver(() => {
    if (held === null || !isGone(held.by)) return;
    const { by, inShip } = held;
    const at = document.activeElement;
    const isNowhere = at === null || at === document.body || at === by;
    held = null;
    if (!isNowhere && at.closest(".rail") === null) {
      hold(at);
      return;
    }
    const to =
      (inShip ? root.querySelector<HTMLElement>(`${SHIP} > h3`) : null) ??
      root.querySelector<HTMLElement>(HEADINGS) ??
      root.closest(".panel")?.querySelector<HTMLElement>(SELECTED_TAB);
    to?.focus();
  });
  hold(document.activeElement);
  document.addEventListener("focusin", onFocusIn);
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["disabled"],
  });
  return () => {
    document.removeEventListener("focusin", onFocusIn);
    observer.disconnect();
  };
}
