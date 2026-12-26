import { describe, expect, it } from "vitest";
import { contextOf, turnsOf } from "#lib/thread/turns";
import { costLine, remaining, took } from "#lib/thread/words";
import { THREADS, threadRecording } from "#test/threads-fixture";

describe("remaining", () => {
  it.each([
    [249_647, "4 min 09 s"],
    [59_999, "59 s"],
    [0, "0 s"],
    [-5000, "0 s"],
  ])("%i ms", (ms, words) => expect(remaining(ms)).toBe(words));
});

describe("took", () => {
  it.each([
    [35_400, "35 s"],
    [252_000, "4 min 12 s"],
    [59_700, "1 min"],
    [3_900_000, "1 h 5 min"],
    [7_200_000, "2 h"],
  ])("%i ms", (ms, words) => expect(took(ms)).toBe(words));
});

describe("costLine", () => {
  const recording = threadRecording();
  const line = (id: string) => costLine(turnsOf(recording, id, null), contextOf(recording, id));

  it("says what each provider reported, and no price that none did", () => {
    expect(line(THREADS.tides.id)).toBe("$0.20 So Far");
    expect(line(THREADS.harmonics.id)).toBe("24k Of 400k, No Price Reported");
    expect(costLine([], null)).toBe("Priced At The End");
  });

  it("promises no price where the provider reports none", () => {
    expect(costLine([], null, false)).toBe("No Price Reported");
  });

  it("does not call a part the whole", () => {
    const [first, ...rest] = turnsOf(recording, THREADS.tides.id, null);
    if (first === undefined) throw new Error("No turn");
    const torn = [first, ...rest.map((turn) => ({ ...turn, number: null }))];
    expect(costLine(torn, null)).toBe("$0.20 In What Is Loaded");
    const turns = turnsOf(recording, THREADS.tides.id, null).map((turn) => ({
      ...turn,
      number: null,
    }));
    expect(costLine(turns, null)).toBe("$0.20 In What Is Loaded");
  });
});
