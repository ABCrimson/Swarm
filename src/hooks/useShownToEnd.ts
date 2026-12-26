import { type RefObject, useEffect, useRef, useState } from "react";

/** Whether a person can see the point: with the page zoomed in, or behind a keyboard on it, part of the window is out of sight. */
function inSight(x: number, y: number): boolean {
  const view = window.visualViewport;
  if (!view) return true;
  const { offsetLeft, offsetTop, width, height } = view;
  return x >= offsetLeft && x <= offsetLeft + width && y >= offsetTop && y <= offsetTop + height;
}

/**
 * Where a row is that is on screen by its geometry. `glass`: at both its ends
 * and in its middle, along its first and its last pixels, a pointer would hit
 * something of `well` there, and so it would in the middle of every row above it
 * that stands whole in the view. `covered`: something lies over one of them,
 * whatever it is, a button, a toast, a menu or a dialog, or a part of the text
 * is wider than the well. `zoomed`: the page is
 * zoomed in so far that no whole row is in sight at once.
 */
type Seen = "covered" | "zoomed" | "glass";

/** What an engine rounds. */
const SLACK_PX = 0.5;

/** The middle of every row that stands whole between `from` and `to`, counted up from `last`. */
function middles(last: DOMRect, from: number, to: number): number[] {
  const { top, bottom, height } = last;
  if (height <= 0) return [];
  const lowest = Math.max(0, Math.ceil((bottom - to - SLACK_PX) / height));
  const highest = Math.floor((top - from + SLACK_PX) / height);
  return Array.from(
    { length: Math.max(0, highest - lowest + 1) },
    (_, row) => bottom - (lowest + row + 0.5) * height,
  );
}

/** Asks for the rows over `last`: with `ends` for the last one, along its first and last pixels, and for all that are whole in the view. */
function seenAt(well: Element, last: Element, around: Element | null, ends = true): Seen {
  const row = last.getBoundingClientRect();
  const { left, right, top, bottom, width, height } = row;
  const view = window.visualViewport;
  if (view && view.width < width) return "zoomed";
  // A letter that no line is wide enough for stands past the edge of the well.
  if (well.scrollWidth > well.clientWidth + 1) return "covered";
  const aside = Math.min(1, width / 2);
  const down = Math.min(1, height / 2);
  const isClear = (y: number): boolean =>
    [left + aside, left + width / 2, right - aside].every(
      (x) => inSight(x, y) && well.contains(document.elementFromPoint(x, y)),
    );
  if (ends && ![top + down, bottom - down].every(isClear)) return "covered";
  // Nobody reads a row that is scrolled away, or cut at the edge of the view.
  const [inner, outer] = [well.getBoundingClientRect(), around?.getBoundingClientRect()];
  const from = Math.max(inner.top, outer?.top ?? 0, ends ? (view?.offsetTop ?? 0) : 0);
  const to = Math.min(inner.bottom, outer?.bottom ?? inner.bottom);
  return middles(row, from, to).every(isClear) ? "glass" : "covered";
}

/**
 * The scroll hold on Allow. `shown` is true once both 1 px corners of `end`,
 * which lie in the content's last pixel row (a zero-height row on a fractional
 * clip edge never intersects), have been on screen at once, unbroken for
 * `dwell` ms, since the last `revision`. An IntersectionObserver with no root
 * judges it, so every clip counts: the well's, that of whatever scrolls around
 * it, and the window's. It stays true from then on, and the watch ends.
 *
 * With `live` geometry is not enough, because what is on screen by its place
 * can lie under something else: the dwell counts only while `seenAt` agrees,
 * which is asked in every frame and once more when it is over. `shown` is then
 * true only for as long as the end is still there: scrolled away or covered, it
 * takes the whole dwell again. `readable` asks at this very moment, for a press,
 * and `inView` asks for the rows that are in the view, wherever the end is.
 *
 * No observer runs while the content is not `whole` (a cut list's end is not
 * the value's) or without IntersectionObserver, so the hold stays on. `known`
 * is true while the content is not whole, without IntersectionObserver, or once
 * the current content's first observation has arrived; until then the hold's
 * sentence waits, so that content that fits never flashes it. `at` says where
 * the end is by the last observation: away, on the glass, or on screen and
 * not to be read there. `again` starts the dwell again.
 */
export function useShownToEnd(
  wellRef: RefObject<HTMLElement | null>,
  {
    revision,
    whole,
    dwell,
    live = false,
    aroundRef,
  }: {
    /** Changes when the content grows or is another request: `shown` is false in that same render. */
    readonly revision: number;
    /** False while anything is missing or shown cut. What this `revision` already showed stays shown. */
    readonly whole: boolean;
    /** In ms. */
    readonly dwell: number;
    readonly live?: boolean;
    /** What the well stands in, where that scrolls too. */
    readonly aroundRef?: RefObject<HTMLElement | null>;
  },
): {
  readonly shown: boolean;
  readonly known: boolean;
  readonly at: "away" | Seen;
  /** The well's last child, over the last line of the content or its last pixel row. It holds the two corners. */
  readonly end: RefObject<HTMLDivElement | null>;
  readonly readable: () => boolean;
  readonly inView: () => Seen;
  readonly again: () => void;
} {
  const end = useRef<HTMLDivElement>(null);
  const [shownAt, setShownAt] = useState<number | null>(null);
  // The revision of the last observation, so a growth waits for its own.
  const [observedAt, setObservedAt] = useState<number | null>(null);
  const [place, setPlace] = useState<"away" | Seen>("away");
  const [round, setRound] = useState(0);
  const ask = (ends: boolean): Seen => {
    const [well, row] = [wellRef.current, end.current];
    if (well === null || row === null) return "covered";
    return seenAt(well, row, aroundRef?.current ?? null, ends);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` starts the dwell again
  useEffect(() => {
    const [well, edge] = [wellRef.current, end.current];
    if (!whole || well === null || edge === null || typeof IntersectionObserver !== "function") {
      return;
    }
    const corners = [...edge.children];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    /** Whether both corners are on screen. */
    let watching = false;
    /** Where the last look found the end; null before the first. */
    let seen: Seen | null = null;
    // Each corner's latest entry: the row counts as seen only while both are on screen at once.
    const onScreen = new Map<Element, boolean>();
    const find = (): Seen => (live ? seenAt(well, edge, aroundRef?.current ?? null) : "glass");
    const stop = (): void => {
      clearTimeout(timer);
      if (frame !== undefined) cancelAnimationFrame(frame);
      watching = false;
      seen = null;
    };
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) onScreen.set(entry.target, entry.isIntersecting);
      if (onScreen.size < corners.length) return;
      setObservedAt(revision);
      if ([...onScreen.values()].every(Boolean)) {
        if (watching) return;
        watching = true;
        look();
        return;
      }
      stop();
      setPlace("away");
      if (live) setShownAt(null);
    });
    const show = (): void => {
      if (live && find() !== "glass") {
        // What came over it since the last frame: the next one begins again.
        seen = null;
        return;
      }
      setShownAt(revision);
      if (live) return;
      stop();
      observer.disconnect();
    };
    const look = (): void => {
      const now = find();
      if (now !== seen) {
        seen = now;
        setPlace(now);
        clearTimeout(timer);
        if (now !== "glass") setShownAt(null);
        else if (dwell > 0) timer = setTimeout(show, dwell);
        else show();
      }
      if (watching && live) frame = requestAnimationFrame(look);
    };
    for (const corner of corners) observer.observe(corner);
    return () => {
      stop();
      observer.disconnect();
    };
  }, [wellRef, aroundRef, revision, whole, dwell, live, round]);
  return {
    shown: shownAt === revision,
    at: observedAt === revision ? place : "away",
    known: !whole || observedAt === revision || typeof IntersectionObserver !== "function",
    end,
    readable: () => ask(true) === "glass",
    inView: () => ask(false),
    again: () => {
      setShownAt(null);
      setRound((n) => n + 1);
    },
  };
}
