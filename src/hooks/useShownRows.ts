import { type RefObject, useEffect, useRef, useState } from "react";
import { fitsWell, isClearAt, isWhole, viewOf } from "#hooks/useShownToEnd";
import type { Edges } from "#lib/thread/read-on";

/** What a clock rounds: a press that a timer of the same length let through may be read as a moment earlier. */
const ROUNDED_MS = 2;

/** What is known of one line: of how many rows it is drawn, and which of them were shown. */
interface Line {
  readonly rows: number;
  readonly shown: Set<number>;
}

const isShown = (line: Line | undefined): boolean =>
  line !== undefined && line.shown.size >= line.rows;

const rowsOf = ({ rows }: Line): number[] => Array.from({ length: rows }, (_, row) => row);

/** A row of a line that is drawn anew is another row. */
const nameOf = (index: number, row: number, rows: number): string => `${index}:${row}/${rows}`;

/**
 * Which rows of the text in `wellRef` a person had before them: a row is shown
 * once it stood whole on the glass (useShownToEnd.ts) for `dwell` ms without a
 * break, and stays shown. The well's `.exact-block`s hold the lines, one
 * element each, and `endRef`, or else the well's last child, lies over the last
 * row and is as high as one. A line whose rows are drawn anew, in a window of
 * another width, keeps what was shown of it only when that was all of it.
 *
 * It asks in every frame until every row was shown, and only for the lines in
 * the view, but where it counts rows for all of them once the last row is on the
 * glass. A text without a layout has no rows, and then nothing was passed.
 */
export function useShownRows(
  wellRef: RefObject<HTMLElement | null>,
  {
    count,
    whole,
    dwell,
    aroundRef,
    endRef,
    fades = false,
    revision = 0,
    cut,
    unit = "line",
  }: {
    /** How many lines there are. */
    readonly count: number;
    /** False while any of the text is missing. */
    readonly whole: boolean;
    /** In ms. */
    readonly dwell: number;
    /** What the well stands in, where that scrolls too. */
    readonly aroundRef: RefObject<HTMLElement | null>;
    readonly endRef?: RefObject<HTMLElement | null>;
    /** The upper edge of `aroundRef` fades out, as far as its scroll padding: a row under that is not shown. */
    readonly fades?: boolean;
    /** Changes when the text is another one, of which nothing was shown yet. */
    readonly revision?: number;
    /** Which lines are drawn cut: nothing is learned of one until all of it is drawn, and what was shown of it before stays shown. */
    readonly cut?: ReadonlySet<number>;
    /** What `passed` counts: the lines of the text, or the rows they are drawn in, for a text whose lines are whole paragraphs. */
    readonly unit?: "line" | "row";
  },
): {
  /** How many lines, or rows, were scrolled past: neither shown nor on the glass when the last row last was. */
  readonly passed: number;
  /** Where the first row stands that was not shown yet; null when there is none. */
  readonly next: () => Edges | null;
  /** Looks at once: what a press has just scrolled to counts from that press. */
  readonly look: () => void;
} {
  const [passed, setPassed] = useState(0);
  const linesRef = useRef(new Map<number, Line>());
  /** Since when each row that is on the glass has been there, by its line and its place in it. */
  const sinceRef = useRef(new Map<string, number>());

  /** The `revision` that `linesRef` speaks of. */
  const readRef = useRef(revision);

  const rowHeight = (): number =>
    (endRef?.current ?? wellRef.current?.lastElementChild)?.getBoundingClientRect().height ?? 0;
  const blocks = (): Element[] => [...(wellRef.current?.querySelectorAll(".exact-block") ?? [])];
  /** The line as it is drawn now. */
  const lineAt = (index: number, box: DOMRect, height: number): Line => {
    const rows = Math.max(1, Math.round(box.height / height));
    const known = linesRef.current.get(index);
    if (known !== undefined && known.rows === rows) return known;
    const line = { rows, shown: new Set<number>() };
    if (isShown(known)) for (const row of rowsOf(line)) line.shown.add(row);
    linesRef.current.set(index, line);
    return line;
  };

  const look = (): void => {
    const [well, height] = [wellRef.current, rowHeight()];
    if (!whole || well === null || height <= 0) return;
    const [now, before, since] = [performance.now(), sinceRef.current, new Map<string, number>()];
    sinceRef.current = since;
    if (!fitsWell(well)) return;
    const view = viewOf(well, aroundRef.current, fades);
    let first = 0;
    for (const block of blocks()) {
      const edges = block.getBoundingClientRect();
      if (edges.bottom > view.top && edges.top < view.bottom) {
        for (const [at, element] of [...block.children].entries()) {
          const box = element.getBoundingClientRect();
          if (box.bottom <= view.top) continue;
          if (box.top >= view.bottom) break;
          const index = first + at;
          if (cut?.has(index)) continue;
          const line = lineAt(index, box, height);
          const high = box.height / line.rows;
          // A line of thousands of rows is asked for no row above the view.
          const from = Math.max(0, Math.floor((view.top - box.top) / high));
          for (let row = from; row < line.rows; row++) {
            const top = box.top + row * high;
            if (top >= view.bottom) break;
            const edge = { top, bottom: top + high };
            if (!isWhole(edge, view) || !isClearAt(well, box, edge)) continue;
            const name = nameOf(index, row, line.rows);
            const start = before.get(name) ?? now;
            since.set(name, start);
            if (now - start >= dwell - ROUNDED_MS) line.shown.add(row);
          }
        }
      }
      first += block.children.length;
    }
    const last = linesRef.current.get(count - 1);
    if (last === undefined || !since.has(nameOf(count - 1, last.rows - 1, last.rows))) return;
    if (unit === "row") {
      const drawn = blocks().flatMap((block) => [...block.children]);
      for (const [index, element] of drawn.entries()) {
        if (!cut?.has(index)) lineAt(index, element.getBoundingClientRect(), height);
      }
    }
    /** How many rows of the line were scrolled past; 1 for a line that never came into the view. */
    const passedOf = (index: number): number => {
      const line = linesRef.current.get(index);
      if (line === undefined) return 1;
      return rowsOf(line).filter(
        (row) => !line.shown.has(row) && !since.has(nameOf(index, row, line.rows)),
      ).length;
    };
    const rows = Array.from({ length: count }, (_, index) => passedOf(index));
    setPassed(
      unit === "row" ? rows.reduce((sum, of) => sum + of, 0) : rows.filter((of) => of > 0).length,
    );
  };

  const next = (): Edges | null => {
    look();
    const height = rowHeight();
    if (height <= 0) return null;
    let index = 0;
    for (const block of blocks()) {
      for (const element of block.children) {
        if (!isShown(linesRef.current.get(index))) {
          const box = element.getBoundingClientRect();
          const line = lineAt(index, box, height);
          const row = rowsOf(line).find((at) => !line.shown.has(at)) ?? 0;
          const high = box.height / line.rows;
          return { top: box.top + row * high, bottom: box.top + (row + 1) * high };
        }
        index += 1;
      }
    }
    return null;
  };

  const lookRef = useRef(look);
  useEffect(() => {
    lookRef.current = look;
  });
  useEffect(() => {
    if (!whole) return;
    if (readRef.current !== revision) {
      readRef.current = revision;
      linesRef.current.clear();
    }
    let frame = requestAnimationFrame(function everyFrame() {
      lookRef.current();
      const lines = linesRef.current;
      if (lines.size >= count && [...lines.values()].every(isShown)) {
        setPassed(0);
        return;
      }
      frame = requestAnimationFrame(everyFrame);
    });
    // No frame runs while the page is hidden, and nobody sees what is on it then.
    const forget = (): void => sinceRef.current.clear();
    document.addEventListener("visibilitychange", forget);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", forget);
      forget();
    };
  }, [whole, count, revision]);

  return { passed, next, look };
}
