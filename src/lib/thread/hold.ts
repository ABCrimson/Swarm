// Keeps a line where it is on screen while what stands around it grows or
// shrinks. A transcript is `column-reverse`: at its end it is held by its last
// line, so whatever opens there grows upward and takes the line that was
// pressed away from under the pointer.

/** Frames without a transition after which nothing moves any more: the first may come before the change does. */
const REST_FRAMES = 3;
/** What a reader does to a transcript, after which its place is theirs again. */
const READS_ON = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

/** The hold of each transcript: a second press takes over from the first. */
const holds = new WeakMap<Element, AbortController>();

const moves = (sheet: Element): boolean =>
  sheet.getAnimations({ subtree: true }).some((animation) => animation instanceof CSSTransition);

/** Call it in the press, before the change. It ends by itself when the change has come to rest. */
export function holdLine(line: HTMLElement): void {
  const scroller = line.closest<HTMLElement>('[role="log"]');
  const sheet = scroller?.firstElementChild;
  // jsdom lays nothing out and has no transitions.
  if (!scroller || !sheet || typeof sheet.getAnimations !== "function") return;
  holds.get(scroller)?.abort();
  const hold = new AbortController();
  holds.set(scroller, hold);
  const { signal } = hold;
  const { top } = line.getBoundingClientRect();
  const keep = (): void => {
    if (!line.isConnected || line.getClientRects().length === 0) hold.abort();
    // A thread that is shorter than its tile begins at the top, and nothing takes its lines away.
    else if (scroller.scrollHeight > scroller.clientHeight) {
      const by = line.getBoundingClientRect().top - top;
      if (Math.abs(by) >= 0.5) scroller.scrollTop += by;
    }
  };
  let rested = 0;
  // In every frame before it is painted, at the height the transition has by then.
  const watch = (): void => {
    if (signal.aborted) return;
    keep();
    rested = moves(sheet) ? 0 : rested + 1;
    if (rested < REST_FRAMES) requestAnimationFrame(watch);
    else hold.abort();
  };
  requestAnimationFrame(watch);
  for (const type of READS_ON) {
    scroller.addEventListener(type, () => hold.abort(), { signal, passive: true });
  }
}
