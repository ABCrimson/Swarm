import { useStore } from "jotai";
import { useEffect, useRef, useState } from "react";
import { commandPaletteOpenAtom } from "#store/ui";

/**
 * How long a newly shown call answers nothing. A new call's buttons can land
 * where the pointer and the keyboard already are: the webview prompt puts the
 * next call in the answered one's place, and the agent transcript, pinned to
 * its end, puts a new permission row where the last one's buttons were.
 * Without this, a double click, a key repeat or a click aimed at what was
 * there before would answer a call nobody has read.
 * Browser permission prompts arm their buttons after a delay for the same
 * reason.
 */
const ARMING_DELAY_MS = 500;

/**
 * Whether the shown call has been on screen for `ARMING_DELAY_MS`. False at
 * mount, and the row is keyed by the call, so every new call starts unarmed.
 * The delay counts from the frame after the first one that paints the call
 * (two animation frames), not from the commit, so a long task between the
 * commit and the paint, or a slow layout of a long call, takes nothing off
 * the time the call is on screen and unanswerable. It fails closed: a frame
 * or a timer that never comes (a hidden document runs no frames) arms
 * nothing, and an unmount cancels both. A hidden `<Activity>` (PageHost's
 * pages, Tabs' panels) runs the cleanup too, which disarms the call, so it is
 * unarmed again for `ARMING_DELAY_MS` each time its page is shown. The same
 * restart runs when the window regains focus or the document becomes
 * visible: the click that brings an unfocused window forward lands on
 * whatever is under the pointer, so browser permission prompts restart their
 * delay on focus too. Focus moving inside the page is not a window focus
 * event, and a document going hidden leaves the call as it is. It runs too
 * when any `<dialog>` fires `cancel` or `close`, and when the command palette
 * closes: a call that arrives under a modal dialog or the palette arms behind
 * it, and the press that dismisses it (a backdrop click, Escape, a palette
 * item chosen over the buttons) would otherwise reach a button nobody could
 * read. The palette is a Radix dialog, not a `<dialog>`, and fires neither
 * event, so its open atom is watched instead. `cancel` comes before the
 * second click of a double click on the backdrop where the engine has
 * `closedby`; `close` is queued and arrives up to a frame later, so a press
 * between a `close()` call (a dialog's own button, or the backdrop fallback
 * where `closedby` is missing) and that event is not covered. A button that
 * has focus when a restart disables it loses focus to the page, and it does
 * not come back on arming; Tab continues from the button's place.
 *
 * `armed` draws the buttons; `armedNow` is the arming at this moment, which
 * an answer and a press read. A restart from outside an input event renders
 * late: modern-cmdk runs a clicked item's command, which closes the palette,
 * in its own animation-frame batch, and in WebKit the buttons stayed drawn
 * enabled for tens of milliseconds after it, long enough for a second click
 * to answer.
 */
export function useArmed(): {
  readonly armed: boolean;
  readonly armedNow: React.RefObject<boolean>;
} {
  const store = useStore();
  const [armed, setArmed] = useState(false);
  const armedNow = useRef(false);
  useEffect(() => {
    let frame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = (): void => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      armedNow.current = false;
      setArmed(false);
    };
    const restart = (): void => {
      disarm();
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          timer = setTimeout(() => {
            armedNow.current = true;
            setArmed(true);
          }, ARMING_DELAY_MS);
        });
      });
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") restart();
    };
    restart();
    window.addEventListener("focus", restart);
    document.addEventListener("visibilitychange", onVisibility);
    // A dialog's cancel and close do not bubble, so they are captured.
    document.addEventListener("cancel", restart, true);
    document.addEventListener("close", restart, true);
    const unsubscribePalette = store.sub(commandPaletteOpenAtom, () => {
      if (!store.get(commandPaletteOpenAtom)) restart();
    });
    return () => {
      window.removeEventListener("focus", restart);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("cancel", restart, true);
      document.removeEventListener("close", restart, true);
      unsubscribePalette();
      disarm();
    };
  }, [store]);
  return { armed, armedNow };
}
