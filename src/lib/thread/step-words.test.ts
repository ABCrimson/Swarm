import { describe, expect, it } from "vitest";
import { briefWords, endingOf, eventWords, NOT_OVER, overIn } from "#lib/thread/step-words";
import { type ThreadTurn, type TurnItem, turnsOf } from "#lib/thread/turns";
import { THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const all = Object.values(THREADS).flatMap(({ id }) => turnsOf(recording, id, null));
const [turn] = all;
if (turn === undefined) throw new Error("The fixture has no turn");
const said = (text: string): ThreadTurn => ({
  ...turn,
  items: [{ kind: "say", seq: 7, at: 7, text }],
});

describe("eventWords", () => {
  it("has a line for every event of every thread, and one line only", () => {
    for (const one of all) {
      for (const { seq } of one.items) {
        const words = eventWords(one, seq, null);
        expect(words).toMatch(/\S/);
        expect(words).not.toMatch(/\n/);
      }
    }
  });

  it("knows no event that is not of the turn", () => {
    expect(eventWords(turn, -1, null)).toBeNull();
  });

  it("leaves out the marks of Markdown, and spells what cannot be seen", () => {
    expect(eventWords(said("## Done\n\n- **One** `two`\u202E"), 7, null)).toBe(
      "Done - One two\\u202E",
    );
  });

  it.each([
    ["Look at `formatMoney`.", "Look at formatMoney."],
    [
      "It works offline (`public/sw.js` caches it), **always**.",
      "It works offline (public/sw.js caches it), always.",
    ],
    ["Write it in C# 13, not F#.", "Write it in C# 13, not F#."],
    ["Run `ls | wc -l > out.txt` and *read* it", "Run ls | wc -l > out.txt and read it"],
    ["cat a.txt \\\n  | sort > b.txt", String.raw`cat a.txt \\ | sort > b.txt`],
    ["2 * 3 * 4, src/*.ts, lib/*.ts and #12", "2 * 3 * 4, src/*.ts, lib/*.ts and #12"],
    ["Spread `f(**a)` into `g(**b)`", "Spread f(**a) into g(**b)"],
    ["**Read `a.ts` first**, then go", "Read a.ts first, then go"],
    ["Look in src/**/test/**/x.ts now", "Look in src/**/test/**/x.ts now"],
    ["Not **/node_modules/**, lib/** or a.**b**", "Not **/node_modules/**, lib/** or a.**b**"],
    ["2**3**4 and 1.**2**", "2**3**4 and 1.**2**"],
    ["***Very*** well, **bold**text and **/etc/hosts**.", "Very well, boldtext and /etc/hosts."],
    ["# Plan\n> ## Quoted\n* One\n\n---\n\n```ts\nlet a = 1;\n```", "Plan Quoted One let a = 1;"],
    ["| Page | Reads |\n|---|---:|\n| One | 1,204 |", "Page Reads One 1,204"],
  ])("takes the marks of Markdown away and nothing that was meant: %j", (text, words) => {
    expect(eventWords(said(text), 7, null)).toBe(words);
    if (turn.prompt === null) throw new Error("No message");
    const asked = { ...turn, prompt: { ...turn.prompt, seq: 7, text } };
    expect(eventWords(asked, 7, null)).toBe(words);
  });

  it("has a line for a text that is nothing but marks, or that begins far down", () => {
    expect(eventWords(said("***"), 7, null)).toBe("***");
    expect(eventWords(said(`${"\n".repeat(500)}Done`), 7, null)).toBe("Done");
  });

  it.each(["say", "think"] as const)("says of a %s that not all of it is here", (kind) => {
    const words = (more: object) =>
      eventWords(
        { ...turn, items: [{ kind, seq: 7, at: 7, text: "One. Two.", ...more }] },
        7,
        null,
      );
    expect(words({})).toBe("One. Two.");
    expect(words({ breaks: [5] })).toBe("One. Two., Words May Be Missing");
    expect(words({ cut: true })).toBe("One. Two., Cut Off");
  });

  it("does not say that you were asked what Swarm declined by itself", () => {
    const items = all.flatMap((one) => one.items);
    const ask = items.find((item) => item.kind === "ask");
    if (ask?.kind !== "ask") throw new Error("Nobody asks in the fixture");
    const words = (note: string | null) => {
      const request = { ...ask.request, outcome: "denied", by: "provider", note } as const;
      return eventWords({ ...turn, items: [{ ...ask, seq: 7, request }] }, 7, null);
    };
    expect(words("Another Question Waits")).toMatch(/^Declined By Swarm: \S/);
    expect(words(null)).toMatch(/^Asked You: \S/);
  });

  it("reads 400 letters of a text, however long and hostile it is", () => {
    const started = performance.now();
    for (const letter of ["#", " ", "`#", "a"]) {
      expect((eventWords(said(letter.repeat(200_000)), 7, null) ?? "").length).toBeLessThan(500);
    }
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("says who a question was for, and how a turn ended that did not finish", () => {
    const asked = all.find(({ items }) => items.some(({ kind }) => kind === "ask"));
    const ask = asked?.items.find(({ kind }) => kind === "ask");
    if (asked === undefined || ask === undefined) throw new Error("Nobody asks in the fixture");
    expect(eventWords(asked, ask.seq, null)).toMatch(/^Ask(s|ed) You: \S/);
    const failed = (error: string): ThreadTurn => ({
      ...turn,
      unstarted: null,
      turn: { ...turn.turn, outcome: "failed", error, end: 9000, endSeq: 9 },
    });
    expect(eventWords(failed("Boom"), 9, null)).toBe("The Turn Ended With An Error");
    // It waits, and is not broken.
    expect(eventWords(failed("You've hit your usage limit"), 9, null)).toBe(
      "A Provider's Limit Ended This Turn",
    );
  });

  it.each([
    ["The Session Was Stopped", "Not Sent. The Session Was Stopped"],
    [null, "Not Sent"],
  ])("does not say that a turn ended where a message was never sent: %s", (error, words) => {
    const unsent: ThreadTurn = {
      ...turn,
      unstarted: "unsent",
      items: [],
      turn: { ...turn.turn, outcome: "open", endSeq: 9, error },
    };
    expect(eventWords(unsent, 9, null)).toBe(words);
  });

  it("claims no more of a call than its row does", () => {
    const known = all
      .flatMap(({ items }) => items)
      .find((item) => item.kind === "step" && item.step === "command");
    if (known?.kind !== "step") throw new Error("The fixture has no command");
    const call = { ...known.call, name: "Bash", input: { command: "make\nmake check" } };
    const words = (more: Partial<typeof known.call>, ran: boolean | null, content?: unknown) => {
      const result = () => content;
      const item = { ...known, seq: 7, ran, result, call: { ...call, ...more } };
      return eventWords({ ...turn, items: [item] }, 7, null);
    };
    expect(words({ end: 9, failed: false }, true)).toBe("Ran make, 1 More Line");
    expect(words({ end: 9, failed: true }, true)).toBe("Ran make, 1 More Line, Failed");
    const stopped = "[Tool call stopped while running: by you]";
    expect(words({ end: 9, failed: true }, true, stopped)).toBe("Ran make, 1 More Line, Stopped");
    // It may have been stopped before it began, and then nothing failed.
    expect(words({ end: 9, failed: true }, false)).toBe("Not Run make, 1 More Line");
    expect(words({ end: null, failed: false }, null)).toBe("Requested make, 1 More Line");
  });

  it("has a word or two for what waited or failed, and none for the rest", () => {
    const brief = (item: TurnItem) => briefWords({ ...turn, items: [item] }, item.seq);
    const items = all.flatMap((one) => one.items);
    const ask = items.find((item) => item.kind === "ask");
    const call = items.find((item) => item.kind === "step");
    if (ask?.kind !== "ask" || call?.kind !== "step") throw new Error("Too few items");
    expect(brief(ask)).toMatch(/^Ask(s|ed) You$/);
    const request = { ...ask.request, by: "provider", note: "Another Question Waits" } as const;
    expect(brief({ ...ask, request })).toBe("Declined");
    const ended = (failed: boolean, result: unknown) =>
      brief({ ...call, ran: true, result: () => result, call: { ...call.call, end: 9, failed } });
    expect(ended(true, "Exit code 1")).toBe("Failed");
    expect(ended(true, "[Tool call stopped while running: by you]")).toBe("Stopped");
    expect(ended(false, "ok")).toBeNull();
    expect(brief({ kind: "say", seq: 7, at: 7, text: "Done" })).toBeNull();
  });

  it("says of a call without a result that it began once its thread is over", () => {
    const open: ThreadTurn = { ...turn, turn: { ...turn.turn, outcome: "open" } };
    const known = all.flatMap(({ items }) => items).find((item) => item.kind === "step");
    if (known?.kind !== "step") throw new Error("The fixture has no step");
    const call = { ...known.call, name: "Bash", input: { command: "make" }, end: null };
    const one: ThreadTurn = {
      ...open,
      items: [{ ...known, step: "command", seq: 7, ran: true, call }],
    };
    expect(eventWords(one, 7, null)).toBe("Running make");
    expect(eventWords(one, 7, null, { ...NOT_OVER, ended: true })).toBe("Began make");
  });

  it("does not call a message unsent that the provider may have", () => {
    const lost: ThreadTurn = { ...turn, unstarted: "lost", items: [] };
    const words = { ...lost, turn: { ...lost.turn, endSeq: 9, error: null } };
    expect(eventWords(words, 9, null)).toMatch(/^Swarm Does Not Know Whether The Agent Received/);
  });
});

describe("endingOf", () => {
  const cut: ThreadTurn = {
    ...turn,
    unstarted: null,
    turn: { ...turn.turn, outcome: "cut", cancelled: false, error: null, end: 1 },
  };

  it("takes a turn that a kill ended for stopped, and one whose process ended for a failure", () => {
    expect(endingOf(cut, NOT_OVER)?.tone).toBe("fail");
    expect(endingOf(cut, { ...NOT_OVER, killed: true })).toMatchObject({
      tone: "stop",
      words: expect.stringMatching(/^Stopped At /),
    });
  });

  it("says of whoever cancelled it that it was you, but not where a worker killed it", () => {
    const cancelled = { ...cut, turn: { ...cut.turn, cancelled: true } };
    expect(endingOf(cancelled, NOT_OVER)?.words).toMatch(/^Stopped By You At /);
    const by = { ...NOT_OVER, killed: true, foreign: true, ended: true };
    expect(endingOf(cancelled, by)?.words).toMatch(/^Stopped At /);
  });
});

describe("overIn", () => {
  it("knows of a thread that nobody killed nothing but whether it is over", () => {
    const { id } = THREADS.harmonics;
    const [one] = turnsOf(recording, id, null);
    if (one === undefined) throw new Error("It has no turn");
    expect(overIn(recording, id, false)(one)).toEqual(NOT_OVER);
    expect(overIn(null, id, true)(one)).toEqual({ ...NOT_OVER, ended: true });
  });
});
