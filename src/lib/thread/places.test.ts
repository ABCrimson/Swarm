import { beforeEach, describe, expect, it, vi } from "vitest";
import { nearest, placesIn } from "#lib/thread/places";
import type { SpineMark } from "#lib/thread/spine";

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
const mark = (seq: number, turn: string): SpineMark => ({
  seq,
  turn,
  at: seq,
  kind: "call",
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

describe("nearest", () => {
  it("is the closest mark, and none in an empty thread", () => {
    const { places } = placesIn(tile, turns(3, 200));
    expect(nearest(places, 120)?.mark.seq).toBe(0);
    expect(nearest(places, 5000)?.mark.seq).toBe(21);
    expect(nearest([], 10)).toBeNull();
  });
});
