import { describe, expect, it } from "vitest";
import {
  type Box,
  fits,
  isInside,
  nodeBeside,
  SMALLEST_FIT,
  viewOf,
  wayBetween,
} from "#lib/graph-view";

const box = (x: number, y: number): Box => ({ x, y, width: 220, height: 100 });
const room = { width: 900, height: 600, pad: { top: 88, right: 72, bottom: 56, left: 24 } };

describe("viewOf", () => {
  it("puts a graph that has room in the middle, at its full size and no larger", () => {
    const one = box(40, 30);
    const { x, y, zoom } = viewOf([one], one, room);
    expect(zoom).toBe(1);
    expect(x + 40 + 110).toBe(24 + (900 - 96) / 2);
    expect(y + 30 + 50).toBe(88 + (600 - 144) / 2);
  });

  it("looks at the first one where all of them would be too small to read", () => {
    const row = Array.from({ length: 12 }, (_, i) => box(i * 260, 0));
    const first = row[6];
    if (first === undefined) throw new Error("No Node");
    expect(fits(row, room)).toBe(false);
    const { x, zoom } = viewOf(row, first, room);
    expect(zoom).toBe(SMALLEST_FIT);
    expect(x + (first.x + 110) * zoom).toBeCloseTo(24 + (900 - 96) / 2);
  });

  it("leaves no empty edge while there is something beyond the other", () => {
    const row = Array.from({ length: 12 }, (_, i) => box(i * 260, 0));
    const { x } = viewOf(row, box(0, 0), room);
    expect(x).toBe(24);
  });
});

describe("isInside", () => {
  it("asks for the whole of a box, as the view shows it", () => {
    const pane = { transform: [10, 0, 0.5], width: 200, height: 60 } as const;
    expect(isInside(box(0, 0), pane)).toBe(true);
    expect(isInside(box(-21, 0), pane)).toBe(false);
    expect(isInside(box(161, 0), pane)).toBe(false);
    expect(isInside(box(0, -1), pane)).toBe(false);
    expect(isInside(box(0, 21), pane)).toBe(false);
  });
});

describe("wayBetween", () => {
  it("goes from rank to rank by the edges that face each other, down and up", () => {
    expect(wayBetween(box(0, 0), box(300, 160), [], 0)).toEqual({
      by: "rank",
      from: { x: 110, y: 100 },
      to: { x: 410, y: 160 },
    });
    expect(wayBetween(box(300, 160), box(0, 0), [], 28)).toEqual({
      by: "rank",
      from: { x: 438, y: 160 },
      to: { x: 138, y: 100 },
    });
  });

  it("goes straight through the gap between two of one rank, to the right and to the left", () => {
    const [left, right] = [box(0, 0), { ...box(260, 0), height: 60 }];
    expect(wayBetween(left, right, [], 0)).toEqual({
      by: "side",
      from: { x: 220, y: 30 },
      to: { x: 260, y: 30 },
    });
    expect(wayBetween(right, left, [], 0)).toEqual({
      by: "side",
      from: { x: 260, y: 30 },
      to: { x: 220, y: 30 },
    });
  });

  it("goes over what stands between them, and over two that lie on each other", () => {
    const over = { by: "over", from: { x: 110, y: 0 }, to: { x: 630, y: 0 } };
    expect(wayBetween(box(0, 0), box(520, 0), [box(260, 0)], 0)).toEqual(over);
    // One of another rank is in nobody's way.
    expect(wayBetween(box(0, 0), box(520, 0), [box(260, 160)], 0).by).toBe("side");
    expect(wayBetween(box(0, 0), box(100, 20), [], 0).by).toBe("over");
  });
});

describe("nodeBeside", () => {
  const nodes = [
    { id: "a", position: { x: 130, y: 0 } },
    { id: "b", position: { x: 0, y: 160 } },
    { id: "c", position: { x: 260, y: 160 } },
    { id: "d", position: { x: 260, y: 320 } },
  ];

  it("leads to the nearest node that way", () => {
    expect(nodeBeside(nodes, "a", "ArrowDown")).toBe("b");
    expect(nodeBeside(nodes, "b", "ArrowRight")).toBe("c");
    expect(nodeBeside(nodes, "d", "ArrowUp")).toBe("c");
  });

  it("leads nowhere past the last one, and does not answer to another key", () => {
    expect(nodeBeside(nodes, "a", "ArrowUp")).toBeNull();
    expect(nodeBeside(nodes, "a", "Enter")).toBeUndefined();
  });
});
