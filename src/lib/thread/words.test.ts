import { describe, expect, it } from "vitest";
import type { PermissionRequest } from "#lib/recorder/recording";
import { contextOf, turnsOf } from "#lib/thread/turns";
import { costLine, endedWords, modelName, remaining, took } from "#lib/thread/words";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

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

describe("endedWords", () => {
  const [known] = threadRecording().requests.values();
  const ended = (more: Partial<PermissionRequest>, provider: string | null = "codex") => {
    if (known === undefined) throw new Error("The fixture has no request");
    const end = new Date(2026, 11, 24, 7, 5).getTime();
    return endedWords({ ...known, end, note: null, ...more }, provider);
  };
  it.each([
    [{ by: "user", outcome: "allowed" }, "Allowed By You At 07:05"],
    [{ by: "user", outcome: "denied" }, "Denied By You At 07:05"],
    [
      { by: "user", outcome: "denied", note: "Not\u202E Now" },
      "Denied By You At 07:05: Not\\u202E Now",
    ],
    // Whoever wrote it on two lines reads it on two.
    [
      { by: "user", outcome: "denied", note: "Not Now.\nUse \u202EThe Copy" },
      "Denied By You At 07:05: Not Now.\nUse \\u202EThe Copy",
    ],
    [{ by: "timeout", outcome: "timedOut" }, "Nobody Answered. Codex Denied It At 07:05"],
    [{ by: "provider", outcome: "abandoned" }, "Withdrawn By Codex At 07:05"],
    [
      { by: "provider", outcome: "abandoned", note: "Two Calls Share One Id" },
      "Declined By Swarm At 07:05: Two Calls Share One Id",
    ],
    [{ by: "turn_cancelled", outcome: "abandoned" }, "The Turn Was Stopped Before An Answer"],
    [{ by: "turn_ended", outcome: "abandoned" }, "The Turn Ended Before An Answer"],
    [{ by: "session_closed", outcome: "abandoned" }, "The Agent's Process Ended Before An Answer"],
    [{ by: null, outcome: "waiting", end: null }, null],
  ] as const)("%j", (more, words) => expect(ended(more)).toBe(words));

  it("names no provider that is not known", () => {
    expect(ended({ by: "provider", outcome: "abandoned" }, null)).toBe(
      "Withdrawn By The Provider At 07:05",
    );
  });
});

describe("costLine", () => {
  const recording = threadRecording();
  const line = (id: string) => costLine(turnsOf(recording, id, null), contextOf(recording, id));

  it("says what each provider reported, and no price that none did", () => {
    expect(line(THREADS.tides.id)).toBe("$0.20 So Far");
    expect(line(THREADS.harmonics.id)).toBe("24k Of 400k Tokens, No Price Reported");
    expect(costLine([], null)).toBe("The Price Shows When The Turn Ends");
  });

  it("knows the whole price beside a message that was never sent, which is no turn", () => {
    const turns = turnsOf(recording, THREADS.tides.id, null);
    const [first] = turns;
    if (first === undefined) throw new Error("The fixture has no turn");
    const unsent = { ...first, id: "x", number: null, unstarted: "unsent" as const };
    expect(costLine([...turns, unsent], null)).toBe("$0.20 So Far");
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

  it("promises no price of a thread whose only message was withdrawn", () => {
    const [first] = turnsOf(recording, THREADS.compactor.id, null);
    if (first?.unstarted !== "waiting") throw new Error("Nothing waits");
    expect(costLine([first], null)).toBe("The Price Shows When The Turn Ends");
    const turn = { ...first.turn, end: NOW };
    expect(costLine([{ ...first, turn, unstarted: "unsent" }], null)).toBe("No Price Reported");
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
