import { describe, expect, it } from "vitest";
import { contextOf, turnsOf } from "#lib/thread/turns";
import { costLine, modelName, remaining, took } from "#lib/thread/words";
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

describe("modelName", () => {
  it.each([
    ["claude-opus-5-6", "Opus 5.6"],
    ["claude-haiku-5-5-20261001", "Haiku 5.5"],
    ["claude-sonnet-6", "Sonnet 6"],
    ["gpt-6-astra", "GPT-6 Astra"],
    ["gpt-5.4", "GPT-5.4"],
    // What it cannot read it does not change.
    ["claude-opus-5-6[1m]", "claude-opus-5-6[1m]"],
    ["my-own-model", "my-own-model"],
  ])("%s", (id, name) => expect(modelName(id)).toBe(name));
});

describe("costLine", () => {
  const recording = threadRecording();
  const line = (id: string) => costLine(turnsOf(recording, id, null), contextOf(recording, id));

  it("says what each provider reported, and no price that none did", () => {
    expect(line(THREADS.tides.id)).toBe("$0.20 So Far");
    expect(line(THREADS.harmonics.id)).toBe("24k Of 400k Tokens, No Price Reported");
    expect(costLine([], null)).toBe("The Price Shows When The Turn Ends");
  });

  it("calls the price of a thread that has ended its whole price", () => {
    const turns = turnsOf(recording, THREADS.tides.id, null);
    expect(costLine(turns, null, null, true)).toBe("$0.20 In Total");
    const torn = turns.map((turn) => ({ ...turn, number: null }));
    expect(costLine(torn, null, null, true)).toBe("$0.20 In What Is Loaded");
  });

  it("promises no price where the thread has ended, or the provider reports none", () => {
    const open = turnsOf(recording, THREADS.writer.id, null);
    expect(costLine(open, null, true)).toBe("The Price Shows When The Turn Ends");
    expect(costLine(open, null, true, true)).toBe("No Price Reported");
    expect(costLine([], null, null, true)).toBe("No Price Reported");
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
