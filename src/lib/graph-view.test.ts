import { describe, expect, it } from "vitest";
import { type Box, fits, isInside, nodeBeside, SMALLEST_FIT, viewOf } from "#lib/graph-view";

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
