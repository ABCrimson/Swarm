// Where the marks of a thread stand on screen. A mark whose row is in sight is
// level with that row, by measure. What is out of sight has no height to go by:
// a turn that was never drawn answers with an estimate. So those marks stand by
// their order, one after another from the window's edge, and only that edge is
// measured. To ask a row that is not drawn for its place lays out all that is
// drawn with it, so none is asked: the work grows with what is on the screen, and
// not with what the thread has.

import { foldLine, onLines, pressed, type SpineMark } from "#lib/thread/spine";

export interface Place {
  readonly mark: SpineMark;
  /** From the tile's top, in px. */
  readonly y: number;
  /** The row it belongs to, or the line of the closed fold that holds it; null out of sight. */
  readonly row: HTMLElement | null;
}

export interface Spread {
  /** In the order of the transcript, and so from top to bottom. */
  readonly places: readonly Place[];
  /** The edges of the transcript in the tile. */
  readonly top: number;
  readonly bottom: number;
  /** The tile's own height. */
  readonly height: number;
  /** Where an open question begins, or the tile's foot: nothing that floats goes below it. */
  readonly floor: number;
}

/** What lies above is pressed in under the header's words: beside them it would pass for an icon. */
const HEAD = 32;
/** What stays free at the tile's foot. */
const FOOT = 10;
/** Between two marks that are out of sight, before they are pressed. */
const APART = 8;
/** Between two lines of a closed fold, or of what is out of sight. */
const LINE = 4;

/** The first of `rows`, which stand one under the other, for which `is` holds; all after it do too. */
function firstOf(rows: readonly HTMLElement[], is: (row: HTMLElement) => boolean): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const row = rows[middle];
    if (row !== undefined && is(row)) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** The box that keeps its place while the turn in it is not drawn: the turn itself would answer with its real height. */
const standsIn = (turn: HTMLElement): DOMRect =>
  (turn.closest(".turn-row") ?? turn).getBoundingClientRect();

export const crosses = ({ top, bottom }: DOMRect, view: DOMRect): boolean =>
  bottom > view.top && top < view.bottom;

/**
 * Where `row` begins. In a turn, or a page of steps, that is not drawn nobody
 * knows it, and the place of that box stands for it. The page with the selected
 * row always is drawn.
 */
export function topOf(row: HTMLElement, view: DOMRect): number {
  for (const box of [row.closest(".turn-row"), row.closest(".steps:not([data-picks])")]) {
    const rect = box?.getBoundingClientRect();
    if (rect !== undefined && !crosses(rect, view)) return rect.top;
  }
  return row.getBoundingClientRect().top;
}

/**
 * What `is` says of what is in `root`, from top to bottom, and nothing of what
 * those hold: a selector would go through every row of every page for that.
 * What a fold holds that is closing is on its way out.
 */
function* outermost(
  root: Element,
  is: (one: HTMLElement) => boolean,
): Generator<HTMLElement, void> {
  for (const one of root.children) {
    if (!(one instanceof HTMLElement)) continue;
    if (is(one)) yield one;
    else if (!one.matches(".body:not([data-open])")) yield* outermost(one, is);
  }
}

/** What `turn` is made of: pages of steps, the rows that stand in none, and the lines of its folds. */
interface Parts {
  readonly pages: readonly HTMLElement[];
  /** The rows and the lines, from top to bottom. */
  readonly loose: readonly HTMLElement[];
}
function partsOf(turn: HTMLElement): Parts {
  const { pages = [], loose = [] } = Object.groupBy(
    outermost(turn, (one) => one.matches(".steps, .fold, [data-seq]")),
    ({ classList }) => (classList.contains("steps") ? "pages" : "loose"),
  );
  return { pages, loose };
}

/** Which of `pages` lie over `view`, which in it, and which under it. */
function pagesAround(
  pages: readonly HTMLElement[],
  view: DOMRect,
): Record<"over" | "near" | "under", readonly HTMLElement[]> {
  const from = firstOf(pages, (page) => page.getBoundingClientRect().bottom > view.top);
  const to = firstOf(pages, (page) => page.getBoundingClientRect().top >= view.bottom);
  return { over: pages.slice(0, from), near: pages.slice(from, to), under: pages.slice(to) };
}

const rowsOf = (page: HTMLElement): Iterable<HTMLElement> =>
  page.querySelectorAll<HTMLElement>("[data-seq]");

/** The rows of `turn` that may be in `view`, and the lines of its folds. */
export function rowsNear(turn: HTMLElement, view: DOMRect): readonly HTMLElement[] {
  const { pages, loose } = partsOf(turn);
  return [...loose, ...pagesAround(pages, view).near.flatMap((page) => [...rowsOf(page)])];
}

/**
 * The middle of a row's first line, on which its mark is drawn (`--level`,
 * spine.css). `levels`: of each kind of row, once one of them was asked.
 */
function levelOf(row: HTMLElement, levels: Map<string, number>): number {
  const { top, height } = row.getBoundingClientRect();
  const { className } = row;
  const level =
    levels.get(className) ?? Number.parseFloat(getComputedStyle(row).getPropertyValue("--level"));
  levels.set(className, level);
  return top + (Number.isNaN(level) ? height / 2 : level);
}

/** The first and the last event of a page of steps. */
function endsOf({ dataset: { from, to } }: HTMLElement): readonly [number, number] {
  return [Number(from), Number(to)];
}

/** The row of an event (`rowAt`); the line of the fold while that is closed; null without its turn on the page. */
export function rowIn(
  tile: HTMLElement,
  { turn, seq }: { readonly turn: string; readonly seq: number },
): HTMLElement | null {
  const article = tile.querySelector<HTMLElement>(`.turn[data-turn="${CSS.escape(turn)}"]`);
  const row = article?.querySelector<HTMLElement>(`[data-seq="${seq}"]`);
  if (row && row.closest(".body:not([data-open])") === null) return row;
  return article?.querySelector<HTMLElement>(":scope > .fold") ?? article;
}

/** The heights of the marks of one turn that is in sight; of one in a page of steps that is not, only on which side. */
function placesOf(
  turn: HTMLElement,
  marks: readonly SpineMark[],
  frame: number,
  view: DOMRect,
  levels: Map<string, number>,
): readonly Place[] {
  const { pages, loose } = partsOf(turn);
  const { over, near, under } = pagesAround(pages, view);
  const rows = new Map<string | undefined, HTMLElement>();
  for (const row of [...loose, ...near.flatMap((page) => [...rowsOf(page)])]) {
    rows.set(row.dataset["seq"], row);
  }
  const out = [
    ...over.map((page) => ({ ends: endsOf(page), y: Number.NEGATIVE_INFINITY })),
    ...under.map((page) => ({ ends: endsOf(page), y: Number.POSITIVE_INFINITY })),
  ];
  // Both are in the order of the transcript.
  let next = 0;
  const away = marks.map(({ seq }) => {
    while ((out[next]?.ends[1] ?? seq) < seq) next += 1;
    const page = out[next];
    // What stands between two pages is neither's: a call that waits, which the fold does not hold.
    return page !== undefined && page.ends[0] <= seq ? page.y : null;
  });
  const fold = turn.querySelector<HTMLElement>(":scope > .fold");
  const packed = marks.filter(({ seq }, index) => away[index] === null && !rows.has(`${seq}`));
  const line = fold ?? turn;
  const level = packed.length === 0 ? 0 : levelOf(line, levels) - frame;
  let before = 0;
  return marks.map((mark, index): Place => {
    const y = away[index] ?? null;
    if (y !== null) return { mark, row: null, y };
    const row = rows.get(`${mark.seq}`);
    return row === undefined
      ? { mark, row: line, y: level + foldLine(before++, packed.length) * LINE }
      : { mark, row, y: levelOf(row, levels) - frame };
  });
}

/** Every mark of `marks` with its height in `tile`, whose transcript holds a `.turn[data-turn]` for each turn. */
export function placesIn(tile: HTMLElement, marks: readonly SpineMark[]): Spread {
  const { top: frame, height } = tile.getBoundingClientRect();
  const scroller = tile.querySelector<HTMLElement>('[role="log"]');
  if (scroller === null) return { places: [], top: 0, bottom: height, height, floor: height };
  const view = scroller.getBoundingClientRect();
  const top = view.top - frame;
  const bottom = view.bottom - frame;
  const turns = [...outermost(scroller, (one) => one.matches(".turn[data-turn]"))];
  const from = firstOf(turns, (turn) => standsIn(turn).bottom > view.top);
  const to = firstOf(turns, (turn) => standsIn(turn).top >= view.bottom);
  const byTurn = Map.groupBy(marks, ({ turn }) => turn);
  const levels = new Map<string, number>();

  const above: SpineMark[] = [];
  const here: Place[] = [];
  const below: SpineMark[] = [];
  for (const [index, turn] of turns.entries()) {
    const { turn: id = "" } = turn.dataset;
    const own = byTurn.get(id) ?? [];
    if (index < from) above.push(...own);
    else if (index >= to) below.push(...own);
    else {
      for (const place of placesOf(turn, own, frame, view, levels)) {
        if (place.y < top) above.push(place.mark);
        else if (place.y > bottom) below.push(place.mark);
        else here.push(place);
      }
    }
  }
  const out = (all: readonly SpineMark[], room: number, y: (by: number) => number): Place[] =>
    all.map((mark, index) => {
      const by = pressed((index + 1) * APART, room, all.length * APART);
      return { mark, y: y(by), row: null };
    });
  const over = out(above.toReversed(), Math.max(8, top - HEAD), (by) => top - by).reverse();
  const under = out(below, Math.max(8, height - bottom - FOOT), (by) => bottom + by);
  const asks = tile.querySelector("[data-ask]")?.getBoundingClientRect().top;
  const floor = asks === undefined ? height : asks - frame;
  return { places: [...over, ...here, ...under], top, bottom, height, floor };
}

/**
 * Those of `places` that are drawn, at the height of their lines: where a closed
 * fold or an edge has several on one line, the one that matters most.
 */
export function drawnOf(places: readonly Place[]): readonly Place[] {
  return [...Map.groupBy(places, ({ row }) => row)].flatMap(([row, own]) => {
    const lines = onLines(own, ({ y }) => (row === null ? Math.round(y / LINE) * LINE : y));
    return [...lines].map(([y, place]) => ({ ...place, y }));
  });
}

/** The place whose mark is drawn nearest to `y`; null in a thread without a mark. */
export function nearest(places: readonly Place[], y: number): Place | null {
  let best: Place | null = null;
  for (const place of drawnOf(places)) {
    if (best === null || Math.abs(place.y - y) < Math.abs(best.y - y)) best = place;
  }
  return best;
}

/**
 * The widest stretch without words on the first line of `row`, from the tile's
 * left. A closed fold has its words at both ends, and its middle is free.
 */
export function freeBeside(
  row: HTMLElement,
  tile: HTMLElement,
): { readonly x: number; readonly width: number } | null {
  const range = document.createRange();
  range.selectNodeContents(row);
  const box = row.getBoundingClientRect();
  const middle = box.top + box.height / 2;
  const words = [...range.getClientRects()]
    .filter(({ top, bottom, width }) => width > 1 && top < middle && bottom > middle)
    .sort((a, b) => a.left - b.left);
  let from = words[0]?.left;
  if (from === undefined) return null;
  let best = { x: 0, width: 0 };
  for (const { left, right } of [...words, { left: box.right, right: box.right }]) {
    if (left - from > best.width) best = { x: from, width: left - from };
    from = Math.max(from, right);
  }
  return { x: best.x - tile.getBoundingClientRect().left, width: best.width };
}
