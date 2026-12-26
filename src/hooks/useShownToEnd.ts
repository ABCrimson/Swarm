import { type RefObject, useEffect, useRef, useState } from "react";

/** Whether a person can see the point: with the page zoomed in, or behind a keyboard on it, part of the window is out of sight. */
function inSight(x: number, y: number): boolean {
  const view = window.visualViewport;
  if (!view) return true;
  const { offsetLeft, offsetTop, width, height } = view;
  return x >= offsetLeft && x <= offsetLeft + width && y >= offsetTop && y <= offsetTop + height;
}

/**
 * Whether `row` is on the glass: at both its ends and in its middle, along its
 * first and its last pixels, a pointer would hit something of `well` there. So
 * nothing lies over it, whatever it is: a button, a toast, a menu, a dialog.
 */
function onGlass(well: Element, row: Element): boolean {
  const { left, right, top, bottom, width, height } = row.getBoundingClientRect();
  const [aside, down] = [Math.min(1, width / 2), Math.min(1, height / 2)];
  return [left + aside, left + width / 2, right - aside].every((x) =>
    [top + down, bottom - down].every(
      (y) => inSight(x, y) && well.contains(document.elementFromPoint(x, y)),
    ),
  );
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
 * can lie under something else: the dwell counts only while `onGlass` agrees,
 * which is asked in every frame and once more when it is over. `shown` is then
 * true only for as long as the end is still there: scrolled away or covered, it
 * takes the whole dwell again. `readable` asks at this very moment, for a press.
 *
 * No observer runs while the content is not `whole` (a cut list's end is not
 * the value's) or without IntersectionObserver, so the hold stays on. `known`
 * is true while the content is not whole, without IntersectionObserver, or once
 * the current content's first observation has arrived; until then the hold's
 * sentence waits, so that content that fits never flashes it. `at` says where
 * the end is by the last observation: away, on the glass, or on screen and
 * covered. `again` starts the dwell again.
 */
export function useShownToEnd(
  wellRef: RefObject<HTMLElement | null>,
  {
    revision,
    whole,
    dwell,
    live = false,
  }: {
    /** Changes when the content grows or is another request: `shown` is false in that same render. */
    readonly revision: number;
    /** False while anything is missing or shown cut. What this `revision` already showed stays shown. */
    readonly whole: boolean;
    /** In ms. */
    readonly dwell: number;
    readonly live?: boolean;
  },
): {
  readonly shown: boolean;
  readonly known: boolean;
  readonly at: "away" | "covered" | "glass";
  /** The well's last child, over the last line of the content or its last pixel row. It holds the two corners. */
  readonly end: RefObject<HTMLDivElement | null>;
  readonly readable: () => boolean;
  readonly again: () => void;
} {
  const end = useRef<HTMLDivElement>(null);
  const [shownAt, setShownAt] = useState<number | null>(null);
  // The revision of the last observation, so a growth waits for its own.
  const [observedAt, setObservedAt] = useState<number | null>(null);
  const [place, setPlace] = useState<"away" | "covered" | "glass">("away");
  const [round, setRound] = useState(0);
  const readable = (): boolean => {
    const [well, row] = [wellRef.current, end.current];
    return well !== null && row !== null && onGlass(well, row);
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
    /** Whether the last look found the end on the glass; null before the first. */
    let seen: boolean | null = null;
    // Each corner's latest entry: the row counts as seen only while both are on screen at once.
    const onScreen = new Map<Element, boolean>();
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
      if (live && !onGlass(well, edge)) {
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
      const now = !live || onGlass(well, edge);
      if (now !== seen) {
        seen = now;
        setPlace(now ? "glass" : "covered");
        clearTimeout(timer);
        if (!now) setShownAt(null);
        if (now && dwell > 0) timer = setTimeout(show, dwell);
        else if (now) show();
      }
      if (watching && live) frame = requestAnimationFrame(look);
    };
    for (const corner of corners) observer.observe(corner);
    return () => {
      stop();
      observer.disconnect();
    };
  }, [wellRef, revision, whole, dwell, live, round]);
  return {
    shown: shownAt === revision,
    at: observedAt === revision ? place : "away",
    known: !whole || observedAt === revision || typeof IntersectionObserver !== "function",
    end,
    readable,
    again: () => {
      setShownAt(null);
      setRound((n) => n + 1);
    },
  };
}
