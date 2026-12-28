import { beforeEach, describe, expect, it, vi } from "vitest";
import { drawnOf, nearest, placesIn, topOf } from "#lib/thread/places";
import type { MarkKind, SpineMark } from "#lib/thread/spine";

/** A tile of 900 px: a header of 48, a transcript to 700, and the message box under it. */
const boxes = new WeakMap<Element, { readonly top: number; readonly height: number }>();
let tile: HTMLElement;
let log: HTMLElement;
let sheet = 0;

const put = (element: HTMLElement, top: number, height: number): HTMLElement => {
  boxes.set(element, { top, height });
  return element;
};
const child = (parent: Element, name: string, data: Readonly<Record<string, string>> = {}) => {
  const element = document.createElement("div");
  element.className = name;
  Object.assign(element.dataset, data);
  parent.append(element);
  return element;
};
const mark = (seq: number, turn: string, kind: MarkKind = "call"): SpineMark => ({
  seq,
  turn,
  at: seq,
  kind,
  length: 6,
  end: null,
  open: false,
  limited: false,
});

beforeEach(() => {
  sheet = 0;
  document.body.replaceChildren();
  tile = put(child(document.body, "tile"), 100, 900);
  log = put(child(tile, "scroller"), 148, 652);
  log.setAttribute("role", "log");
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const { top, height } = boxes.get(this) ?? { top: 0, height: 0 };
    const y = this === tile || this === log ? top : top + sheet;
    return new DOMRect(0, y, 100, height);
  });
});

/** `count` turns of 200 px, each with a message and a step, from `top` on. */
function turns(count: number, top: number): readonly SpineMark[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `t${index}`;
    const y = top + index * 200;
    const turn = put(child(log, "turn", { turn: id }), y, 180);
    const message = put(child(turn, "prompt", { seq: `${index * 10}` }), y, 26);
    message.style.setProperty("--level", "13px");
    put(child(turn, "step", { seq: `${index * 10 + 1}` }), y + 60, 28);
    return [mark(index * 10, id), mark(index * 10 + 1, id)];
  }).flat();
}

describe("placesIn", () => {
  it("stands a mark on the first line of its row", () => {
    const marks = turns(1, 200);
    const { places, top, bottom } = placesIn(tile, marks);
    expect([top, bottom]).toEqual([48, 700]);
    expect(places.map(({ y }) => y)).toEqual([113, 174]);
    expect(places.map(({ row }) => row?.className)).toEqual(["prompt", "step"]);
  });

  it("keeps every mark in the tile and in its order, however long the thread is", () => {
    const marks = turns(300, -30_000);
    const { places, top, bottom, height } = placesIn(tile, marks);
    expect(places.map((place) => place.mark)).toEqual(marks);
    const ys = places.map(({ y }) => y);
    expect(ys).toEqual(ys.toSorted((a, b) => a - b));
    expect(ys[0]).toBeGreaterThanOrEqual(32);
    expect(ys.at(-1)).toBeLessThanOrEqual(height - 10 + 0.01);
    for (const { y, row } of places) expect(row === null).toBe(y < top || y > bottom);
  });

  it("leaves out a turn that is not drawn, though it answers with its real height", () => {
    const row = put(child(log, "turn-row"), -100, 240);
    put(
      child(put(child(row, "turn", { turn: "long" }), -100, 2000), "step", { seq: "7" }),
      300,
      28,
    );
    const { places } = placesIn(tile, [mark(7, "long"), ...turns(1, 200)]);
    expect(places.map((place) => place.row?.className ?? null)).toEqual([null, "prompt", "step"]);
  });

  it("moves a mark over the edge without a jump", () => {
    const marks = turns(60, 200);
    const at = (by: number) => {
      sheet = by;
      return placesIn(tile, marks).places[0]?.y ?? 0;
    };
    // The first message leaves at the top: 13 px under its turn's top.
    const [before, after] = [at(-65), at(-66)];
    expect(before).toBe(48);
    expect(before - after).toBeGreaterThan(0);
    expect(before - after).toBeLessThanOrEqual(8);
  });

  it("packs the steps of a closed fold on its line", () => {
    const turn = put(child(log, "turn", { turn: "t" }), 200, 300);
    put(child(turn, "fold"), 240, 28);
    const marks = Array.from({ length: 40 }, (_, seq) => mark(seq, "t"));
    const { places } = placesIn(tile, marks);
    const ys = places.map(({ y }) => y);
    expect(Math.min(...ys)).toBe(144);
    expect(Math.max(...ys)).toBe(164);
    expect(new Set(ys).size).toBe(6);
    expect(places.every(({ row }) => row?.className === "fold")).toBe(true);
  });

  it("does not take the rows of a fold that is closing for places", () => {
    const turn = put(child(log, "turn", { turn: "t" }), 200, 300);
    put(child(turn, "fold"), 240, 28);
    const body = child(turn, "body");
    put(child(body, "step", { seq: "1" }), 280, 28);
    expect(placesIn(tile, [mark(1, "t")]).places[0]?.row?.className).toBe("fold");
    body.setAttribute("data-open", "");
    expect(placesIn(tile, [mark(1, "t")]).places[0]?.row?.className).toBe("step");
  });
});

describe("an open fold", () => {
  /** A turn whose fold holds `count` pages of 40 steps, 1,120 px each, the one before the last at the transcript's top. */
  const fold = (count: number): readonly SpineMark[] => {
    const top = 148 - (count - 2) * 1120;
    const turn = put(child(log, "turn", { turn: "t" }), top - 60, count * 1120 + 60);
    put(child(turn, "fold"), top - 40, 28);
    const body = put(child(turn, "body", { open: "" }), top, count * 1120);
    return Array.from({ length: count }, (_, at) => {
      const from = at * 40;
      const y = top + at * 1120;
      const page = put(child(body, "steps", { from: `${from}`, to: `${from + 39}` }), y, 1120);
      return Array.from({ length: 40 }, (__, step) => {
        put(child(page, "step", { seq: `${from + step}` }), y + step * 28, 28);
        return mark(from + step, "t");
      });
    }).flat();
  };
  const reads = () => vi.mocked(Element.prototype.getBoundingClientRect).mock;

  it("has a mark beside every row in sight, and the rest in their order over and under them", () => {
    const { places, top, bottom } = placesIn(tile, fold(10));
    expect(places.map((place) => place.mark.seq)).toEqual(Array.from({ length: 400 }, (_, i) => i));
    const ys = places.map(({ y }) => y);
    expect(ys).toEqual(ys.toSorted((a, b) => a - b));
    expect(places.filter(({ y }) => y < top)).toHaveLength(320);
    const here = places.filter(({ row }) => row !== null);
    expect(here.map(({ row }) => Number(row?.dataset["seq"]))).toEqual(
      here.map((place) => place.mark.seq),
    );
    expect(here.map(({ y }) => y)).toEqual(here.map((_, i) => top + 14 + i * 28));
    expect(places.filter(({ y }) => y > bottom)).toHaveLength(80 - here.length);
  });

  it("looks for rows in the pages that are in sight alone", () => {
    const marks = fold(50);
    const looked = vi.spyOn(Element.prototype, "querySelectorAll");
    placesIn(tile, marks);
    // A selector that is asked of the turn, or of the transcript, goes through every step of every page.
    const roots = looked.mock.contexts.filter((one) => one instanceof HTMLElement);
    looked.mockRestore();
    expect(roots.length).toBeGreaterThan(0);
    expect(roots.filter((one) => !one.matches(".steps"))).toEqual([]);
  });

  it("asks no row of a page that is not drawn for its place, and hardly more for ten times as many", () => {
    const count = (pages: number): number => {
      log.replaceChildren();
      const marks = fold(pages);
      reads().contexts.length = 0;
      reads().calls.length = 0;
      placesIn(tile, marks);
      const asked = reads().contexts.map((one) => (one instanceof HTMLElement ? one : log));
      const rows = asked.filter((one) => one.matches(".step"));
      expect(new Set(rows.map((row) => row.parentElement)).size).toBeLessThanOrEqual(1);
      return asked.length;
    };
    const few = count(5);
    expect(count(50) - few).toBeLessThanOrEqual(10);
  });

  it("answers for a row of a page that is not drawn with the place of that page", () => {
    fold(5);
    const view = log.getBoundingClientRect();
    const placeOf = (seq: number): number => {
      const row = log.querySelector<HTMLElement>(`[data-seq="${seq}"]`);
      if (row === null) throw new Error(`No row ${seq}`);
      return topOf(row, view);
    };
    // The page before the last begins at the upper edge, and each is 1,120 px high.
    expect(placeOf(3 * 40 + 2)).toBe(148 + 2 * 28);
    expect(placeOf(40 + 30)).toBe(148 - 2 * 1120);
    log.querySelectorAll(".steps")[1]?.setAttribute("data-picks", "");
    expect(placeOf(40 + 30)).toBe(148 - 2 * 1120 + 30 * 28);
  });
});

describe("nearest", () => {
  it("is the closest mark, and none in an empty thread", () => {
    const { places } = placesIn(tile, turns(3, 200));
    expect(nearest(places, 120)?.mark.seq).toBe(0);
    expect(nearest(places, 5000)?.mark.seq).toBe(21);
    expect(nearest([], 10)).toBeNull();
  });

  it("is the mark that is drawn, where a closed fold has several on one line", () => {
    const turn = put(child(log, "turn", { turn: "t" }), 200, 300);
    put(child(turn, "fold"), 240, 28);
    // Six lines of four: a failure stands last on the first, an edit second on the third.
    const kinds = new Map<number, MarkKind>([
      [2, "wait"],
      [3, "failure"],
      [9, "edit"],
    ]);
    const marks = Array.from({ length: 24 }, (_, seq) => mark(seq, "t", kinds.get(seq) ?? "read"));
    const { places } = placesIn(tile, marks);
    expect([144, 148, 152].map((y) => nearest(places, y)?.mark.seq)).toEqual([3, 4, 9]);
  });

  it("is the mark that is drawn, where what is out of sight is pressed onto one line", () => {
    const marks = turns(300, -30_000).map((one) =>
      one.seq % 70 === 1 ? { ...one, kind: "failure" as const } : one,
    );
    const { places, top } = placesIn(tile, marks);
    const drawn = drawnOf(places.filter(({ y }) => y < top));
    const failures = drawn.filter((place) => place.mark.kind === "failure");
    expect(failures.length).toBeGreaterThan(1);
    for (const { y, mark: one } of drawn) {
      // Its bar is 1 px high, from there on.
      expect(nearest(places, y)?.mark).toBe(one);
      expect(nearest(places, y + 1)?.mark).toBe(one);
    }
  });
});
