// The ways of the lines of the graph: from card to card, under none, and each
// one apart from every other. Lengths are in the units of the graph.
//
// Cards stand in bands, one under another, with a gap between two of them that
// is free from side to side. A line leaves a card at a place of its own, turns
// in the gaps alone, and goes through a band beside its cards.

import type { XYPosition } from "@xyflow/react";
import type { Box } from "#lib/graph-view";

export interface Line {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  /** What it stands for, so often. From two on it bears the number. */
  readonly count: number;
}

export interface Way {
  /** The `d` of its path, from the source to the target. */
  readonly path: string;
  /** The middle of its number. */
  readonly label: XYPosition;
  /** How wide it can be pressed without taking the press of the line beside it. */
  readonly reach: number;
}

type Point = readonly [x: number, y: number];
/** A cubic curve: where it begins, its two handles, where it ends. */
type Curve = readonly [Point, Point, Point, Point];

interface Band {
  readonly top: number;
  readonly bottom: number;
  readonly boxes: readonly Box[];
}

/** How far apart two lines stand that begin at one card, where it has room for them. */
const PLACE = 24;
/** What stays free at both corners of a card. */
const CORNER = 16;
/** How far beside a card a line goes by, and how far beside another line. */
const [BESIDE, LANE] = [9, 11];
/** How high a line goes over the cards of its band, and how high the lowest of several does. */
const [HIGH, LOW] = [48, 18];
/** How far from a card a line turns, so that it meets the card upright. */
const TURN = 16;
/** How far the handles of a line stand out that leads back to its card. */
const LOOP = 44;
const REACH = 20;

const middle = ({ x, width }: Box): number => x + width / 2;
const foot = ({ y, height }: Box): number => y + height;
const straight = (from: Point, to: Point): Curve => [from, from, to, to];

/** The bands of `boxes`, from the top. Two boxes of which one stands beside a part of the other are in one. */
function bandsOf(boxes: Iterable<Box>): Band[] {
  const bands: { top: number; bottom: number; boxes: Box[] }[] = [];
  for (const box of [...boxes].sort((a, b) => a.y - b.y)) {
    const last = bands.at(-1);
    if (last === undefined || box.y > last.bottom) {
      bands.push({ top: box.y, bottom: foot(box), boxes: [box] });
    } else {
      last.boxes.push(box);
      last.bottom = Math.max(last.bottom, foot(box));
    }
  }
  return bands;
}

/** Where a line that comes from `from` and leads to `to` goes through a band: beside its cards, `boxes`, and the lines in `taken`. */
function laneThrough(
  boxes: readonly Box[],
  taken: readonly number[],
  from: number,
  to: number,
): number {
  const isFree = (x: number): boolean =>
    boxes.every((box) => x <= box.x - BESIDE || x >= box.x + box.width + BESIDE) &&
    taken.every((other) => Math.abs(other - x) >= LANE);
  const edges = boxes.flatMap((box) => [box.x - BESIDE, box.x + box.width + BESIDE]);
  const beside = taken.flatMap((x) => [x - LANE, x + LANE]);
  // The outermost of these is always free.
  const free = [from, to, ...edges, ...beside].filter(isFree);
  const far = (x: number): number => Math.abs(x - from) + Math.abs(x - to);
  return free.reduce((best, x) => (far(x) < far(best) ? x : best), free[0] ?? from);
}

const at = ([a, b, c, d]: Curve, t: number): Point => {
  const [u, v, w, z] = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t ** 2 * (1 - t), t ** 3];
  return [u * a[0] + v * b[0] + w * c[0] + z * d[0], u * a[1] + v * b[1] + w * c[1] + z * d[1]];
};
const STEPS = 12;
/** Points along `curves`, close enough to say what lies on them. */
const along = (curves: readonly Curve[]): Point[] =>
  curves.flatMap((curve) => Array.from({ length: STEPS + 1 }, (_, i) => at(curve, i / STEPS)));

const isOn = ([x, y]: Point, box: Box): boolean =>
  x > box.x + 1 && x < box.x + box.width - 1 && y > box.y + 1 && y < foot(box) - 1;

/**
 * A place for each of `spans` so that no two that lie over one another share
 * one: the number of its row, in the order they are given, and how many rows
 * there are.
 */
function rowsOf(spans: readonly (readonly [number, number])[]): [rows: number[], count: number] {
  const rows: number[] = [];
  for (const [i, [from, to]] of spans.entries()) {
    const under = spans
      .slice(0, i)
      .flatMap(([a, b], j) => (a < to && b > from ? [(rows[j] ?? 0) + 1] : []));
    rows.push(Math.max(0, ...under));
  }
  return [rows, Math.max(0, ...rows) + 1];
}

/** A line between two bands, or between two cards of one band of which one stands above the other. */
interface Down {
  readonly line: Line;
  readonly upper: Box;
  readonly lower: Box;
  /** Where it goes through the bands between. */
  readonly lanes: readonly number[];
  /** What it passes from the upper card to the lower one: the foot of a band, and the top of the next. */
  readonly gaps: readonly (readonly [key: string, top: number, bottom: number])[];
}

/** A line over the tops of a band. */
interface Over {
  readonly line: Line;
  readonly left: Box;
  readonly right: Box;
  readonly band: number;
}

/** One end of a line at the top or the foot of a card, and what puts it in its place among the others. */
interface End {
  readonly line: Line;
  readonly box: Box;
  /** First what leads over the tops to the left, last what does to the right. Then by where it leads. */
  readonly order: readonly [side: number, x: number, tie: number];
}

/**
 * The way of each of `lines` between the cards of `boxes`.
 *
 * Every line has a place of its own at both its cards, so no two are one line,
 * whatever they stand for and whichever way they lead. None goes under a card
 * while the bands stand apart, as the layout puts them; among cards that a
 * person has moved over a gap there may be no such way.
 */
export function waysOf(lines: readonly Line[], boxes: ReadonlyMap<string, Box>): Map<string, Way> {
  const bands = bandsOf(boxes.values());
  const bandOf = (box: Box): number => bands.findIndex((band) => band.boxes.includes(box));
  const lanes = bands.map((): number[] => []);
  const downs: Down[] = [];
  const overs: Over[] = [];
  const besides = new Map<string, { line: Line; left: Box; right: Box }[]>();
  const all = [...boxes.values()];
  const curves = new Map<string, readonly Curve[]>();
  /** The lines of a card that lead back to it. */
  const loops = Map.groupBy(
    lines.filter(({ source, target }) => source === target),
    ({ source }) => boxes.get(source),
  );
  /** What a lane keeps beside: the card, and the loops round its corners. */
  const withLoops = (box: Box): Box =>
    loops.has(box) ? { ...box, x: box.x - LANE, width: box.width + 2 * LANE } : box;

  /** The height at which a line can go straight between two cards side by side: that of both, but for the ends of loops. */
  const facing = (a: Box, b: Box): [high: number, low: number] => {
    const loop = loops.has(a) || loops.has(b) ? CORNER : 0;
    return [Math.max(a.y, b.y) + loop, Math.min(foot(a), foot(b)) - loop];
  };

  for (const line of lines) {
    const [from, to] = [boxes.get(line.source), boxes.get(line.target)];
    if (from === undefined || to === undefined) continue;
    if (from === to) {
      curves.set(line.id, [round(from, loops.get(from)?.indexOf(line) ?? 0)]);
      continue;
    }
    const [first, last] = [bandOf(from), bandOf(to)];
    const [upper, lower] =
      first < last || (first === last && from.y <= to.y) ? [from, to] : [to, from];
    if (first !== last) {
      const between = bands.slice(Math.min(first, last), Math.max(first, last) + 1);
      let x = middle(upper);
      const through = between.slice(1, -1).map((band) => {
        const taken = lanes[bands.indexOf(band)] ?? [];
        x = laneThrough(band.boxes.map(withLoops), taken, x, middle(lower));
        taken.push(x);
        return x;
      });
      const gaps = between
        .slice(1)
        .map(
          ({ top }, i) =>
            [`${bands.indexOf(between[0] as Band) + i}`, between[i]?.bottom ?? top, top] as const,
        );
      downs.push({ line, upper, lower, lanes: through, gaps });
      continue;
    }
    const [left, right] = middle(from) <= middle(to) ? [from, to] : [to, from];
    const others = all.filter((box) => box !== from && box !== to);
    const [end, start] = [left.x + left.width, right.x];
    const [high, low] = [Math.max(from.y, to.y), Math.min(foot(from), foot(to))];
    const isBeside =
      end < start &&
      high < low &&
      others.every(
        (box) => box.x >= start || box.x + box.width <= end || box.y >= low || foot(box) <= high,
      );
    const pair = [line.source, line.target].sort().join(" ");
    const group = besides.get(pair) ?? [];
    const [upTo, downTo] = facing(from, to);
    const hasRoom = group.length === 0 || (group.length + 1) * LANE <= downTo - upTo;
    // The gap between two neighbours has no room for a number, nor for more lines than can be pressed.
    if (isBeside && hasRoom && line.count < 2) {
      besides.set(pair, [...group, { line, left, right }]);
    } else if (
      foot(upper) < lower.y &&
      along([turn([middle(upper), foot(upper)], [middle(lower), lower.y], 0)]).every((point) =>
        others.every((box) => !isOn(point, box)),
      )
    ) {
      downs.push({ line, upper, lower, lanes: [], gaps: [[pair, foot(upper), lower.y]] });
    } else overs.push({ line, left, right, band: first });
  }

  const place = placesOf(downs, overs, lines);
  /** From the source to the target, where `curves` leads from `start` on. */
  const set = (line: Line, start: Box, way: readonly Curve[]): void => {
    const isAlong = boxes.get(line.source) === start;
    const back = (): Curve[] => way.toReversed().map(([a, b, c, d]) => [d, c, b, a]);
    curves.set(line.id, isAlong ? way : back());
  };

  for (const group of besides.values()) {
    for (const [i, { line, left, right }] of group.entries()) {
      const [high, low] = facing(left, right);
      const step = (low - high) / group.length;
      const y = high + (i + 0.5) * step;
      if (group.length > 1) place.closeTo(line, step);
      set(line, left, [straight([left.x + left.width, y], [right.x, y])]);
    }
  }

  // Two that turn in one gap over one stretch of it turn at two heights: the one that begins further
  // ahead turns first, so that the two do not cross.
  const hops = downs.flatMap(({ line, upper, lower, lanes: through, gaps }) => {
    const xs = [place(line, upper), ...through, place(line, lower)];
    return gaps.map(([gap], i) => ({ line, gap, from: xs[i] ?? 0, to: xs[i + 1] ?? 0 }));
  });
  const heights = new Map<(typeof hops)[number], number>();
  for (const group of Map.groupBy(hops, ({ gap, from, to }) => `${gap} ${from < to}`).values()) {
    const way = (group[0]?.from ?? 0) < (group[0]?.to ?? 0) ? -1 : 1;
    const inOrder = group.toSorted((a, b) => way * (a.from - b.from));
    const [rows, count] = rowsOf(
      inOrder.map(({ from, to }) => [Math.min(from, to), Math.max(from, to)]),
    );
    for (const [i, hop] of inOrder.entries())
      heights.set(hop, ((rows[i] ?? 0) + 0.5) / count - 0.5);
  }
  for (const { line, upper, lower, gaps } of downs) {
    const legs = hops.filter((hop) => hop.line === line);
    let y = foot(upper);
    const way: Curve[] = [];
    for (const [i, [, top, bottom]] of gaps.entries()) {
      const hop = legs[i];
      if (hop === undefined) continue;
      if (y < top) way.push(straight([hop.from, y], [hop.from, top]));
      const shift = (heights.get(hop) ?? 0) * Math.max(0, bottom - top - 2 * TURN);
      way.push(turn([hop.from, top], [hop.to, bottom], shift));
      y = bottom;
    }
    const x = legs.at(-1)?.to ?? 0;
    if (y < lower.y) way.push(straight([x, y], [x, lower.y]));
    set(line, upper, way);
  }

  for (const group of Map.groupBy(overs, ({ band }) => band).values()) {
    const spans = group
      .map((over) => [over, place(over.line, over.left), place(over.line, over.right)] as const)
      .sort(([, a, b], [, c, d]) => b - a - (d - c));
    const [rows, count] = rowsOf(spans.map(([, from, to]) => [from, to]));
    for (const [i, [{ line, left, right, band }, from, to]] of spans.entries()) {
      const top = bands[band]?.top ?? 0;
      const free = top - (bands[band - 1]?.bottom ?? Number.NEGATIVE_INFINITY) - 6;
      const room = Math.min(Math.max(HIGH, LOW + LANE * (count - 1)), free);
      const high =
        count === 1 ? Math.min(30, room) : LOW + ((room - LOW) * (rows[i] ?? 0)) / (count - 1);
      // A cubic curve rises to three quarters of the height of its handles.
      const y = top - high / 0.75;
      const way: Curve[] = [
        straight([from, left.y], [from, top]),
        [
          [from, top],
          [from, y],
          [to, y],
          [to, top],
        ],
        straight([to, top], [to, right.y]),
      ];
      set(
        line,
        left,
        way.filter(([a, , , b]) => a[0] !== b[0] || a[1] !== b[1]),
      );
    }
  }

  return dressed(lines, curves, all, place.reach);
}

/** The `nth` line from a card back to it: round a corner of its own, where no other line begins. */
function round(box: Box, nth: number): Curve {
  const [isLeft, isLow] = [nth % 2 === 1, nth % 4 > 1];
  const [x, y] = [isLeft ? box.x : box.x + box.width, isLow ? foot(box) : box.y];
  const [outX, outY] = [isLeft ? -1 : 1, isLow ? 1 : -1];
  const far = LOOP + LANE * Math.floor(nth / 4) * 2;
  const [startX, endY] = [x - outX * (CORNER / 2), y - outY * (CORNER / 2)];
  return [
    [startX, y],
    [startX, y + outY * far],
    [x + outX * far, endY],
    [x, endY],
  ];
}

/** From the foot of a band to the top of the next, or straight down. `shift` is how far under the middle it turns. */
function turn([x1, y1]: Point, [x2, y2]: Point, shift: number): Curve {
  const y = (y1 + y2) / 2 + shift;
  return x1 === x2
    ? straight([x1, y1], [x2, y2])
    : [
        [x1, y1],
        [x1, y],
        [x2, y],
        [x2, y2],
      ];
}

/** Where each line meets the top or the foot of a card: side by side, in the order in which they lead away. */
function placesOf(downs: readonly Down[], overs: readonly Over[], lines: readonly Line[]) {
  const nth = new Map(lines.map((line, i) => [line, i]));
  const ends = [
    ...downs.flatMap(({ line, upper, lower, lanes }): [string, End][] => {
      const tie = nth.get(line) ?? 0;
      return [
        ["foot", { line, box: upper, order: [1, lanes[0] ?? middle(lower), tie] }],
        ["top", { line, box: lower, order: [1, lanes.at(-1) ?? middle(upper), tie] }],
      ];
    }),
    // One arch stands in another: what leads furthest begins furthest out.
    ...overs.flatMap(({ line, left, right }): [string, End][] => {
      const tie = nth.get(line) ?? 0;
      return [
        ["top", { line, box: left, order: [2, -middle(right), tie] }],
        ["top", { line, box: right, order: [0, -middle(left), -tie] }],
      ];
    }),
  ];
  const places = new Map<Line, Map<Box, number>>();
  const reach = new Map<Line, number>();
  /** Says that the next line stands `step` from `line`, so that neither takes the other's press. */
  const closeTo = (line: Line, step: number): void => {
    reach.set(line, Math.min(reach.get(line) ?? REACH, step * 1.6));
  };
  const bySide = Map.groupBy(ends, ([side, { box }]) => `${side} ${box.x} ${box.y}`);
  for (const group of bySide.values()) {
    const inOrder = group
      .map(([, end]) => end)
      .sort(({ order: a }, { order: b }) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    const room = (inOrder[0]?.box.width ?? 0) - 2 * CORNER;
    const step = Math.min(PLACE, room / Math.max(1, inOrder.length - 1));
    for (const [i, { line, box }] of inOrder.entries()) {
      const x = middle(box) + (i - (inOrder.length - 1) / 2) * step;
      places.set(line, (places.get(line) ?? new Map<Box, number>()).set(box, x));
      closeTo(line, step);
    }
  }
  return Object.assign(
    (line: Line, box: Box): number => places.get(line)?.get(box) ?? middle(box),
    { closeTo, reach: (line: Line): number => reach.get(line) ?? REACH },
  );
}

/** The paths of `curves`, and a place for each number where it covers no card, no other number and few other lines. */
function dressed(
  lines: readonly Line[],
  curves: ReadonlyMap<string, readonly Curve[]>,
  cards: readonly Box[],
  reach: (line: Line) => number,
): Map<string, Way> {
  const points = new Map([...curves].map(([id, way]) => [id, along(way)]));
  const numbers: Box[] = [];
  const overlap = (a: Box, b: Box): boolean =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < foot(b) && b.y < foot(a);
  return new Map(
    lines.flatMap((line): [string, Way][] => {
      const way = curves.get(line.id);
      const own = points.get(line.id);
      if (way === undefined || own === undefined) return [];
      let label: Point = own[Math.floor(own.length / 2)] ?? [0, 0];
      if (line.count > 1) {
        const [width, height] = [18 + 8 * `${line.count}`.length, 18];
        const boxAt = ([x, y]: Point): Box => ({
          x: x - width / 2,
          y: y - height / 2,
          width,
          height,
        });
        const others = [...points].flatMap(([id, its]) => (id === line.id ? [] : its));
        const cost = (point: Point, i: number): number => {
          const box = boxAt(point);
          return (
            1000 * [...cards, ...numbers].filter((other) => overlap(box, other)).length +
            10 * others.filter((other) => isOn(other, box)).length +
            Math.abs(i / own.length - 0.5)
          );
        };
        const costs = own.map(cost);
        label = own[costs.indexOf(Math.min(...costs))] ?? label;
        numbers.push(boxAt(label));
      }
      const [start] = way;
      const path = way.map(([a, b, c, d]) =>
        a === b && c === d ? `L${d.join()}` : `C${b.join()} ${c.join()} ${d.join()}`,
      );
      return [
        [
          line.id,
          {
            path: `M${start?.[0].join()} ${path.join(" ")}`,
            label: { x: label[0], y: label[1] },
            reach: reach(line),
          },
        ],
      ];
    }),
  );
}
