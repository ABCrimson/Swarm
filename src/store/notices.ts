// The one line that says what a press in the threads' frame did, or why it did
// nothing. A newer one takes its place. While it stands, it can be undone.

import { create } from "zustand";

/** How long a notice stands while nobody is at it. */
export const NOTICE_MS = 5000;

export interface Notice {
  /** Another one is another notice, also in the same words. */
  readonly id: number;
  /** Safe to draw: what came from outside is spelled already. */
  readonly text: string;
  readonly undo: (() => void) | null;
}

interface Notices {
  readonly notice: Notice | null;
  readonly say: (text: string, undo?: () => void) => void;
  /** While the pointer or the focus is on it, it stands. */
  readonly hold: (held: boolean) => void;
  readonly dismiss: () => void;
}

let timer: ReturnType<typeof setTimeout> | undefined;
let last = 0;

export const useNotices = create<Notices>()((set) => {
  const dismiss = (): void => {
    clearTimeout(timer);
    set({ notice: null });
  };
  const start = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      // One that came up under a pointer that was there already: no event says so.
      if (document.querySelector(".notice:is(:hover, :focus-within)") === null) dismiss();
      else start();
    }, NOTICE_MS);
  };
  return {
    notice: null,
    say(text, undo) {
      last += 1;
      set({ notice: { id: last, text, undo: undo ?? null } });
      start();
    },
    hold(held) {
      if (held) clearTimeout(timer);
      else start();
    },
    dismiss,
  };
});

/** Takes back what the notice on screen says was done, once. False when there is nothing to take back. */
export function undoLast(): boolean {
  const { notice, dismiss } = useNotices.getState();
  if (notice?.undo == null) return false;
  dismiss();
  notice.undo();
  return true;
}
