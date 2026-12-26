import { describe, expect, it } from "vitest";
import { stepOn } from "#lib/thread/read-on";

const LINE = 21;
/** `count` lines from `top` on. */
const text = (count: number, top = 0) => ({ top, bottom: top + count * LINE });

/** The numbers of the lines that stand whole in the view at each stop, from the first press to the last. */
function stops(count: number, view: { top: number; bottom: number }, top: number): number[][] {
  const seen: number[][] = [];
  let at = top;
  for (let press = 0; press < 200; press++) {
    seen.push(
      Array.from({ length: count }, (_, line) => line).filter(
        (line) => at + line * LINE >= view.top - 0.5 && at + (line + 1) * LINE <= view.bottom + 0.5,
      ),
    );
    const step = stepOn(text(count, at), view, LINE);
    if (step === 0) return seen;
    // A scroller stops where its last line stands at its foot, with 8 px of padding.
    at -= Math.min(step, at + count * LINE + 8 - view.bottom);
  }
  throw new Error("It never ends");
}

describe("stepOn", () => {
  it.each([
    [6, 61],
    [6, 85],
    [17, 122],
    [40, 226],
    [40, 45],
  ])("shows each of %i lines whole at some stop in a view of %i px", (count, height) => {
    const seen = stops(count, { top: 0, bottom: height }, 8);
    expect(new Set(seen.flat()).size).toBe(count);
  });

  it("takes two presses for six lines where two and part of a third are in view", () => {
    expect(stops(6, { top: 0, bottom: 61 }, 8)).toEqual([
      [0, 1],
      [2, 3],
      [4, 5],
    ]);
  });

  it("leaves the last line that was read on top where more than three were", () => {
    // 8 px, ten lines and 8 px of the eleventh.
    expect(stepOn(text(17, 8), { top: 0, bottom: 226 }, LINE)).toBe(8 + 9 * LINE);
    expect(stepOn(text(17, 8), { top: 0, bottom: 80 }, LINE)).toBe(8 + 3 * LINE);
  });

  it("brings a text that is still below the view to its top", () => {
    expect(stepOn(text(6, 300), { top: 0, bottom: 146 }, LINE)).toBe(300);
    expect(stepOn(text(6, 88), { top: 0, bottom: 146 }, LINE)).toBe(88 + 2 * LINE);
  });

  it("goes on by a line in a view that is lower than one", () => {
    expect(stepOn(text(6), { top: 0, bottom: 12 }, LINE)).toBe(LINE);
    expect(stepOn(text(6, -3 * LINE), { top: 0, bottom: 12 }, LINE)).toBe(LINE);
  });

  it("stays where the last line stands whole, and goes back to it from beyond", () => {
    expect(stepOn(text(6, -65), { top: 0, bottom: 61 }, LINE)).toBe(0);
    // What an engine rounds is no line that is missing.
    expect(stepOn(text(6, -64.6), { top: 0, bottom: 61 }, LINE)).toBe(0);
    expect(stepOn(text(6, -200), { top: 0, bottom: 146 }, LINE)).toBe(6 * LINE - 200 - LINE);
  });
});
