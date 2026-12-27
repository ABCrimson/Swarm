// Where the marks of a thread stand on screen. A mark whose row is in sight is
// level with that row, by measure. What is out of sight has no height to go by:
// a turn that was never drawn answers with an estimate. So those marks stand by
// their order, one after another from the window's edge, and only that edge is
// measured.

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
export const standsIn = (row: HTMLElement): DOMRect =>
  (row.closest(".turn-row") ?? row).getBoundingClientRect();

/** The middle of a row's first line, on which its mark is drawn (`--level`, spine.css). */
function levelOf(row: HTMLElement): number {
  const { top, height } = row.getBoundingClientRect();
  const level = Number.parseFloat(getComputedStyle(row).getPropertyValue("--level"));
  return top + (Number.isNaN(level) ? height / 2 : level);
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

/** The heights of the marks of one turn that is in sight. */
function placesOf(turn: HTMLElement, marks: readonly SpineMark[], frame: number): readonly Place[] {
  const rows = new Map<string | undefined, HTMLElement>();
  for (const row of turn.querySelectorAll<HTMLElement>("[data-seq]")) {
    // The steps of a fold that is closing are on their way out.
    const { seq } = row.dataset;
    if (row.closest(".body:not([data-open])") === null) rows.set(seq, row);
  }
  const fold = turn.querySelector<HTMLElement>(":scope > .fold");
  const packed = marks.filter(({ seq }) => !rows.has(`${seq}`)).length;
  let before = 0;
  return marks.map((mark): Place => {
    const own = rows.get(`${mark.seq}`);
    const row = own ?? fold ?? turn;
    const line = own === undefined ? foldLine(before++, packed) * LINE : 0;
    return { mark, row, y: levelOf(row) - frame + line };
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
  const turns = [...scroller.querySelectorAll<HTMLElement>(".turn[data-turn]")];
  const from = firstOf(turns, (turn) => standsIn(turn).bottom > view.top);
  const to = firstOf(turns, (turn) => standsIn(turn).top >= view.bottom);
  const byTurn = Map.groupBy(marks, ({ turn }) => turn);

  const above: SpineMark[] = [];
  const here: Place[] = [];
  const below: SpineMark[] = [];
  for (const [index, turn] of turns.entries()) {
    const { turn: id = "" } = turn.dataset;
    const own = byTurn.get(id) ?? [];
    if (index < from) above.push(...own);
    else if (index >= to) below.push(...own);
    else {
      for (const place of placesOf(turn, own, frame)) {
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
