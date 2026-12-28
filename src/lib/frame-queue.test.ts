import { beforeEach, describe, expect, it, vi } from "vitest";
import { FrameQueue } from "#lib/frame-queue";

let clock = 0;
let hidden = false;

beforeEach(() => {
  vi.useFakeTimers();
  clock = 0;
  hidden = false;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
    hidden ? "hidden" : "visible",
  );
});

/** A queue that keeps what it handed on, each item in `cost` ms. */
function queueOf(cost = 0) {
  const got: number[] = [];
  const queue = new FrameQueue<number>((item) => {
    got.push(item);
    clock += cost;
  });
  return { queue, got };
}

describe("FrameQueue", () => {
  it("hands on at once what comes alone, and in one pass a frame what comes in a burst", () => {
    const { queue, got } = queueOf();
    for (let item = 0; item < 40; item++) queue.push(item);
    expect(got).toEqual([0]);
    vi.advanceTimersToNextFrame();
    expect(got).toEqual(Array.from({ length: 40 }, (_, item) => item));
  });

  it("goes on a frame at a time while things come, and at once after a frame without one", () => {
    const { queue, got } = queueOf();
    queue.push(0);
    for (let frame = 1; frame <= 5; frame++) {
      queue.push(2 * frame - 1);
      queue.push(2 * frame);
      expect(got).toHaveLength(2 * frame - 1);
      vi.advanceTimersToNextFrame();
      expect(got).toHaveLength(2 * frame + 1);
    }
    vi.advanceTimersToNextFrame();
    queue.push(11);
    expect(got.at(-1)).toBe(11);
  });

  it("leaves the rest of a long burst to the next frame", () => {
    const { queue, got } = queueOf(3);
    for (let item = 0; item < 8; item++) queue.push(item);
    vi.advanceTimersToNextFrame();
    expect(got).toEqual([0, 1, 2, 3]);
    vi.advanceTimersToNextFrame();
    expect(got).toEqual([0, 1, 2, 3, 4, 5, 6]);
    queue.push(8);
    queue.flush();
    expect(got).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("hands on more in a frame that came late, so that the rest does not grow", () => {
    const { queue, got } = queueOf(2);
    for (let item = 0; item < 100; item++) queue.push(item);
    clock = 100;
    vi.advanceTimersToNextFrame();
    // A quarter of 100 ms, where 8 ms would be 4 of them.
    expect(got).toHaveLength(1 + 13);
    clock = 1000;
    for (let item = 0; item < 100; item++) queue.push(item);
    // What came first has waited for a second now: half of the time, and 100 ms at most.
    vi.advanceTimersToNextFrame();
    expect(got).toHaveLength(14 + 50);
  });

  it("takes half of the time for what is more than a quarter of a second late, until that is told", () => {
    const { queue, got } = queueOf(2);
    for (let item = 0; item < 60; item++) queue.push(item);
    const passAt = (at: number): number => {
      const before = got.length;
      clock = at;
      vi.advanceTimersToNextFrame();
      return got.length - before;
    };
    expect(passAt(120)).toBe(15);
    expect(passAt(240)).toBe(15);
    expect(passAt(300)).toBe(15);
    for (let item = 0; item < 60; item++) queue.push(item);
    expect(passAt(400)).toBe(14 + 11);
    expect(passAt(540)).toBe(18);
  });

  it("keeps nothing back on a hidden page, nor in a window that gets no frame", () => {
    const { queue, got } = queueOf();
    vi.stubGlobal("requestAnimationFrame", () => 1);
    queue.push(0);
    queue.push(1);
    expect(got).toEqual([0]);
    vi.advanceTimersByTime(250);
    expect(got).toEqual([0, 1]);
    queue.push(2);
    hidden = true;
    queue.push(3);
    expect(got).toEqual([0, 1, 2, 3]);
  });
});
