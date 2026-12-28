import ELK from "elkjs/lib/elk.bundled.js";
import { describe, expect, it } from "vitest";
import type { Box } from "#lib/graph-view";
import { type Line, type Way, waysOf } from "#lib/graph-ways";

type Point = readonly [x: number, y: number];

/** Points 2 px apart or closer along the `d` of a path: `M`, `L` and `C`, which is all that a way has. */
function pointsOf({ path }: Way): Point[] {
  const points: Point[] = [];
  let at: Point = [0, 0];
  for (const [, kind, words] of path.matchAll(/([MLC])([^MLC]+)/g)) {
    const numbers = (words ?? "").trim().split(/[ ,]/).map(Number);
    const [a = 0, b = 0, c = a, d = b, e = c, f = d] = numbers;
    const [from, to] = [at, (kind === "C" ? [e, f] : [a, b]) as Point];
    // The handles of a curve are no shorter than it.
    const handles = (kind === "C" ? [from, [a, b], [c, d], to] : [from, to]) as Point[];
    const length = handles.reduce((sum, [x, y], i) => {
      const [wasX, wasY] = handles[i - 1] ?? [x, y];
      return sum + Math.hypot(x - wasX, y - wasY);
    }, 0);
    const steps = kind === "M" ? 1 : Math.ceil(length) + 1;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      const on = (p: number, q: number, r: number, s: number) =>
        kind === "C"
          ? u ** 3 * p + 3 * u * u * t * q + 3 * u * t * t * r + t ** 3 * s
          : u * p + t * s;
      points.push([on(from[0], a, c, to[0]), on(from[1], b, d, to[1])]);
    }
    at = to;
  }
  return points;
}

const line = (source: string, target: string, count = 1, kind = "a"): Line => ({
  id: `${source}-${target}-${kind}`,
  source,
  target,
  count,
});
const card = (x: number, y: number, height = 68): Box => ({ x, y, width: 220, height });
const NAMES = "abcdefghijklmnop".split("");
const cards = (...boxes: Box[]): Map<string, Box> =>
  new Map(boxes.map((box, i) => [NAMES[i] ?? "", box]));

/** Why `ways` are not what a person can read and press; nothing where they are. */
function faults(lines: readonly Line[], boxes: ReadonlyMap<string, Box>): string[] {
  const ways = waysOf(lines, boxes);
  const points = new Map([...ways].map(([id, way]) => [id, pointsOf(way)]));
  const found: string[] = [];
  for (const { id, source, target, count } of lines) {
    const own = points.get(id) ?? [];
    const isAt = (point: Point | undefined, name: string): boolean => {
      const box = boxes.get(name);
      if (point === undefined || box === undefined) return false;
      const [x, y] = point;
      return (
        x >= box.x - 2 &&
        x <= box.x + box.width + 2 &&
        y >= box.y - 2 &&
        y <= box.y + box.height + 2
      );
    };
    if (!isAt(own[0], source) || !isAt(own.at(-1), target))
      found.push(`${id}: Not From Card To Card`);
    const under = [...boxes].filter(([, { x, y, width, height }]) =>
      own.some(([a, b]) => a > x + 1 && a < x + width - 1 && b > y + 1 && b < y + height - 1),
    );
    if (under.length > 0) found.push(`${id}: Under ${under.map(([name]) => name)}`);
    // Where it can be pressed no other line is within the width that takes a press.
    const others = [...points]
      .filter(([other]) => other !== id)
      .map(([other, its]) => [((ways.get(other)?.reach ?? 0) / 2) ** 2, its] as const);
    let [run, longest] = [0, 0];
    const some = own.filter((_, i) => i % 2 === 0);
    for (const [i, [x, y]] of some.entries()) {
      const isAlone = others.every(([reach, its]) =>
        its.every(([a, b]) => (a - x) ** 2 + (b - y) ** 2 > reach),
      );
      const [wasX, wasY] = some[i - 1] ?? [x, y];
      run = isAlone ? run + Math.hypot(x - wasX, y - wasY) : 0;
      longest = Math.max(longest, run);
    }
    if (longest < 8) found.push(`${id}: Alone For ${longest.toFixed(1)} px`);
    const label = ways.get(id)?.label;
    if (count > 1 && label !== undefined) {
      const near = Math.min(...own.map(([x, y]) => Math.hypot(x - label.x, y - label.y)));
      if (near > 2) found.push(`${id}: Its Number Is Elsewhere`);
      const over = lines.filter((other) => {
        const its = ways.get(other.id)?.label;
        return (
          other.id !== id &&
          other.count > 1 &&
          its !== undefined &&
          Math.abs(its.x - label.x) < 24 &&
          Math.abs(its.y - label.y) < 16
        );
      });
      if (over.length > 0) found.push(`${id}: Its Number Lies On ${over.map((other) => other.id)}`);
    }
  }
  return found;
}

describe("waysOf", () => {
  it.each([
    ["one above the other", cards(card(0, 0), card(0, 160))],
    ["one above the other, aside", cards(card(0, 0), card(520, 160))],
    ["side by side", cards(card(0, 0), card(260, 0))],
    ["with one between them", cards(card(0, 0), card(520, 0), card(260, 0))],
    ["over a rank", cards(card(0, 0), card(0, 320), card(0, 160))],
    [
      "over a rank of three",
      cards(card(0, 0), card(0, 320), card(-260, 160), card(0, 160), card(260, 160)),
    ],
  ])("keeps every kind apart, both ways, between two threads %s", (_where, boxes) => {
    const kinds = ["spawn", "command", "message", "kill", "manual"];
    const lines = kinds.flatMap((kind, i) => [
      line("a", "b", 1 + i, kind),
      line("b", "a", 2 + i, kind),
    ]);
    expect(faults(lines, boxes)).toEqual([]);
  });

  // A line of one event has no number, and goes straight from card to card while there is room beside the others.
  it.each(
    [1, 2, 4, 6, 7, 8, 10, 12].flatMap((count) => [
      [count, "side by side", cards(card(0, 0), card(260, 0))] as const,
      [count, "one lower than the other", cards(card(0, 0), card(260, 40))] as const,
      [
        count,
        "with a rank over them",
        cards(card(0, 100), card(260, 100), card(130, 0, 40)),
      ] as const,
    ]),
  )(
    "keeps %i lines of one event apart, both ways, between two threads %s",
    (count, _where, boxes) => {
      const lines = Array.from({ length: count }, (_, i) =>
        i % 2 === 0 ? line("a", "b", 1, `${i}`) : line("b", "a", 1, `${i}`),
      );
      expect(faults(lines, boxes)).toEqual([]);
      // Those that go straight: the next one is as far away as a lane, and what takes the press of one ends short of it.
      const ways = waysOf(lines, boxes);
      const beside = lines.flatMap(({ id }) => {
        const [, y] = /^M[\d.-]+,([\d.-]+) L[\d.-]+,\1$/.exec(ways.get(id)?.path ?? "") ?? [];
        return y === undefined ? [] : [[Number(y), ways.get(id)?.reach ?? 0] as const];
      });
      expect(beside.length).toBeGreaterThan(0);
      for (const [i, [y, reach]] of beside.entries()) {
        const next = beside[i + 1]?.[0] ?? Number.POSITIVE_INFINITY;
        expect(next - y).toBeGreaterThanOrEqual(11);
        expect(next - y - reach / 2).toBeGreaterThan(2);
      }
    },
  );

  it("goes straight between two cards clear of the loops round their corners", () => {
    const boxes = cards(card(0, 0), card(260, 0));
    const loops = ["x", "y", "z"].flatMap((kind) => [
      line("a", "a", 1, kind),
      line("b", "b", 1, kind),
    ]);
    const lines = ["v", "w", "x"].flatMap((kind) => [
      line("a", "b", 1, kind),
      line("b", "a", 1, kind),
    ]);
    expect(faults([...lines, ...loops], boxes)).toEqual([]);
  });

  it("leads a line that skips a rank past the card between, apart from the lines to that card", () => {
    const boxes = cards(card(0, 0), card(0, 160), card(0, 320));
    const lines = [line("a", "b", 3), line("b", "c", 4), line("a", "c", 2), line("c", "a", 5)];
    expect(faults(lines, boxes)).toEqual([]);
  });

  it("goes by a card in lanes of their own, and further out where a loop stands", () => {
    const boxes = cards(card(0, 0), card(0, 160), card(0, 320));
    const over = [line("a", "c"), line("c", "a"), line("a", "c", 1, "b")];
    /** How far beside the card between each line goes by. */
    const lanes = (lines: readonly Line[]): number[] =>
      over
        .map(({ id }) => {
          const way = waysOf(lines, boxes).get(id);
          const by = way === undefined ? [] : pointsOf(way).filter(([, y]) => y >= 160 && y <= 228);
          return Math.min(...by.map(([x]) => Math.max(0 - x, x - 220)));
        })
        .sort((a, b) => a - b);
    const xs = over.map(({ id }) => {
      const way = waysOf(over, boxes).get(id);
      return way === undefined ? 0 : (pointsOf(way).find(([, y]) => y > 190 && y < 200)?.[0] ?? 0);
    });
    const [first = 0, second = 0, third = 0] = xs.toSorted((a, b) => a - b);
    expect(Math.min(second - first, third - second)).toBeGreaterThan(10);
    const [near = 0] = lanes(over);
    const [far = 0] = lanes([...over, line("b", "b")]);
    expect(near).toBeGreaterThan(8);
    expect(far).toBeGreaterThan(19);
  });

  it("draws one line between two threads that stand on one axis straight down", () => {
    const boxes = cards(card(0, 0), card(0, 160));
    expect(waysOf([line("a", "b")], boxes).get("a-b-a")).toEqual({
      path: "M110,68 L110,160",
      label: { x: 110, y: expect.any(Number) },
      reach: 20,
    });
  });

  it("goes under no card that was moved into the gap", () => {
    const boxes = cards(card(0, 0), card(0, 260), card(150, 90));
    expect(faults([line("a", "b", 2), line("b", "a", 3)], boxes)).toEqual([]);
  });

  it("leads a line back to its own card round a corner, each kind round another", () => {
    const boxes = cards(card(0, 0), card(260, 0), card(0, 160));
    const kinds = ["command", "message", "kill", "manual", "more"];
    const lines = kinds.map((kind, i) => line("a", "a", 1 + i, kind));
    lines.push(line("a", "b"), line("b", "a", 3), line("a", "c", 2), line("c", "b", 4));
    expect(faults(lines, boxes)).toEqual([]);
  });

  it("draws nothing for a line with an end that is not there", () => {
    expect(waysOf([line("a", "z")], cards(card(0, 0))).size).toBe(0);
  });

  // The layout that the app asks for, with threads that started one another and sent each other messages.
  it.each(Array.from({ length: 40 }, (_, i) => i))(
    "keeps every line apart in graph %i",
    async (seed) => {
      let state = seed * 7919 + 13;
      const next = (below: number): number => {
        state = (state * 48_271) % 2_147_483_647;
        return state % below;
      };
      const names = NAMES.slice(0, 3 + next(9));
      const lines = names.flatMap((name, i) =>
        i === 0 ? [] : [line(names[next(i)] ?? "a", name)],
      );
      for (let i = next(names.length + 4); i > 0; i--) {
        const [from, to] = [names[next(names.length)] ?? "a", names[next(names.length)] ?? "a"];
        const kind = ["command", "message", "kill"][next(3)] ?? "command";
        const id = line(from, to, 1, kind).id;
        if (lines.every((one) => one.id !== id)) lines.push(line(from, to, 1 + next(4), kind));
      }
      const { children = [] } = await new ELK().layout({
        id: "root",
        layoutOptions: {
          "elk.algorithm": "layered",
          "elk.direction": "DOWN",
          "elk.spacing.nodeNode": "40",
          "elk.spacing.edgeNode": "60",
          "elk.layered.spacing.nodeNodeBetweenLayers": "60",
          "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
        },
        children: names.map((id) => ({ id, width: 220, height: 100 })),
        edges: lines.map(({ id, source, target }) => ({
          id,
          sources: [source],
          targets: [target],
        })),
      });
      const boxes = new Map(
        children.map(({ id, x = 0, y = 0 }) => [id, card(x, y, 50 + next(4) * 16)]),
      );
      expect(faults(lines, boxes)).toEqual([]);
    },
  );
});
