import { describe, expect, it } from "vitest";
import { computed, within } from "#test/quick";

const compute = (ms: number) => {
  const until = computed() + ms;
  while (computed() < until);
};

describe("within", () => {
  it("counts what the work computes, and not how long it waited", () => {
    const waiting = new Int32Array(new SharedArrayBuffer(4));
    expect(within(100, () => Atomics.wait(waiting, 0, 0, 300))).toBe("timed-out");
  });

  it("gives work that was slow once another try", () => {
    let tries = 0;
    const work = () => {
      tries += 1;
      if (tries === 1) compute(120);
      return tries;
    };
    expect(within(60, work)).toBe(2);
  });

  it("fails work that is too slow each time", () => {
    expect(() => within(20, () => compute(60))).toThrow(
      /ms of computing at best, and may take 20$/,
    );
  });
});
