import { type RefObject, useEffect, useRef, useState } from "react";

/** Two lines of the command well, which `showMore` leaves on screen. */
const KEPT_PX = 42;

/**
 * The scroll hold on Allow. `shown` is true once both 1 px corners of `end`
 * (laid over the content's last pixel row: a zero-height row on a fractional
 * clip edge never intersects) have been on screen at once, unbroken for
 * `dwell` ms, since the last `revision`. An IntersectionObserver with no root
 * judges it, so every clip counts: the well's, the tile's and the window's.
 * It stays true when scrolled back. No observer runs while the content is not
 * `whole` (a cut list's end is not the value's) or without
 * IntersectionObserver, so the hold stays on. `known` is true while the
 * content is not whole, without IntersectionObserver, or once the current
 * content's first observation has arrived; until then the hold's sentence
 * waits, so that content that fits never flashes it. `atEnd` is true while the
 * last observation has both corners on screen, the dwell still running: there
 * is nothing left to scroll to. `showMore` is what a press on a held Allow
 * does: it scrolls the well on by what it shows less `KEPT_PX`, so that a
 * line cut at the foot of one stop is whole at the next, and starts the dwell
 * again.
 */
export function useShownToEnd(
  wellRef: RefObject<HTMLElement | null>,
  {
    revision,
    whole,
    dwell,
  }: {
    /** Changes when the content grows or is another request: `shown` is false in that same render. */
    readonly revision: number;
    /** False while anything is missing or shown cut. What this `revision` already showed stays shown. */
    readonly whole: boolean;
    /** In ms. */
    readonly dwell: number;
  },
): {
  readonly shown: boolean;
  readonly known: boolean;
  readonly atEnd: boolean;
  /** The well's last child, which holds the two corners. */
  readonly end: RefObject<HTMLDivElement | null>;
  readonly showMore: () => void;
} {
  const end = useRef<HTMLDivElement>(null);
  const [shownAt, setShownAt] = useState<number | null>(null);
  // The revision of the last observation, so a growth waits for its own.
  const [observedAt, setObservedAt] = useState<number | null>(null);
  const [onScreenNow, setOnScreenNow] = useState(false);
  const [round, setRound] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` starts the dwell again
  useEffect(() => {
    const edge = end.current;
    if (!whole || edge === null || typeof IntersectionObserver !== "function") return;
    const corners = [...edge.children];
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Each corner's latest entry: the row counts as seen only while both are on screen at once.
    const onScreen = new Map<Element, boolean>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) onScreen.set(entry.target, entry.isIntersecting);
      if (onScreen.size < corners.length) return;
      const both = [...onScreen.values()].every(Boolean);
      setObservedAt(revision);
      setOnScreenNow(both);
      clearTimeout(timer);
      if (!both) return;
      const show = (): void => {
        setShownAt(revision);
        observer.disconnect();
      };
      if (dwell === 0) show();
      else timer = setTimeout(show, dwell);
    });
    for (const corner of corners) observer.observe(corner);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [revision, whole, dwell, round]);
  return {
    shown: shownAt === revision,
    atEnd: onScreenNow && observedAt === revision,
    known: !whole || observedAt === revision || typeof IntersectionObserver !== "function",
    end,
    showMore: () => {
      const { current } = wellRef;
      if (current !== null) {
        current.scrollTop += Math.max(1, current.clientHeight - KEPT_PX);
      }
      setRound((n) => n + 1);
    },
  };
}
