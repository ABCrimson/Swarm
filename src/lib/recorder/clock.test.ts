// Whole local steps of time where the clocks change.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clock, DAY_MS, day, nextStep, onStep } from "#lib/recorder/clock";

beforeEach(() => {
  vi.stubEnv("TZ", "America/Chicago");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Every tick from `from` on, as the ruler asks for them. */
function ticks(from: string, step: number, count: number): string[] {
  const found: string[] = [];
  let at = new Date(from).getTime() - 1;
  while (found.length < count) {
    at = nextStep(at + 1, step);
    expect(onStep(at, step)).toBe(true);
    found.push(`${day(at)} ${clock(at)}`);
  }
  return found;
}

describe("nextStep", () => {
  it("gives every midnight across both changes of the clock", () => {
    expect(ticks("2026-03-08T00:00:00", DAY_MS, 3)).toEqual([
      "Mar 8 00:00",
      "Mar 9 00:00",
      "Mar 10 00:00",
    ]);
    expect(ticks("2026-11-01T00:00:00", DAY_MS, 3)).toEqual([
      "Nov 1 00:00",
      "Nov 2 00:00",
      "Nov 3 00:00",
    ]);
  });

  it("gives every sixth hour of the days the clocks change", () => {
    const step = DAY_MS / 4;
    const hours = ["00:00", "06:00", "12:00", "18:00"];
    for (const date of ["2026-03-08", "2026-11-01"]) {
      expect(ticks(`${date}T00:00:00`, step, 4).map((words) => words.slice(-5))).toEqual(hours);
    }
  });

  it("goes through every hour there is, and never stands still", () => {
    expect(ticks("2026-03-08T00:00:00", DAY_MS / 24, 4).map((words) => words.slice(-5))).toEqual([
      "00:00",
      "01:00",
      "03:00",
      "04:00",
    ]);
    const autumn = ticks("2026-11-01T00:00:00", DAY_MS / 24, 5);
    expect(autumn.map((words) => words.slice(-5))).toEqual([
      "00:00",
      "01:00",
      "01:00",
      "02:00",
      "03:00",
    ]);
  });
});
