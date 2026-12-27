// What a page may show of one thread, checked against a plain model over generated logs. A case is
// a log that grows, a wire that drops some of it, a shared log that lags behind, loses its place
// and is read anew, and a server whose pages are small, come empty, cut long results, wait and fail,
// while one of two threads is opened, changed for the other, left and opened again. The thread's
// reader folds two events at a time, so that all of this also happens while it folds. The model is
// the log itself: which events there are, and which of them the page shows or says it lacks. The
// event bus and the reader of the shared log (`RecorderFeed`) are not in it: stand-ins say what they
// would.

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useThreadTurns } from "#hooks/useThreadTurns";
import type { DomainEvent } from "#lib/event-bus";
import { getLastSeq, setLastSeq } from "#lib/event-cursor";
import type { FeedState } from "#lib/recorder/feed";
import { fields } from "#lib/recorder/payload";
import { LogFold, type Recording } from "#lib/recorder/recording";
import type { WorkerEventsPage } from "#lib/thread/history";

/** The first case of each part, and how many a part has. */
const PARTS = [1, 401, 801, 1201, 1601];
const CASES = 400;

const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  retry: () => {},
  loadEarlier: () => {},
  /** What the reader of the shared log says of the recording that is out. */
  reach: () => ({ to: 0, isBehind: false }),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
vi.mock(import("#lib/thread/history"), async (original) => {
  const histories = await original();
  class ThreadHistory extends histories.ThreadHistory {
    constructor(thread: string) {
      super(thread, undefined, 2);
    }
  }
  return { ...histories, ThreadHistory };
});
const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));
const wire = vi.hoisted(() => new Set<(event: DomainEvent) => void>());
vi.mock(import("#lib/recorder/feed"), async (original) => {
  const feeds = await original();
  const subscribe = (listener: (event: DomainEvent) => void) => {
    wire.add(listener);
    return () => wire.delete(listener);
  };
  const reachOf = (recording: Recording) =>
    recording === feed.state?.recording ? feed.reach() : null;
  return { ...feeds, reachOf, appLog: { ...feeds.appLog, subscribe } };
});

const OTHER = "67680114-2e46-460b-ab6c-46e0bc102c25";

/** Numbers that are the same for the same seed (mulberry32). */
function dice(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** From `least` to `most`, both included. */
  const upTo = (most: number, least = 0): number => least + Math.floor(next() * (most - least + 1));
  return { upTo, odds: (chance: number): boolean => next() < chance };
}

const ownerOf = ({ payload }: DomainEvent): unknown => fields(payload).workerId;
const isCut = ({ payload }: DomainEvent): boolean => fields(payload).truncated === true;
/** A row as a page of `worker_events` brings it. */
const paged = (row: DomainEvent): DomainEvent =>
  row.type === "agent_tool_result"
    ? { ...row, payload: { ...Object(row.payload), content: "The Be", truncated: true } }
    : row;

interface Call {
  readonly answer: () => void;
  readonly fail: () => void;
}

/** The log, the server that reads it and the shared log of one case. */
function world(seed: number) {
  const { upTo, odds } = dice(seed);
  const threads = [crypto.randomUUID(), crypto.randomUUID()] as const;
  /** What the log holds. A seq that is missing was never persisted. */
  const log: DomainEvent[] = [];
  const calls: Call[] = [];
  const pageSize = upTo(6, 1);
  const reach = upTo(30, 2);
  let head = 0;
  /** The turn that each worker is in, and its call that has no result yet. */
  const turns = new Map<string, string>();
  const waiting = new Map<string, object>();

  const grow = (): DomainEvent => {
    head += 1;
    const workerId = odds(0.5) ? threads[odds(0.3) ? 1 : 0] : OTHER;
    if (!turns.has(workerId) || odds(0.3)) {
      turns.set(workerId, `t${head}`);
      waiting.delete(workerId);
    }
    const of = { workerId, turnId: turns.get(workerId) };
    const event = { seq: head, ts: head * 1000 };
    if (odds(0.2)) return { ...event, type: "agent_turn_delta", payload: of };
    const isFirst = workerId !== OTHER && log.every((row) => ownerOf(row) !== workerId);
    const call = waiting.get(workerId);
    const next = (): Pick<DomainEvent, "type" | "payload"> => {
      if (isFirst && odds(0.7))
        return { type: "worker_spawned", payload: { workerId, name: "Me" } };
      if (call !== undefined && odds(0.6)) {
        waiting.delete(workerId);
        const payload = { ...call, isError: false, content: "The Beginning And The End" };
        return { type: "agent_tool_result", payload };
      }
      if (odds(0.3)) {
        const asked = { ...of, toolUseId: `c${head}` };
        waiting.set(workerId, asked);
        const payload = { ...asked, name: "Bash", input: { command: "ls" } };
        return { type: "agent_tool_call", payload };
      }
      const content = { type: "text", text: `Said At ${head}` };
      return { type: "agent_block", payload: { ...of, blockIndex: head, kind: "text", content } };
    };
    const row: DomainEvent = { ...event, ...next() };
    log.push(row);
    return row;
  };
  /** `count` more events, of which the wire drops some. */
  const live = (count: number, drops: number): void => {
    for (let i = 0; i < count; i++) {
      const event = grow();
      if (odds(drops)) continue;
      setLastSeq(event.seq);
      for (const listener of [...wire]) listener(event);
    }
  };

  const page = (
    of: string,
    before: number,
    after: number,
    types: readonly string[] | undefined,
  ): WorkerEventsPage => {
    const asOfSeq = log.at(-1)?.seq ?? 0;
    const above = Math.min(before, asOfSeq + 1);
    const mine = log.filter((event) => ownerOf(event) === of);
    const begun = mine.find(({ type }) => type === "worker_spawned")?.seq ?? 0;
    const lowest = Math.max(after + 1, begun);
    const from = Math.max(lowest, above - reach);
    const all = mine.filter(
      ({ seq, type }) => seq >= from && seq < above && (types?.includes(type) ?? true),
    );
    const events = all.slice(-pageSize).map(paged);
    const reached = events.length < all.length ? (events[0]?.seq ?? from) : Math.min(from, above);
    return { events, nextBefore: reached > lowest ? reached : null, asOfSeq };
  };
  interface Args {
    readonly workerId: string;
    readonly beforeSeq?: number;
    readonly afterSeq?: number;
    readonly types?: readonly string[];
  }
  invoke.mockImplementation((_: string, args: Args) => {
    const { workerId, beforeSeq = Number.POSITIVE_INFINITY, afterSeq = -1, types } = args;
    const { promise, resolve, reject } = Promise.withResolvers<WorkerEventsPage>();
    const read = page(workerId, beforeSeq, afterSeq, types);
    calls.push({ answer: () => resolve(read), fail: () => reject("Event Log: disk I/O error") });
    return promise;
  });

  /** The shared log: what it holds of all threads, and from where on. */
  const shared = { rows: [] as DomainEvent[], gaps: new Set<number>(), from: 0, isNull: false };
  /** Whether every part of the log could be read so far, by whoever asked for it. */
  const luck = { isGood: true, isAnew: false };
  const show = (status: FeedState["status"] = "ready"): void => {
    const { rows, gaps, from, isNull } = shared;
    const first = log[0]?.seq ?? 0;
    const isEarlier = from > first;
    const fold = new LogFold();
    let torn = false;
    for (const row of rows) {
      if (row.seq < from) continue;
      if (gaps.has(row.seq)) torn = true;
      else {
        fold.append([row], torn);
        torn = false;
      }
    }
    feed.state = {
      status: isNull ? "loading" : status,
      error: status === "failed" ? "Event Log: disk I/O error" : null,
      recording: isNull ? null : fold.snapshot(head * 1000, { torn, earlier: isEarlier }),
      earlier: isNull || !isEarlier ? null : { seq: first, at: 0 },
      loadingEarlier: false,
      earlierError: null,
    };
  };
  /** It has judged what it took in, or all that came when nothing is left, and else reads on. */
  feed.reach = () => {
    const last = shared.rows.at(-1)?.seq ?? 0;
    const isBehind = log.some(({ seq }) => seq > last);
    return {
      to: isBehind ? last : Math.max(last, getLastSeq()),
      isBehind: isBehind && feed.state?.status === "ready",
    };
  };
  /** It takes in what is new, or a part of that, or says that it could not read it. */
  const follow = (isLast = false): void => {
    const known = shared.rows.at(-1)?.seq ?? 0;
    const news = log.filter(({ seq }) => seq > known);
    const rows = isLast ? news : news.slice(0, upTo(news.length));
    if (!isLast && odds(0.15)) {
      for (const { seq } of rows.slice(0, 2)) shared.gaps.add(seq);
      luck.isGood = false;
    } else if (odds(0.5)) shared.gaps.clear();
    shared.rows.push(...rows);
  };
  const begin = (loaded: number): void => {
    shared.from = log.at(-loaded)?.seq ?? 0;
    shared.gaps.clear();
    shared.isNull = false;
  };
  return { threads, log, calls, upTo, odds, live, shared, luck, show, follow, begin };
}

/** Runs the case of `seed`; throws where the page shows less than it must. */
async function run(seed: number): Promise<void> {
  setLastSeq(0);
  const { threads, log, calls, upTo, odds, live, shared, luck, show, follow, begin } = world(seed);
  const trace: string[] = [];
  const no = (what: string): never => {
    throw new Error(`Case ${seed}: ${what}\n${trace.join("\n")}`);
  };
  /** The thread that is open, or was. */
  let me: string = threads[0];
  const mine = (event: DomainEvent): boolean => ownerOf(event) === me;
  /** What stood on the screen since the thread was opened, and which of it was whole. */
  let stood: ReadonlySet<number> = new Set();
  let stoodWhole: ReadonlySet<number> = new Set();
  let stoodTurns: ReadonlySet<string> = new Set();
  const turnTo = (thread: string): void => {
    me = thread;
    stood = new Set();
    stoodWhole = new Set();
    stoodTurns = new Set();
  };

  const look = ({
    turns,
    recording,
    earlier,
    torn,
    closing,
    error,
    loading,
  }: ReturnType<typeof useThreadTurns>) => {
    const rows = [...(recording?.log ?? [])].filter(mine);
    const seqs = rows.map(({ seq }) => seq);
    const shown = new Set(seqs);
    const whole = new Set(rows.filter((row) => !isCut(row)).map(({ seq }) => seq));
    const missing = torn ? (closing ? " torn, being read" : " torn") : "";
    trace.push(`  shows ${seqs}${earlier ? " earlier" : ""}${missing}`);
    if (seqs.some((seq, i) => seq <= (seqs[i - 1] ?? -1))) no("an event twice or out of order");
    const ids = new Set(turns.map(({ id }) => id));
    if (ids.size !== turns.length) no("a turn twice");
    if (torn && !closing && luck.isGood) no("a read is said to have failed, and none did");
    const { to, isBehind } = feed.reach();
    if (torn && !closing && isBehind && recording?.tears.every((tear) => tear.fromSeq >= to))
      no("a place is said to be lost that the shared log still reads");
    // What lies before the beginning of a shared log that was read anew can be missing for a while.
    if (torn && luck.isGood && !luck.isAnew)
      no("something is missing, and every read was answered");
    for (const row of feed.state?.recording?.log ?? [])
      if (mine(row) && !whole.has(row.seq)) no(`less than the shared log, which has ${row.seq}`);
    if (!shown.isSupersetOf(stood)) no(`${[...stood.difference(shown)]} left the screen`);
    if (!whole.isSupersetOf(stoodWhole)) no(`${[...stoodWhole.difference(whole)]} was cut again`);
    for (const item of turns.flatMap(({ items }) => items)) {
      if (item.kind !== "step" || item.call.endSeq === null) continue;
      const { endSeq } = item.call;
      if (item.cut() === whole.has(endSeq))
        no(`the result ${endSeq} does not say how much is here`);
    }
    if (!ids.isSupersetOf(stoodTurns)) no(`${[...stoodTurns.difference(ids)]} left the screen`);
    stood = shown;
    stoodWhole = whole;
    stoodTurns = ids;
    /** Every event up to `seq` is shown, or the page says that it is not. */
    return (last: number): void => {
      for (const row of log) {
        const { seq } = row;
        if (seq > last || !mine(row) || shown.has(seq)) continue;
        if (earlier && seq < (seqs[0] ?? Number.POSITIVE_INFINITY)) continue;
        const tears = recording?.tears ?? [];
        if (torn && tears.some((tear) => tear.fromSeq < seq && seq < tear.toSeq)) continue;
        if (seq > (seqs.at(-1) ?? -1) && (error !== null || loading)) continue;
        no(`${seq} is not here, and nobody says so`);
      }
    };
  };

  const open = () => {
    turnTo(me);
    return renderHook(() => {
      const thread = useThreadTurns(me);
      look(thread)(Math.max(...stood));
      return thread;
    });
  };
  let tile: ReturnType<typeof open> | null = null;
  const change = async (what: string, change: () => void, wait = 0): Promise<void> => {
    trace.push(what);
    await act(async () => {
      change();
      await vi.advanceTimersByTimeAsync(wait);
    });
  };

  live(upTo(40, 5), 0);
  follow(true);
  begin(upTo(15, 1));
  show();
  const drops = odds(0.5) ? 0.3 : 0;
  const fails = odds(0.5) ? 0.3 : 0;
  for (let step = upTo(24, 8); step > 0; step--) {
    const at = upTo(99);
    if (at < 25) await change("live", () => live(upTo(6, 1), drops), upTo(1) * 260);
    else if (at < 50) {
      const [call] = calls.splice(upTo(Math.max(0, calls.length - 1)), 1);
      const isLost = odds(fails);
      if (isLost) luck.isGood = false;
      await change(isLost ? "fail" : "answer", () => (isLost ? call?.fail() : call?.answer()));
    } else if (at < 58) await change("wait", () => {}, 260);
    else if (at < 65) await change("a slice or two", () => {}, upTo(2, 1));
    else if (at < 80) {
      follow();
      show();
      trace.push(`shared to ${shared.rows.at(-1)?.seq}`);
      tile?.rerender();
    } else if (at < 84) {
      shared.from = Math.max(1, shared.from - upTo(12, 1));
      show();
      trace.push(`shared from ${shared.from}`);
      tile?.rerender();
    } else if (at < 87) {
      if (shared.isNull) begin(upTo(8, 1));
      else shared.isNull = true;
      luck.isAnew = true;
      show();
      trace.push(shared.isNull ? "shared anew" : `shared again from ${shared.from}`);
      tile?.rerender();
    } else if (at < 92) await change("load earlier", () => tile?.result.current.loadEarlier());
    else if (at < 93) await change("retry", () => tile?.result.current.retry());
    else if (at < 95) {
      trace.push("the other thread");
      turnTo(threads[me === threads[0] ? 1 : 0]);
      tile?.rerender();
    } else {
      trace.push(tile === null ? "open" : "leave");
      if (tile === null) tile = open();
      else {
        tile.unmount();
        tile = null;
      }
    }
  }

  // Then nothing more happens but what is under way, and every read is answered, or none is.
  if (shared.isNull) begin(upTo(8, 1));
  const begun = log.find((event) => mine(event) && event.type === "worker_spawned")?.seq ?? -1;
  const isRead = shared.from > (log[0]?.seq ?? 0) && begun < shared.from;
  // The shared log has failed, or it is slow and the thread's own reader is all there is, or it has everything.
  const isFailed = odds(0.2);
  const isSlow = !isFailed && isRead && odds(0.5);
  if (!isFailed && !isSlow) follow(true);
  show(isFailed ? "failed" : "ready");
  tile?.rerender();
  tile ??= open();
  const isLost = odds(0.3);
  const finish = async (isLost: boolean): Promise<void> => {
    if (isLost) luck.isGood = false;
    // A reader that waits for no answer folds, or rests before it asks again.
    for (let i = 0, idle = 0; i < 60 && idle < 3; i++) {
      const call = calls.shift();
      idle = call === undefined ? idle + 1 : 0;
      await change(
        isLost ? "last fail" : "last",
        () => (isLost ? call?.fail() : call?.answer()),
        260,
      );
    }
  };
  if (isSlow) {
    // A reader without a page has only the shared log, so it gets one before what comes is lost.
    await change("retry", () => tile?.result.current.retry());
    await finish(false);
    await change("last live", () => live(upTo(12, 3), 0.3));
  }
  await finish(isLost);
  look(tile.result.current)(getLastSeq());
  if (feed.reach().isBehind) {
    follow(true);
    show();
    trace.push("shared to its end");
    tile.rerender();
    look(tile.result.current)(getLastSeq());
  }
  const { torn, closing } = tile.result.current;
  if (torn && closing) no("something is said to be read, and nothing is");
  tile.unmount();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.useRealTimers());

it.each(PARTS)(
  "shows every event of the thread or says that one is missing, is never older than the shared log, and takes nothing away (from case %i on)",
  async (first) => {
    for (let seed = first; seed < first + CASES; seed++) await run(seed);
    expect(invoke).toHaveBeenCalled();
  },
);
