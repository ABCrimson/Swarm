import { useEffect } from "react";

/** The page on screen, beside the threads or in the classic frame: it catches a focus that would drop to `<body>`. */
const PAGE = '.view:not([style*="display: none"]), #main-content';
/** What has the focus and no use for a key that scrolls: the page, its title, and in the classic frame its name in the list. */
const CATCHES = `body, h1, ${PAGE}, [aria-label="Page Navigation"] > [aria-current]`;
/** What may have the focus and is no control: a heading, a region. */
const QUIET = '[tabindex="-1"]:not(main, a, button, input, [role])';
/** What WebKit gives no focus when it is pressed, or its label is. */
const UNHELD =
  "main :is(a[href], button, summary, input:is([type=radio], [type=checkbox])):not(.tile *)";
const DIALOG = "dialog, [role=dialog], [role=menu]";
const SCROLLING = new Set([
  ..." ,PageUp,PageDown,Home,End,ArrowUp,ArrowDown,ArrowLeft,ArrowRight".split(","),
]);

/** Whether nobody has the focus: it dropped, or a page or a box of one caught it. */
export const isNowhere = (at: Element | null): boolean =>
  at === null || at === document.body || at.matches(`${PAGE}, [data-box=lent]`);

/** What an open panel covers in a narrow window keeps its box, and is hidden (spine.css). */
export const isDrawn = (element: Element | null): boolean =>
  element !== null &&
  element.getClientRects().length > 0 &&
  getComputedStyle(element).visibility !== "hidden";

const scrolls = (box: Element): boolean =>
  box.scrollHeight > box.clientHeight &&
  ["auto", "scroll"].includes(getComputedStyle(box).overflowY);

/** The nearest box round `element`, or itself, that has more than it shows. */
function boxRound(element: Element, page: Element): HTMLElement | null {
  for (let at: Element | null = element; at !== null && page.contains(at); at = at.parentElement) {
    if (at instanceof HTMLElement && scrolls(at)) return at;
  }
  return null;
}

/**
 * Gives `box` the focus, from which the engine scrolls it. One that is no stop
 * of its own can have it only for as long as it does. `data-box` says that it
 * was no choice of the person, and it gets no ring (tokens.css).
 */
function enter(box: HTMLElement): void {
  if (!box.hasAttribute("tabindex")) {
    box.tabIndex = -1;
    box.setAttribute("data-box", "lent");
  }
  box.focus({ preventScroll: true, focusVisible: false });
}

/**
 * Focus and scroll are one thing on a page: a key that scrolls moves the box
 * that was pressed last, or before any press the first one of the page that
 * has more than it shows. An engine scrolls from what has the focus, and what
 * has it after a press on nothing, or when a page opens, stands outside of
 * every box. So the box takes the focus while such a key goes down, and the
 * engine does the rest by its own measures.
 *
 * Nor does the focus drop to `<body>`: the page catches that of a press on no
 * control, and of a control that is taken away, by its own press or later.
 *
 * WebKit gives what is pressed on a page no focus. It is given it here, or the
 * keys that a page hears from its controls would not come from there.
 */
export function usePageKeys(): void {
  useEffect(() => {
    let pressed: HTMLElement | null = null;
    let box: HTMLElement | null = null;
    let holder: Element | null = null;
    const page = (): HTMLElement | null =>
      [...document.querySelectorAll<HTMLElement>(PAGE)].find(isDrawn) ?? null;
    const enterPage = (): void => page()?.focus({ preventScroll: true, focusVisible: false });

    // An element that leaves the document, or is no longer drawn, has another size. No engine says
    // more of it that both say.
    const seen = new ResizeObserver(() => {
      if (isDrawn(holder)) return;
      // Not from here: who has the focus then is observed too, and a loop of the observer is an error.
      setTimeout(() => {
        const at = document.activeElement;
        if (at === null || at === document.body || !isDrawn(at)) enterPage();
      });
    });
    const onFocusIn = ({ target }: FocusEvent): void => {
      seen.disconnect();
      holder = target instanceof Element ? target : null;
      if (holder !== null) seen.observe(holder);
      // A press gave it the focus, and an engine would draw the ring at the next key.
      if (holder?.matches(QUIET) && !holder.matches(":focus-visible, [data-box]")) {
        holder.setAttribute("data-box", "");
      }
    };
    const onFocusOut = ({ target, relatedTarget }: FocusEvent): void => {
      if (!(target instanceof Element && target.hasAttribute("data-box"))) return;
      // A window that is left keeps its focused element, and a dialog gives the focus back when it closes.
      if (target === document.activeElement) return;
      if (relatedTarget instanceof Element && relatedTarget.closest(DIALOG) !== null) return;
      if (target.matches("[data-box=lent]")) target.removeAttribute("tabindex");
      target.removeAttribute("data-box");
    };
    const onMouseDown = ({ target }: MouseEvent): void => {
      const on = page();
      if (!(target instanceof Element && on?.contains(target))) return;
      box = boxRound(target, on);
      const control = target.closest("label")?.control ?? target;
      pressed = control.closest<HTMLElement>(UNHELD);
    };
    // Before the click, which may take the focus elsewhere.
    const onMouseUp = (): void => {
      const at = document.activeElement;
      if (isNowhere(at) && isDrawn(pressed)) {
        pressed?.focus({ preventScroll: true, focusVisible: false });
      } else if (at === document.body) enterPage();
      pressed = null;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      const { key, shiftKey } = event;
      const at = document.activeElement;
      if (event.defaultPrevented || !SCROLLING.has(key) || (shiftKey && key !== " ")) return;
      const on = page();
      if (at === null || on === null || document.querySelector("dialog:modal") !== null) return;
      // A button outside of every box, as one in the head, has no use for them either, but for Space.
      const isIdle =
        key !== " " && on.contains(at) && at.matches("a, button") && boxRound(at, on) === null;
      if (!at.matches(CATCHES) && !isIdle) return;
      const to =
        box !== null && on.contains(box) && isDrawn(box)
          ? box
          : [...on.querySelectorAll<HTMLElement>("*")].find(scrolls);
      if (to !== undefined && !(to !== at && to.contains(at))) enter(to);
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mouseup", onMouseUp);
    // After every key of the app's own.
    window.addEventListener("keydown", onKeyDown);
    return () => {
      seen.disconnect();
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
}
