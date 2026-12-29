import { useAtomValue, useStore } from "jotai";
import { type RefObject, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { coverOf, focusTile } from "#hooks/useHandOff";
import { holdReading } from "#lib/thread/hold";
import { frameAtom, type PanelFrame } from "#store/places";

/**
 * The panel beside the open thread, and the one way to change it. It takes the
 * room beside the column, and what stood there goes elsewhere (`TurnMargin`):
 * the line that is read is held, whatever that does to those around it.
 *
 * The focus of a panel that closes goes back to what had it before the panel. It
 * goes into a panel that opens over what has it, as over everything on a phone
 * and over the end of the header in a narrow tile, but never away from a question.
 */
export function usePanel(
  frameRef: RefObject<HTMLElement | null>,
): readonly [PanelFrame, (next: PanelFrame) => void] {
  const { panel } = useAtomValue(frameAtom);
  const store = useStore();
  /** What had the focus before the panel, for as long as the panel has it. */
  const fromRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const frame = frameRef.current;
    const note = ({ target, relatedTarget: from }: FocusEvent): void => {
      // The tile only catches what would drop to `<body>`: a press on a button in WebKit.
      if (!(target instanceof Element) || target.matches("[data-tile]")) return;
      const panel = target.closest(".panel");
      if (panel === null) fromRef.current = null;
      else if (from instanceof HTMLElement && !from.matches("[data-tile]") && !panel.contains(from))
        fromRef.current = from;
    };
    frame?.addEventListener("focusin", note);
    return () => frame?.removeEventListener("focusin", note);
  }, [frameRef]);
  const show = (next: PanelFrame): void => {
    const tileNow = () => frameRef.current?.querySelector<HTMLElement>("[data-tile]") ?? null;
    const before = tileNow();
    // Whoever calls may have changed it in the same press.
    const was = store.get(frameAtom).panel;
    const { activeElement: at } = document;
    const inside = at === before || before?.querySelector(".panel")?.contains(at) === true;
    if (next.open !== was.open) holdReading(before);
    flushSync(() => store.set(frameAtom, (frame) => ({ ...frame, panel: next })));
    const tile = tileNow();
    if (!next.open && inside) {
      const from = fromRef.current;
      from?.focus({ preventScroll: true });
      // It may be gone, or hidden by now.
      if (from === null || document.activeElement !== from) focusTile(tile);
    } else if (next.open && !was.open) {
      const asks = document.activeElement?.closest(".dock")?.querySelector("[data-ask]");
      const under = document.activeElement;
      if (!asks) coverOf(tile?.contains(under) ? under : tile)?.focus({ preventScroll: true });
    }
  };
  return [panel, show];
}
