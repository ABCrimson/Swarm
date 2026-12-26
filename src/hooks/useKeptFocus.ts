import { type RefObject, useEffect } from "react";
import { focusRail } from "#components/shell/Rail";
import { focusTile } from "#hooks/useHandOff";

/** Where a press that hits no control does nothing, and so must not take the focus either. */
const BLANK = ".rail, .tile-head, .under";
const CONTROL = "a, button, input, textarea, summary, [tabindex]";

const drawn = (element: Element | null): boolean =>
  element !== null && element.getClientRects().length > 0;

/**
 * Keeps the focus in the frame through a window that changes its size and
 * through a press on nothing. Under 760 px one column is all there is, so a
 * narrower window hides what may hold the focus: it goes to the part that is
 * left, and back when its first place is drawn again. Chromium blurs a part
 * that is no longer drawn before it reports the new size, so who had the focus
 * is remembered here and not asked for then.
 */
export function useKeptFocus(frameRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    const inFrame = (target: EventTarget | null): HTMLElement | null =>
      target instanceof HTMLElement && frame.contains(target) ? target : null;
    let holder = inFrame(document.activeElement);
    let lent: { readonly from: HTMLElement; readonly to: HTMLElement } | null = null;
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
        else focusRail(frame.querySelector(".rail"));
      }
      lent = holder === from ? null : { from, to: holder };
    };
    const onMouseDown = (event: MouseEvent): void => {
      const { target } = event;
      if (!(target instanceof Element)) return;
      if (target.closest(BLANK) !== null && target.closest(CONTROL) === null)
        event.preventDefault();
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    window.addEventListener("resize", onResize);
    frame.addEventListener("mousedown", onMouseDown);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("resize", onResize);
      frame.removeEventListener("mousedown", onMouseDown);
    };
  }, [frameRef]);
}
