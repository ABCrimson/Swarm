import { type RefObject, useEffect } from "react";
import { focusRail } from "#components/shell/Rail";
import { focusTile, focusView } from "#hooks/useHandOff";

/** Where a press that hits no control does nothing, and so must not take the focus either. */
const BLANK = ".rail, .notice, .tile-head, .under";
/** Whatever takes the focus of a press, but for the tile itself, whose focus only catches what would drop to `<body>`. */
const CONTROL = "a, button, input, textarea, summary, [tabindex]:not(.tile)";

/**
 * Whether a press at `x`, `y` hits words of `element`, which it may be about to
 * select. The rest of a tile, beside its words, is as blank as the rail.
 */
function hitsWords(element: Element, x: number, y: number): boolean {
  const range = document.createRange();
  range.selectNodeContents(element);
  return [...range.getClientRects()].some(
    ({ left, right, top, bottom }) => x >= left && x <= right && y >= top && y <= bottom,
  );
}

/** What an open panel covers in a narrow window keeps its box, and is hidden (spine.css). */
const drawn = (element: Element | null): boolean =>
  element !== null &&
  element.getClientRects().length > 0 &&
  getComputedStyle(element).visibility !== "hidden";

/**
 * Keeps the focus in the frame through a window that changes its size and
 * through a press on nothing. Under 760 px one column is all there is, so a
 * narrower window hides what may hold the focus: it goes to the part that is
 * left, and back when its first place is drawn again. Chromium blurs a part
 * that is no longer drawn before it reports the new size, so who had the focus
 * is remembered here and not asked for then.
 *
 * WebKit gives a button that is pressed no focus, and drops the one there was.
 * The tile catches it there; a button of the rail or of a notice is given it here.
 */
export function useKeptFocus(frameRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    const inFrame = (target: EventTarget | null): HTMLElement | null =>
      target instanceof HTMLElement && frame.contains(target) ? target : null;
    let holder = inFrame(document.activeElement);
    let lent: { readonly from: HTMLElement; readonly to: HTMLElement } | null = null;
    let pressed: HTMLElement | null = null;
    const onFocusIn = ({ target }: FocusEvent): void => {
      holder = inFrame(target);
    };
    const onFocusOut = ({ target, relatedTarget }: FocusEvent): void => {
      // Let go on purpose: it is still drawn, and nothing else took the focus.
      if (relatedTarget === null && document.activeElement !== target && drawn(inFrame(target)))
        holder = null;
    };
    const onResize = (): void => {
      if (holder === null) return;
      const from = lent?.to === holder ? lent.from : holder;
      if (from !== holder && drawn(from)) from.focus({ preventScroll: true });
      else if (!drawn(holder)) {
        const tile = frame.querySelector("[data-tile]");
        if (drawn(tile)) focusTile(tile);
        else if (!focusView(frame)) focusRail(frame.querySelector(".rail"));
      }
      lent = holder === from ? null : { from, to: holder };
    };
    const onMouseDown = (event: MouseEvent): void => {
      const { target } = event;
      if (!(target instanceof Element)) return;
      if (target.closest(CONTROL) !== null) {
        pressed = target.closest<HTMLElement>(":is(.rail, .notice) button");
        return;
      }
      const blank =
        target.closest(BLANK) !== null ||
        (target.closest(".tile") !== null && !hitsWords(target, event.clientX, event.clientY));
      if (blank) event.preventDefault();
    };
    // Before the click, which may take the focus elsewhere.
    const onMouseUp = (): void => {
      if (document.activeElement === document.body && drawn(pressed)) {
        pressed?.focus({ preventScroll: true, focusVisible: false });
      }
      pressed = null;
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    window.addEventListener("resize", onResize);
    frame.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("resize", onResize);
      frame.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mouseup", onMouseUp);
    };
  }, [frameRef]);
}
