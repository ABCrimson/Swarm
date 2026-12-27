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
export const ARMING_DELAY_MS = 500;

/** How far the block may slide before it has to be found, and read, again. */
const MOVED_PX = 2;

/** A block's edges. One that grows with its corner in place still moves the buttons in it. */
const EDGES = ["top", "right", "bottom", "left"] as const;

/** What a press is made of. */
const PRESSES = ["pointerdown", "keydown", "click"] as const;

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
 * when any `<dialog>` fires `cancel` or `close`, when a popover begins to
 * close (its `beforetoggle`), and when the command palette closes: a call that
 * arrives under a modal dialog, a menu or the palette arms behind it, and the
 * press that dismisses it (a backdrop click, Escape, an entry chosen over the
 * buttons) would otherwise reach a button nobody could read. The palette is a
 * Radix dialog, not a `<dialog>`, and fires none of these, so its open atom is
 * watched instead. `cancel` comes before the second click of a double click on
 * the backdrop where the engine has `closedby`; `close` is queued and arrives
 * up to a frame later, so a press between a `close()` call (a dialog's own
 * button, or the backdrop fallback where `closedby` is missing) and that event
 * is not covered. A button that has focus when a restart disables it loses
 * focus to the page, and it does not come back on arming; Tab continues from
 * the button's place.
 *
 * `armed` draws the buttons; `armedNow` is the arming at this moment, which
 * an answer and a press read. A restart from outside an input event renders
 * late: modern-cmdk runs a clicked item's command, which closes the palette,
 * in its own animation-frame batch, and in WebKit the buttons stayed drawn
 * enabled for tens of milliseconds after it, long enough for a second click
 * to answer.
 *
 * `round` counts the restarts. A press lasts: the buttons can restart and arm
 * again between its beginning and its end, and what armed them the second time
 * is not what it was aimed at. Whoever answers at the end of a press compares
 * the round with the one it began in.
 *
 * With `moving`, the block that holds the buttons, the same restart runs when
 * an edge of the block is more than `MOVED_PX` from where the last restart
 * found it: text that grows above it or in it, a fold or a page that scrolls
 * puts other words, or another button, under the pointer. Its place is read in every frame, and
 * once more before a press or a key reaches anything, because a block moved
 * since the last frame has not been seen where it is.
 */
export function useArmed(moving?: React.RefObject<Element | null>): {
  readonly armed: boolean;
  readonly armedNow: React.RefObject<boolean>;
  readonly round: React.RefObject<number>;
} {
  const store = useStore();
  const [armed, setArmed] = useState(false);
  const armedNow = useRef(false);
  const round = useRef(0);
  useEffect(() => {
    let frame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watch: number | undefined;
    let found: DOMRect | undefined;
    const disarm = (): void => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      armedNow.current = false;
      round.current += 1;
      setArmed(false);
    };
    const restart = (): void => {
      disarm();
      found = moving?.current?.getBoundingClientRect();
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          timer = setTimeout(() => {
            armedNow.current = true;
            setArmed(true);
          }, ARMING_DELAY_MS);
        });
      });
    };
    const look = (): void => {
      const box = moving?.current?.getBoundingClientRect();
      if (box === undefined) return;
      const last = found;
      if (last === undefined || EDGES.some((edge) => Math.abs(box[edge] - last[edge]) > MOVED_PX)) {
        restart();
      }
    };
    const everyFrame = (): void => {
      look();
      watch = requestAnimationFrame(everyFrame);
    };
    const onToggle = ({ newState }: ToggleEvent): void => {
      if (newState === "closed") restart();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") restart();
    };
    restart();
    if (moving !== undefined) {
      watch = requestAnimationFrame(everyFrame);
      // First on the way down, before any handler of the block's own.
      for (const type of PRESSES) window.addEventListener(type, look, true);
    }
    window.addEventListener("focus", restart);
    document.addEventListener("visibilitychange", onVisibility);
    // None of the three bubbles, so they are captured.
    document.addEventListener("cancel", restart, true);
    document.addEventListener("close", restart, true);
    document.addEventListener("beforetoggle", onToggle, true);
    const unsubscribePalette = store.sub(commandPaletteOpenAtom, () => {
      if (!store.get(commandPaletteOpenAtom)) restart();
    });
    return () => {
      if (watch !== undefined) cancelAnimationFrame(watch);
      for (const type of PRESSES) window.removeEventListener(type, look, true);
      window.removeEventListener("focus", restart);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("cancel", restart, true);
      document.removeEventListener("close", restart, true);
      document.removeEventListener("beforetoggle", onToggle, true);
      unsubscribePalette();
      disarm();
    };
  }, [store, moving]);
  return { armed, armedNow, round };
}
