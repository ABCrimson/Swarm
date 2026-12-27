// Keeps a line where it is on screen while what stands around it grows or
// shrinks, and brings a line into sight. A transcript is `column-reverse`: at
// its end it is held by its last line, so whatever opens there grows upward and
// takes the line that was pressed away from under the pointer.

import { standsIn } from "#lib/thread/places";

/** Frames without a transition after which nothing moves any more: the first may come before the change does. */
const REST_FRAMES = 3;
/** What a reader does to a transcript, after which its place is theirs again. */
const READS_ON = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
/** A row that is nearer to an edge than this is brought further in: over it stands what it belongs to, under it what it says. */
const CLEAR_ABOVE = 40;
const CLEAR_BELOW = 90;

/** What holds each transcript, or brings it somewhere: a second press takes over from the first. */
const holds = new WeakMap<Element, AbortController>();

const moves = (scroller: Element): boolean =>
  scroller.getAnimations({ subtree: true }).some((animation) => animation instanceof CSSTransition);

/**
 * Takes `scroller` over, and calls `keep` in every frame before it is painted,
 * until it says for some frames that nothing had to move. A reader who scrolls
 * ends it, and so does `keep` by the controller.
 */
function hold(scroller: HTMLElement, keep: (ending: AbortController) => boolean): void {
  holds.get(scroller)?.abort();
  const ending = new AbortController();
  holds.set(scroller, ending);
  const { signal } = ending;
  let rested = 0;
  const watch = (): void => {
    if (signal.aborted) return;
    // Rows that come on screen are laid out then, and are not as high as was guessed.
    rested = keep(ending) || moves(scroller) ? 0 : rested + 1;
    if (rested < REST_FRAMES) requestAnimationFrame(watch);
    else ending.abort();
  };
  requestAnimationFrame(watch);
  for (const type of READS_ON) {
    scroller.addEventListener(type, () => ending.abort(), { signal, passive: true });
  }
}

/** Scrolls by `by`; whether that moved anything. */
function scrolls(scroller: HTMLElement, by: number): boolean {
  if (Math.abs(by) < 0.5) return false;
  const before = scroller.scrollTop;
  scroller.scrollTop += by;
  return Math.abs(scroller.scrollTop - before) >= 0.5;
}

/** The transcript around `line`; null in jsdom, which lays nothing out and has no transitions. */
function transcriptOf(line: Element | null | undefined): HTMLElement | null {
  const scroller = line?.closest<HTMLElement>('[role="log"]');
  return scroller && typeof scroller.getAnimations === "function" ? scroller : null;
}

/**
 * Holds `line` where it is, or brings it to `place`, so far below the
 * scroller's top. Call it in the press, before the change. It ends by itself
 * when the change has come to rest.
 */
export function holdLine(line: HTMLElement, place?: number): void {
  const scroller = transcriptOf(line);
  if (scroller === null) return;
  const top =
    place === undefined
      ? line.getBoundingClientRect().top
      : scroller.getBoundingClientRect().top + place;
  // A thread that is shorter than its tile begins at the top, and nothing takes its lines away.
  const keep = (): boolean =>
    scroller.scrollHeight > scroller.clientHeight &&
    scrolls(scroller, line.getBoundingClientRect().top - top);
  if (place !== undefined) keep();
  hold(scroller, (ending) => {
    if (line.isConnected && line.getClientRects().length > 0) return keep();
    ending.abort();
    return false;
  });
}

const crosses = ({ top, bottom }: DOMRect, view: DOMRect): boolean =>
  bottom > view.top && top < view.bottom;

/** Where `row` begins. In a turn that is not drawn nobody knows it, and the place of that turn's box stands for it. */
function topOf(row: HTMLElement, view: DOMRect): number {
  const box = standsIn(row);
  return crosses(box, view) ? row.getBoundingClientRect().top : box.top;
}

/** Whether the first line of `row` is on screen. */
export function inSight(row: HTMLElement): boolean {
  const view = row.closest('[role="log"]')?.getBoundingClientRect();
  if (view === undefined) return false;
  const top = topOf(row, view);
  return top >= view.top && top < view.bottom;
}

/**
 * The line that is read: the selected one if it is on screen, else the first row
 * of which a part is. A long answer is read long after its first line has left.
 */
function readIn(tile: HTMLElement | null): HTMLElement | null {
  const picked = tile?.querySelector<HTMLElement>("[data-picked]");
  if (picked && inSight(picked)) return picked;
  const log = tile?.querySelector<HTMLElement>('[role="log"]');
  if (!log) return null;
  const view = log.getBoundingClientRect();
  for (const turn of log.querySelectorAll<HTMLElement>(".turn-row")) {
    if (!crosses(turn.getBoundingClientRect(), view)) continue;
    const line = [...turn.querySelectorAll<HTMLElement>("[data-seq], .fold")].find((row) =>
      crosses(row.getBoundingClientRect(), view),
    );
    if (line) return line;
  }
  return null;
}

/** Holds what is read, through a change of what stands around it. */
export function holdReading(tile: HTMLElement | null): void {
  const line = readIn(tile);
  if (line !== null) holdLine(line);
}

/**
 * Brings the row that `find` answers into view, unless it is there already. A
 * turn that was never drawn has only an estimated height, and gets its own when
 * it comes near: so the row is looked up and brought again in every frame until
 * it rests. It takes over from a hold, and a reader who scrolls ends it. It
 * stands `at` px from the top then, or at three tenths of the height.
 */
export function bringTo(find: () => HTMLElement | null, at?: number): void {
  const scroller = transcriptOf(find());
  if (scroller === null) return;
  /** Whether it had to be brought: then it goes all the way, whatever the heights on it turn out to be. */
  let comes = false;
  const place = (): boolean => {
    const row = find();
    if (row === null) return false;
    const view = scroller.getBoundingClientRect();
    const top = topOf(row, view);
    comes ||= top < view.top + CLEAR_ABOVE || top > view.bottom - CLEAR_BELOW;
    if (!comes) return false;
    return scrolls(scroller, top - view.top - (at ?? view.height * 0.3));
  };
  place();
  hold(scroller, place);
}

/** Ends what holds `scroller` or brings it somewhere: a hand scrolls it from outside of it. */
export function letGo(scroller: Element): void {
  holds.get(scroller)?.abort();
}

/** Brings the end of the transcript of `from`'s tile into sight, whatever line was held. */
export function toLatest(from: Element | null): void {
  const scroller = from?.closest("[data-tile]")?.querySelector<HTMLElement>('[role="log"]');
  if (!scroller) return;
  letGo(scroller);
  scroller.scrollTop = 0;
}
