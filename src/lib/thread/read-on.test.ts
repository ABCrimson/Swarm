import { describe, expect, it } from "vitest";
import { stepTo } from "#lib/thread/read-on";

const LINE = 21;
/** The row `line` of a text that begins at `start`. */
const row = (line: number, start = 0) => ({
  top: start + line * LINE,
  bottom: start + (line + 1) * LINE,
});

/** The numbers of the lines that stand whole in the view at each stop, from the first press to the last. */
function stops(count: number, height: number, start: number, known: readonly number[] = []) {
  const stops: number[][] = [];
  const shown = new Set(known);
  let at = start;
  for (let press = 0; press < 200; press++) {
    const whole = Array.from({ length: count }, (_, line) => line).filter(
      (line) => row(line, at).top >= -0.5 && row(line, at).bottom <= height + 0.5,
    );
    stops.push(whole);
    for (const line of whole) shown.add(line);
    const next = Array.from({ length: count }, (_, line) => line).find((line) => !shown.has(line));
    if (next === undefined) return stops;
    // A scroller stops where its last line stands at its foot, with 8 px of padding.
    at -= Math.min(stepTo(row(next, at), at, 0), at + count * LINE + 8 - height);
  }
  throw new Error("It never ends");
}

describe("stepTo", () => {
  it.each([
    [6, 61],
    [6, 85],
    [17, 122],
    [40, 226],
    [40, 45],
  ])("shows each of %i lines whole at some stop in a view of %i px", (count, height) => {
    expect(new Set(stops(count, height, 8).flat()).size).toBe(count);
  });

  it("takes two presses for six lines where two and part of a third are in view", () => {
    expect(stops(6, 61, 8)).toEqual([
      [0, 1],
      [2, 3],
      [4, 5],
    ]);
  });

  it("leaves the last line that was read on top where more than three were", () => {
    // 8 px, ten lines and 8 px of the eleventh.
    expect(stepTo(row(10, 8), 8, 0)).toBe(8 + 9 * LINE);
    expect(stepTo(row(3, 8), 8, 0)).toBe(8 + 3 * LINE);
  });

  it("brings a text that is still below the view to its top", () => {
    expect(stepTo(row(0, 300), 300, 0)).toBe(300);
    expect(stepTo(row(2, 88), 88, 0)).toBe(88 + 2 * LINE);
  });

  it("goes back to what was jumped over, and on from there without a gap", () => {
    // The first ten lines were read, and the last ten stand in the view.
    const start = 226 - 8 - 40 * LINE;
    expect(stepTo(row(10, start), start, 0)).toBe(10 * LINE + start);
    const seen = stops(40, 226, start, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]).slice(1);
    expect(seen.map((lines) => lines[0])).toEqual([10, 19, 28]);
    expect(new Set(seen.flat())).toEqual(new Set(Array.from({ length: 28 }, (_, at) => at + 10)));
  });
});
