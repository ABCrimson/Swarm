import { describe, expect, it } from "vitest";
import {
  type Boundary,
  endingMark,
  foldLine,
  markOf,
  markProps,
  marksOf,
  messageMark,
  newIn,
  onLines,
  pressed,
  rowAt,
  type SpineMark,
} from "#lib/thread/spine";
import { NOT_OVER } from "#lib/thread/step-words";
import { type ThreadTurn, type TurnItem, turnsOf } from "#lib/thread/turns";
import { THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const turnsFor = (name: keyof typeof THREADS) => turnsOf(recording, THREADS[name].id, null);
function turnWith(name: keyof typeof THREADS, holds: (turn: ThreadTurn) => boolean): ThreadTurn {
  const turn = turnsFor(name).findLast(holds);
  if (turn === undefined) throw new Error(`The fixture has no such turn in ${name}`);
  return turn;
}
const settled = turnWith("harmonics", ({ turn, items }) => turn.end !== null && items.length > 1);
type Step = Extract<TurnItem, { readonly kind: "step" }>;
const known = settled.items.find((item): item is Step => item.kind === "step");
if (known === undefined) throw new Error("The turn has no step");
const step = (
  more: Partial<Step> & { readonly took?: number | null; readonly failed?: boolean },
) => {
  const { took = 0, failed = false, ...rest } = more;
  const call = { ...known.call, at: 1000, end: took === null ? null : 1000 + took, failed };
  return { ...known, at: 1000, ...rest, call } satisfies Step;
};

describe("markOf", () => {
  it("is 6 px for a moment, 18 for ten minutes, and no longer for an hour", () => {
    const length = (took: number) => markOf(step({ step: "command", took }), settled)?.length;
    expect(length(0)).toBe(6);
    expect(length(14_000)).toBeCloseTo(11.08, 1);
    expect(length(600_000)).toBe(18);
    expect(length(3_600_000)).toBe(18);
  });

  it.each([
    [{ step: "read", took: 9000 }, "read", 6],
    [{ step: "edit" }, "edit", 10],
    [{ step: "thread" }, "child", 18],
    [{ step: "test", failed: true }, "failure", 12],
  ] as const)("draws %j as %s", (more, kind, length) => {
    expect(markOf(step(more), settled)).toMatchObject({ kind, length, limited: false });
  });

  it("has no mark for what was not run, what the provider refused, and words that still stream", () => {
    expect(markOf(step({ ran: false }), settled)).toBeNull();
    const refused = { kind: "refused", seq: 1, at: 1, tool: "Bash", reason: null } as const;
    expect(markOf(refused, settled)).toBeNull();
    const streams = { kind: "say", seq: Number.MAX_SAFE_INTEGER - 1, at: 1, text: "Now" } as const;
    expect(markOf(streams, settled)).toBeNull();
  });

  it("ends a question where the log says when it was over, and nowhere else", () => {
    const item = turnsFor("backfill")
      .flatMap(({ items }) => items)
      .find((one) => one.kind === "ask");
    if (item?.kind !== "ask") throw new Error("Nobody asks in the fixture");
    const over = (more: Partial<typeof item.request>) =>
      markOf({ ...item, request: { ...item.request, ...more } }, settled);
    const end = { outcome: "allowed", answeredAt: null, end: 9000, outlived: false } as const;
    expect(over({ ...end, answeredAt: 5000 })).toMatchObject({ open: false, end: 5000 });
    expect(over({ ...end, outcome: "denied" })).toMatchObject({ end: 9000 });
    // The end of an allowed command holds its own run, and one that outlived its turn has none.
    expect(over(end)).toMatchObject({ open: false, end: null });
    expect(over({ ...end, outcome: "unanswered", outlived: true })).toMatchObject({ end: null });
    expect(over({ ...end, outcome: "waiting" })).toMatchObject({ open: true, end: null });
  });

  it("goes on while a call runs, and not in a turn that is over", () => {
    const running = step({ step: "command", took: null });
    const open = { ...settled, turn: { ...settled.turn, outcome: "open" as const } };
    expect(markOf(running, open)).toMatchObject({ open: true, end: null, length: 6 });
    expect(markOf(running, settled)).toMatchObject({ open: false, end: null });
  });
});

describe("what the log claims no more of than a row does", () => {
  const ask = turnsFor("backfill")
    .flatMap(({ items }) => items)
    .find((one) => one.kind === "ask");
  if (ask?.kind !== "ask") throw new Error("Nobody asks in the fixture");

  it("has no mark for a call of which nobody knows that it began", () => {
    expect(markOf(step({ ran: null, took: null }), settled)).toBeNull();
  });

  it("draws what a provider did itself by whether it changes something", () => {
    const block = { kind: "block", seq: 5, at: 5, name: "web_search", content: {} } as const;
    expect(markOf({ ...block, reads: true }, settled)).toMatchObject({ kind: "read", length: 6 });
    expect(markOf({ ...block, reads: false }, settled)).toMatchObject({ kind: "call", length: 6 });
  });

  it("has no mark for another model", () => {
    const model = { kind: "model", seq: 5, at: 5, from: null, to: "b", once: false } as const;
    expect(markOf({ ...model, reason: null }, settled)).toBeNull();
  });

  it("closes a question that was answered here, before the log says so", () => {
    const { answer: _, ...rest } = ask;
    const asked = { ...rest, request: { ...rest.request, outcome: "waiting" as const } };
    expect(markOf({ ...asked, answer: null }, settled)?.open).toBe(true);
    expect(markOf({ ...asked, answer: "deny" }, settled)?.open).toBe(false);
  });

  it("lets nothing run in a thread that is over", () => {
    const open = { ...settled, turn: { ...settled.turn, outcome: "open" as const } };
    const over = { killed: false, foreign: false, ended: true, away: false };
    expect(markOf(step({ step: "command", took: null }), open, over)?.open).toBe(false);
  });

  it("lets nothing run while the server is away, and makes no mark anew for the rest", () => {
    const running = { ...settled, items: [step({ step: "command", took: null })], later: [] };
    const open = { ...running, turn: { ...settled.turn, outcome: "open" as const } };
    const runs = (away: boolean) =>
      marksOf([open], () => ({ ...NOT_OVER, away })).some((mark) => mark.open);
    expect([runs(false), runs(true), runs(false)]).toEqual([true, false, true]);
  });

  it("has a mark and a row for a question that was asked after its turn", () => {
    const late = { ...ask, seq: 900_000 };
    const turn = { ...settled, later: [late] };
    expect(marksOf([turn]).at(-1)?.seq).toBe(late.seq);
    expect(rowAt([turn], late.seq)).toEqual({ turn: turn.id, seq: late.seq });
    expect(newIn([settled, turn], { seen: late.seq - 1, at: 1, upTo: late.seq })).toEqual({
      turn: turn.id,
      whole: false,
    });
  });

  it("draws a turn that a kill ended as stopped, also when that is heard later", () => {
    const cut = { ...settled.turn, outcome: "cut", cancelled: false, end: 5, endSeq: 9 } as const;
    const turn = { ...settled, items: [], later: [], turn: cut };
    const kindOf = (killed: boolean) =>
      marksOf([turn], () => ({ killed, foreign: false, ended: true, away: false })).at(-1)?.kind;
    expect(kindOf(false)).toBe("failure");
    expect(kindOf(true)).toBe("stop");
  });
});

describe("the ends of a turn", () => {
  const ended = (more: Partial<ThreadTurn["turn"]>) =>
    endingMark({ ...settled, turn: { ...settled.turn, end: 5000, endSeq: 9, ...more } });

  it.each([
    [
      { outcome: "failed", error: "Boom" },
      { kind: "failure", limited: false, length: 20 },
    ],
    [
      { outcome: "failed", error: "You've hit your usage limit" },
      { kind: "failure", limited: true },
    ],
    [{ outcome: "interrupted" }, { kind: "stop", length: 12 }],
    [{ outcome: "cut", cancelled: true }, { kind: "stop" }],
  ] as const)("%j", (more, mark) => {
    expect(ended(more)).toMatchObject({ seq: 9, at: 5000, ...mark });
  });

  it("is as late as the last thing that has a time where only this window heard it", () => {
    const at = ended({ outcome: "failed", error: "Boom", end: null })?.at;
    expect(at).toBe(Math.max(settled.turn.last, settled.items.at(-1)?.at ?? 0));
  });

  it("says nothing of a turn that finished, and nothing of an end that nobody recorded", () => {
    expect(ended({ outcome: "finished" })).toBeNull();
    expect(ended({ outcome: "lost", end: null, endSeq: null })).toBeNull();
  });

  it("is chosen at once, however long and hostile the error is", () => {
    const started = performance.now();
    for (const words of [
      "hit your ",
      "hit your a",
      "reached your context ",
      "1-",
      "opus 1.",
      " ",
    ]) {
      const error = words.repeat(200_000 / words.length);
      expect(ended({ outcome: "failed", error })).toMatchObject({ limited: false });
    }
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("has no event for a message that was not recorded, and the time of its own for one that was", () => {
    expect(messageMark({ ...settled, prompt: null })).toBeNull();
    // It waited for the turn before its own.
    const waited = { text: "Go", seq: 50, at: 5000, cutFrom: null, own: null };
    const turn = { ...settled.turn, start: 9000 };
    expect(messageMark({ ...settled, turn, prompt: waited })).toMatchObject({
      seq: 50,
      at: 5000,
      kind: "you",
      length: 20,
    });
    const recorded = Object.values(THREADS)
      .flatMap(({ id }) => turnsOf(recording, id, null))
      .flatMap((one) => messageMark(one) ?? []);
    expect(recorded.length).toBeGreaterThan(5);
    for (const { seq, at } of recorded) expect(at).toBe(recording.prompts.get(seq)?.at);
  });
});

describe("markProps", () => {
  it("tells the stylesheet what the mark is, and nothing where there is none", () => {
    const failed = markOf(step({ step: "command", failed: true, took: 0 }), settled);
    expect(markProps(failed, null)).toEqual({
      "data-mark": "failure",
      style: { "--mark": "12px" },
    });
    expect(markProps(null, 0)).toEqual({});
  });

  it("knows an unseen mark only in a thread that was left before", () => {
    const mark = markOf(step({ seq: 50 }), settled);
    expect(markProps(mark, 49)).toHaveProperty("data-new", "");
    expect(markProps(mark, 50)).not.toHaveProperty("data-new");
    expect(markProps(mark, null)).not.toHaveProperty("data-new");
  });
});

describe("marksOf", () => {
  it("is in the order of the transcript, one mark an event, and the same marks for the same turns", () => {
    for (const { id } of Object.values(THREADS)) {
      const turns = turnsOf(recording, id, null);
      const marks = marksOf(turns);
      const seqs = marks.map(({ seq }) => seq);
      for (const turn of turns) {
        const own = marksOf([turn]).map(({ seq }) => seq);
        expect(own).toEqual(own.toSorted((a, b) => a - b));
      }
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(marksOf(turns).every((mark, index) => mark === marks[index])).toBe(true);
    }
  });
});

describe("a closed fold", () => {
  const mark = (kind: SpineMark["kind"], length = 6): { readonly mark: SpineMark } => ({
    mark: { seq: 0, at: 0, kind, length, turn: "t", end: null, open: false, limited: false },
  });

  it("holds any number of marks in six lines around its middle", () => {
    expect([foldLine(0, 1)]).toEqual([0]);
    expect([0, 1, 2].map((index) => foldLine(index, 3))).toEqual([-1, 0, 1]);
    const many = Array.from({ length: 200 }, (_, index) => foldLine(index, 200));
    expect(new Set(many)).toEqual(new Set([-2.5, -1.5, -0.5, 0.5, 1.5, 2.5]));
    expect(many).toEqual(many.toSorted((a, b) => a - b));
  });

  it("shows on each line the mark that matters most", () => {
    const [read, failure, long, short, words] = [
      mark("read"),
      mark("failure", 12),
      mark("call", 14),
      mark("call", 7),
      mark("answer", 3),
    ];
    expect(onLines([read, failure, long], () => 0).get(0)).toBe(failure);
    expect(onLines([failure, read], () => 0).get(0)).toBe(failure);
    expect(onLines([short, words, long], () => 0).get(0)).toBe(long);
    expect(onLines([read, words], (_, index) => index).size).toBe(2);
  });
});

describe("pressed", () => {
  it("goes on at the edge as in the window, keeps the order, and ends at the room it has", () => {
    const at = (distance: number) => pressed(distance, 16, 4000);
    expect(at(0)).toBe(0);
    expect(at(0.01) / 0.01).toBeCloseTo(1, 1);
    expect(at(4000)).toBeCloseTo(16, 3);
    const places = Array.from({ length: 400 }, (_, i) => at(i * 10));
    expect(places).toEqual(places.toSorted((a, b) => a - b));
  });

  it("presses nothing that has room", () => {
    expect(pressed(30, 40, 40)).toBe(30);
  });
});

describe("newIn", () => {
  // Without the message that waits: it stands last and is older than what stands over it.
  const turns = turnsFor("tides").filter(({ items }) => items.length > 0);
  const seqOf = (turn: ThreadTurn | undefined) => turn?.prompt?.seq ?? turn?.turn.seq ?? 0;
  const [first, second] = turns;
  const last = turns.at(-1);
  const all = Number.MAX_SAFE_INTEGER;
  const from = (seen: number, upTo = all): Boundary => ({ seen, at: 1, upTo });

  it("begins with a turn, or inside one", () => {
    expect(newIn(turns, from(seqOf(second) - 1))).toEqual({ turn: second?.id, whole: true });
    expect(newIn(turns, from(seqOf(last)))).toEqual({ turn: last?.id, whole: false });
  });

  it("is nowhere when all was seen, when nothing was, and over the first turn", () => {
    const end = marksOf(turns).at(-1)?.seq ?? 0;
    expect(newIn(turns, from(end))).toBeNull();
    expect(newIn(turns, from(0))).toBeNull();
    expect(newIn(turns, from(seqOf(first) - 1))).toBeNull();
  });

  it("begins with how a turn ended, where its steps were seen", () => {
    if (first === undefined || last === undefined) throw new Error("The fixture has no two turns");
    const endSeq = (last.items.at(-1)?.seq ?? 0) + 1;
    const ended = { ...last.turn, outcome: "failed", error: "Boom", end: 9000, endSeq } as const;
    const failed = [first, { ...last, turn: ended }];
    expect(newIn(failed, from(endSeq - 1))).toEqual({ turn: last.id, whole: false });
    expect(newIn(failed, from(endSeq))).toBeNull();
    expect(newIn(failed, from(endSeq - 1, endSeq - 1))).toBeNull();
  });

  it("looks past this window's own message, which stands where it was sent", () => {
    if (first === undefined || last === undefined) throw new Error("The fixture has no two turns");
    const turn = { ...first.turn, seq: all };
    const sent = { ...first, id: "own", items: [], prompt: null, turn };
    expect(newIn([first, sent, last], from(seqOf(last) - 1, seqOf(last)))).toEqual({
      turn: last.id,
      whole: true,
    });
  });

  it("does not take for new what comes while the thread is open", () => {
    const seen = seqOf(last) - 1;
    expect(newIn(turns, from(seen, seen))).toBeNull();
  });
});

describe("rowAt", () => {
  const turns = Object.values(THREADS).flatMap(({ id }) => turnsOf(recording, id, null));

  it("finds the row of an event, and that of its call for a result", () => {
    const calls = turns.flatMap(({ id, items }) =>
      items.flatMap((item) => (item.kind === "step" ? [{ id, call: item.call }] : [])),
    );
    for (const { id, call } of calls.slice(0, 40)) {
      expect(rowAt(turns, call.seq)).toEqual({ turn: id, seq: call.seq });
      if (call.endSeq !== null)
        expect(rowAt(turns, call.endSeq)).toEqual({ turn: id, seq: call.seq });
    }
    expect(calls.length).toBeGreaterThan(40);
    expect(rowAt(turns, -1)).toBeNull();
  });

  it("finds the one row of a message that no turn answered, also for its end", () => {
    const [one] = turns.filter(({ prompt }) => prompt?.seq != null);
    if (one?.prompt?.seq == null) throw new Error("No message");
    const turn = { ...one.turn, outcome: "open", endSeq: 9_999_999 } as const;
    const unsent = { ...one, unstarted: "unsent", items: [], later: [], turn } as const;
    expect(rowAt([unsent], 9_999_999)).toEqual({ turn: one.id, seq: one.prompt.seq });
    expect(endingMark({ ...unsent, turn: { ...turn, end: 5 } })).toBeNull();
  });

  it("finds a row that is drawn for how a turn began and how it ended", () => {
    let ends = 0;
    for (const one of turns) {
      const { prompt, turn, items, unstarted } = one;
      if (prompt?.seq != null) {
        expect(rowAt(turns, prompt.seq)?.seq).toBe(prompt.seq);
        expect(rowAt([one], turn.seq)?.seq).toBe(prompt.seq);
      }
      if (turn.endSeq === null || unstarted !== null || items.length === 0) continue;
      ends += 1;
      const rows = [...marksOf([one]), ...items].map(({ seq }) => seq);
      expect(rows).toContain(rowAt(turns, turn.endSeq)?.seq);
    }
    expect(ends).toBeGreaterThan(5);
  });
});
