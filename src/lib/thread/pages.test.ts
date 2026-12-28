import { describe, expect, it } from "vitest";
import { PAGE_TURNS, paged, pagesOf, type TurnPage } from "#lib/thread/pages";
import { type ThreadTurn, turnsOf } from "#lib/thread/turns";
import { THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const [first] = turnsOf(recording, THREADS.harmonics.id, null);
const turnOf = (id: number): ThreadTurn => {
  if (first === undefined) throw new Error("No turn");
  return { ...first, id: `turn-${id}`, turn: { ...first.turn, id: `turn-${id}` } };
};
const all = Array.from({ length: 100 }, (_, id) => turnOf(id));
const ids = (pages: readonly TurnPage[]) => pages.map((page) => page.map(({ turn }) => turn.id));

describe("paged", () => {
  const rowsOf = (count: number) => Array.from({ length: count }, (_, id) => ({ id, open: false }));
  const nameOf = ({ id }: { readonly id: number }) => `${id}`;

  it("costs a row that comes, or that changes, its own page alone", () => {
    const before = paged(rowsOf(100), 40, nameOf);
    expect(before.map(({ length }) => length)).toEqual([40, 40, 20]);
    // Each row is made anew, and says the same.
    expect(paged(rowsOf(100), 40, nameOf, before)).toBe(before);
    const longer = paged(rowsOf(101), 40, nameOf, before);
    expect(longer.map((page, index) => page === before[index])).toEqual([true, true, false]);
    const opened = rowsOf(100).map((row) => (row.id === 50 ? { ...row, open: true } : row));
    const other = paged(opened, 40, nameOf, before);
    expect(other.map((page, index) => page === before[index])).toEqual([true, false, true]);
  });
});

describe("pagesOf", () => {
  it("keeps every page but the one in which a turn changed", () => {
    const before = pagesOf(all, recording);
    expect(before.flat().map(({ turn }) => turn)).toEqual(all);
    const after = pagesOf([...all.slice(0, -1), turnOf(99)], recording, before);
    expect(after.slice(0, -1).every((page, index) => page === before[index])).toBe(true);
    expect(after.at(-1)).not.toBe(before.at(-1));
  });

  it("leaves each turn on its page when turns come after them and are loaded before them", () => {
    const middle = pagesOf(all.slice(40, 50), recording);
    const longer = pagesOf(all.slice(40), recording, middle);
    expect(ids(longer)[0]).toEqual(ids([all.slice(40, 40 + PAGE_TURNS).map(asPageTurn)])[0]);
    const whole = pagesOf(all, recording, longer);
    expect(ids(whole).slice(-ids(longer).length)).toEqual(ids(longer));
    // Only the first of them has another turn before it now.
    expect(whole.slice(1 - longer.length)).toEqual(longer.slice(1));
    expect(whole.at(-1)).toBe(longer.at(-1));
    expect(whole.flat().map(({ turn }) => turn)).toEqual(all);
    expect(Math.max(...whole.map((page) => page.length))).toBeLessThanOrEqual(PAGE_TURNS);
  });

  it("says of the first turn only that it may go on before what is loaded", () => {
    const lane = recording.lanes.get(THREADS.harmonics.id);
    if (lane === undefined) throw new Error("No lane");
    const cut = {
      ...recording,
      earlier: true,
      lanes: new Map([[THREADS.harmonics.id, { ...lane, spawn: null }]]),
    };
    const turns = turnsOf(recording, THREADS.harmonics.id, null);
    const partial = (log: typeof recording) =>
      pagesOf(turns, log)
        .flat()
        .map((one) => one.partial);
    expect(partial(cut)).toEqual(turns.map((_, index) => index === 0));
    expect(partial(recording)).not.toContain(true);
  });

  it("says so of any turn whose thread may have more in a part that could not be read", () => {
    const turns = turnsOf(recording, THREADS.harmonics.id, null);
    const last = turns.at(-1)?.turn;
    if (turns.length < 2 || last === undefined) throw new Error("Too few turns");
    const tear = {
      from: last.start,
      to: last.last,
      fromSeq: last.lastSeq - 1,
      toSeq: last.lastSeq,
    };
    const partial = pagesOf(turns, { ...recording, tears: [tear] })
      .flat()
      .map((one) => one.partial);
    expect(partial.at(-1)).toBe(true);
    // And of every turn while nothing of the log is read.
    expect(
      pagesOf(turns, null)
        .flat()
        .every((one) => one.partial),
    ).toBe(true);
  });
});

const asPageTurn = (turn: ThreadTurn) => ({ turn, previous: null, partial: false });
