// The record beside a thread: which of its events is a mark, how long that mark
// is, and where the marks that are out of sight stand. A row draws its own mark
// (spine.css), so it cannot stand beside another. Pure.

import { askedOf } from "#lib/recorder/evidence";
import { type PermissionRequest, waitedUntil } from "#lib/recorder/recording";
import { endingOf, NOT_OVER, type Over } from "#lib/thread/step-words";
import { askedAt, type ThreadTurn, type TurnItem } from "#lib/thread/turns";
import { took } from "#lib/thread/words";

/** `read` is whatever takes no time: a reading, a search, a thought. */
export type MarkKind =
  "you" | "read" | "call" | "edit" | "failure" | "answer" | "wait" | "child" | "stop";

export interface SpineMark {
  readonly seq: number;
  readonly at: number;
  readonly kind: MarkKind;
  /** In px: 20 for a bar, 6 to 18 for a call by how long it took, 3 for words. */
  readonly length: number;
  readonly turn: string;
  /** When it was over; null for what takes no time and for what is not over. */
  readonly end: number | null;
  /** A call that runs, a question that waits. */
  readonly open: boolean;
  /** Of a failure: only a provider's limit, which is a wait and nothing broken. */
  readonly limited: boolean;
}

/** How long it took, from one second on; null for less, and where nobody knows. */
export const lastedOf = ({ at, end }: SpineMark): string | null =>
  end === null || end - at < 1000 ? null : took(end - at);

const BAR = 20;
const WORDS = 3;
const MOMENT = 6;
const LONGEST = 18;

/** 6 px for a moment, 18 for ten minutes and more, on a scale of logarithms. */
function lengthOf(ms: number): number {
  const seconds = Math.max(0, ms) / 1000;
  return MOMENT + (LONGEST - MOMENT) * Math.min(1, Math.log1p(seconds) / Math.log(601));
}

/** Text that still streams has no event yet: `turnsOf` puts it after every seq there is. */
const isRecorded = (seq: number): boolean => seq < Number.MAX_SAFE_INTEGER / 2;

type Ask = Extract<TurnItem, { readonly kind: "ask" }>;

/** Whether nobody is known to have answered it, here or elsewhere. */
const isOpen = ({ request, answer }: Ask): boolean => askedOf(request, answer) === "open";

/** When a wait was over, where the log tells it: the end of an allowed command holds its own run. */
const waitEnd = (request: PermissionRequest): number | null =>
  request.answeredAt === null && request.outcome === "allowed" ? null : waitedUntil(request);

/** All rows of what was done and asked, those under the end of the turn last. */
const rowsOf = ({ items, later }: ThreadTurn): readonly TurnItem[] =>
  later.length === 0 ? items : [...items, ...later];

/** A row that did not change is the same object (`turnsOf`), and so is its mark. */
const marked = new WeakMap<
  TurnItem,
  { readonly turn: string; readonly runs: boolean; readonly mark: SpineMark | null }
>();

/** The mark of one row; null where nothing was recorded, and where nobody knows that anything was done. */
export function markOf(
  item: TurnItem,
  { id: turn, turn: { outcome } }: ThreadTurn,
  { ended, away }: Over = NOT_OVER,
): SpineMark | null {
  const runs = outcome === "open" && !ended && !away;
  const was = marked.get(item);
  if (was?.turn === turn && was.runs === runs) return was.mark;
  const mark = newMark(item, turn, runs);
  marked.set(item, { turn, runs, mark });
  return mark;
}

/** `runs`: whether what began in the turn and has no end still runs. */
function newMark(item: TurnItem, turn: string, runs: boolean): SpineMark | null {
  const { seq, at, kind } = item;
  if (!isRecorded(seq)) return null;
  const mark = {
    seq,
    at,
    turn,
    length: MOMENT,
    end: null,
    open: false,
    limited: false,
  } as const;
  switch (kind) {
    case "say":
      return { ...mark, kind: "answer", length: WORDS };
    case "think":
      return { ...mark, kind: "read" };
    // What a provider did itself is recorded only once it is over.
    case "block":
      return { ...mark, kind: item.reads ? "read" : "call" };
    case "refused":
    case "model":
      return null;
    case "ask": {
      const open = isOpen(item);
      return { ...mark, kind: "wait", length: BAR, open, end: open ? null : waitEnd(item.request) };
    }
    default: {
      const { ran, step, call } = item;
      // Of one that was only requested nobody knows that it began.
      if (ran !== true) return null;
      const { end } = call;
      const length = end === null ? MOMENT : lengthOf(end - at);
      if (call.failed) return { ...mark, kind: "failure", length: Math.max(12, length), end };
      const open = end === null && runs;
      if (step === "read" || step === "search" || step === "tasks") {
        return { ...mark, kind: "read", end, open };
      }
      if (step === "edit")
        return { ...mark, kind: "edit", length: Math.max(10, length), end, open };
      if (step === "thread") return { ...mark, kind: "child", length: LONGEST, end, open };
      return { ...mark, kind: "call", length, end, open };
    }
  }
}

/** The mark of the message; null where the log holds none, though the row still draws a bar. */
export function messageMark(turn: ThreadTurn): SpineMark | null {
  const { id, prompt } = turn;
  if (prompt === null || prompt.seq === null) return null;
  return {
    seq: prompt.seq,
    at: askedAt(turn),
    kind: "you",
    length: BAR,
    turn: id,
    end: null,
    open: false,
    limited: false,
  };
}

/** The mark of an end that is no answer. A turn that finished says so by its answer, and needs none. */
export function endingMark(one: ThreadTurn, over: Over = NOT_OVER): SpineMark | null {
  const { endSeq, end, last } = one.turn;
  // A message that no turn answered has the bar of a message, and its row says the rest.
  if (endSeq === null || one.unstarted !== null) return null;
  const ending = endingOf(one, over);
  if (ending === null) return null;
  // One that only this window heard has no time of its own: it is as late as the last thing that has.
  const at = end ?? Math.max(last, one.items.at(-1)?.at ?? last);
  const mark = { seq: endSeq, at, turn: one.id, end: null, open: false } as const;
  return ending.tone === "stop"
    ? { ...mark, kind: "stop", length: 12, limited: false }
    : { ...mark, kind: "failure", length: BAR, limited: ending.tone === "wait" };
}

/** A turn that did not change is the same object (`turnsOf`), and so are its marks while its end is told alike. */
const known = new WeakMap<
  ThreadTurn,
  {
    readonly killed: boolean;
    readonly ended: boolean;
    readonly away: boolean;
    readonly marks: readonly SpineMark[];
  }
>();

function marksIn(turn: ThreadTurn, over: Over): readonly SpineMark[] {
  const { killed, ended, away } = over;
  const was = known.get(turn);
  if (was?.killed === killed && was.ended === ended && was.away === away) return was.marks;
  const marks = [
    messageMark(turn),
    ...turn.items.map((item) => markOf(item, turn, over)),
    endingMark(turn, over),
    ...turn.later.map((item) => markOf(item, turn, over)),
  ].filter((mark) => mark !== null);
  known.set(turn, { killed, ended, away, marks });
  return marks;
}

/**
 * Every mark of the thread, from top to bottom of the page: a message that waited
 * stands over the turn that answered it, after events that came later. `overOf`
 * says of each turn what its own events do not (`overIn`).
 */
export function marksOf(
  turns: readonly ThreadTurn[],
  overOf: (turn: ThreadTurn) => Over = () => NOT_OVER,
): readonly SpineMark[] {
  return turns.flatMap((turn) => marksIn(turn, overOf(turn)));
}

/** Which mark is drawn where several share a line. */
const RANK: Readonly<Record<MarkKind, number>> = {
  answer: 1,
  read: 2,
  call: 3,
  edit: 4,
  child: 4,
  stop: 4,
  you: 5,
  wait: 6,
  failure: 7,
};

const weighsMore = (one: SpineMark, other: SpineMark): boolean =>
  (RANK[one.kind] - RANK[other.kind] || one.length - other.length) > 0;

/** Of the marks on each line, the one that matters most. */
export function onLines<T extends { readonly mark: SpineMark }>(
  marks: readonly T[],
  lineOf: (one: T, index: number) => number,
): ReadonlyMap<number, T> {
  const lines = new Map<number, T>();
  for (const [index, one] of marks.entries()) {
    const line = lineOf(one, index);
    const was = lines.get(line);
    if (was === undefined || weighsMore(one.mark, was.mark)) lines.set(line, one);
  }
  return lines;
}

/** Lines of a closed fold: no taller than the text beside them. */
const FOLD_LINES = 6;

/** How many lines over (negative) or under the middle of a closed fold its mark `index` of `count` stands. */
export function foldLine(index: number, count: number): number {
  const lines = Math.min(FOLD_LINES, count);
  return Math.floor((index * lines) / count) - (lines - 1) / 2;
}

let curve = { room: 0, reach: 0, bend: 0 };

/** The bend at which `reach` px end at `room`: found by halving, and kept, for one picture asks for it once a mark. */
function bendOf(room: number, reach: number): number {
  if (curve.room === room && curve.reach === reach) return curve.bend;
  let low = 1e-9;
  let high = 10;
  for (let i = 0; i < 48; i++) {
    const middle = Math.sqrt(low * high);
    if (Math.log1p(middle * reach) / middle > room) low = middle;
    else high = middle;
  }
  curve = { room, reach, bend: high };
  return high;
}

/**
 * Where a mark `distance` px outside the window stands in `room` px, of which the
 * farthest is `reach` px away. The slope is 1 at the edge, so a mark that leaves
 * the window goes on as it went, and the start of the thread is always in view.
 */
export function pressed(distance: number, room: number, reach: number): number {
  if (reach <= room) return distance;
  const bend = bendOf(room, reach);
  return Math.log1p(bend * distance) / bend;
}

/** What was there when the thread was last left, and what had come when it was opened again. */
export interface Boundary {
  readonly seen: number;
  /** When it was left with `seen` as its newest event. A later visit in which nothing came does not move it (`markSeen`). */
  readonly at: number;
  readonly upTo: number;
}

/**
 * The turn in which the unseen part begins, and whether all of it is unseen. Null
 * when nothing new had come, and when all that is loaded is new: a line over the
 * first turn would part it from nothing.
 */
export function newIn(
  turns: readonly ThreadTurn[],
  { seen, upTo }: Boundary,
): { readonly turn: string; readonly whole: boolean } | null {
  if (seen <= 0) return null;
  for (const [index, turn] of turns.entries()) {
    const first = turn.prompt?.seq ?? turn.turn.seq;
    // This window's own message that the log does not hold stands where it was sent, under no event.
    if (first > upTo) continue;
    if (first > seen) return index === 0 ? null : { turn: turn.id, whole: true };
    const isNew = ({ seq }: { readonly seq: number }): boolean => seq > seen && seq <= upTo;
    const ending = endingMark(turn);
    if (rowsOf(turn).some(isNew) || (ending !== null && isNew(ending))) {
      return { turn: turn.id, whole: false };
    }
  }
  return null;
}

/** What a line of a closed fold tells the stylesheet about its mark (spine.css). */
export interface MarkProps {
  readonly "data-mark"?: MarkKind;
  readonly "data-live"?: "";
  readonly "data-limited"?: "";
  /** Not seen before, or come while the thread was open. */
  readonly "data-new"?: "";
  readonly style?: React.CSSProperties;
}

const NO_MARK: MarkProps = {};

/** The attributes of a mark. `seen` is null in a thread that was never left. */
export function markProps(mark: SpineMark | null, seen: number | null): MarkProps {
  if (mark === null) return NO_MARK;
  return {
    "data-mark": mark.kind,
    ...(mark.open && { "data-live": "" }),
    ...(mark.limited && { "data-limited": "" }),
    ...(seen !== null && mark.seq > seen && { "data-new": "" }),
    style: { "--mark": `${Math.round(mark.length * 10) / 10}px` },
  };
}

/** And a row: also one without a mark may be selected, or stand in a wait. */
export interface RowMark extends MarkProps {
  readonly "data-waits"?: "";
  readonly "data-picked"?: "";
}

/** The questions of a turn, each with the time at which it was over. */
function waitsIn(turn: ThreadTurn): readonly { readonly seq: number; readonly end: number }[] {
  return rowsOf(turn).flatMap((item) => {
    if (item.kind !== "ask") return [];
    const { request, seq, at } = item;
    return [{ seq, end: isOpen(item) ? Number.POSITIVE_INFINITY : (waitEnd(request) ?? at) }];
  });
}

/** The attributes of one row. */
export const rowMark = (
  mark: SpineMark | null,
  seen: number | null,
  stood: boolean,
  isPicked: boolean,
): RowMark => ({
  ...markProps(mark, seen),
  ...(stood && { "data-waits": "" }),
  ...(isPicked && { "data-picked": "" }),
});

/** Whether a question of `turn` waited while `row` was done. */
export function stoodIn(
  turn: ThreadTurn,
): (row: { readonly seq: number; readonly at: number }) => boolean {
  const waits = waitsIn(turn);
  return ({ seq, at }) => waits.some((wait) => wait.seq < seq && at < wait.end);
}

/** The attributes of the rows of one turn, by seq. */
export function rowMarks(
  turn: ThreadTurn,
  seen: number | null,
  picked: number | null,
  over: Over = NOT_OVER,
): (seq: number) => RowMark {
  const stood = stoodIn(turn);
  return (seq) => {
    const mark = marksIn(turn, over).find((one) => one.seq === seq) ?? null;
    const row = rowsOf(turn).find((one) => one.seq === seq);
    return rowMark(mark, seen, row !== undefined && stood(row), seq === picked);
  };
}

/**
 * The row on which the event `seq` stands, and its turn: a result stands on the
 * row of its call, the answer to a question on the question's, the start of a turn
 * on its message, and the end of one that finished on the last thing it did. Null
 * when it is not on this page of the log.
 */
export function rowAt(
  turns: readonly ThreadTurn[],
  seq: number,
): { readonly turn: string; readonly seq: number } | null {
  for (const one of turns) {
    const { id, prompt, turn, items, unstarted } = one;
    const asked = prompt?.seq ?? null;
    if (asked === seq) return { turn: id, seq };
    if (turn.endSeq === seq) {
      // A message that no turn answered has one row, and an answer says that its turn finished.
      if (unstarted !== null) return { turn: id, seq: asked ?? seq };
      const last = turn.outcome === "finished" ? (items.at(-1)?.seq ?? asked) : null;
      return { turn: id, seq: last ?? seq };
    }
    const item = rowsOf(one).find(
      (row) =>
        row.seq === seq ||
        (row.kind === "step" && row.call.endSeq === seq) ||
        (row.kind === "ask" && row.request.endSeq === seq),
    );
    if (item !== undefined) return { turn: id, seq: item.seq };
    if (turn.seq === seq && asked !== null) return { turn: id, seq: asked };
  }
  return null;
}
