// What a page may show of one thread, checked against a plain model over generated logs. A case is
// a log that grows, a wire that drops some of it, a shared log that lags behind, loses its place
// and is read anew, and a server whose pages are small, come empty, wait and fail, while the thread
// is opened, left and opened again. The model is the log itself: which events there are, and which
// of them the page shows or says it lacks.

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useThreadTurns } from "#hooks/useThreadTurns";
import type { DomainEvent } from "#lib/event-bus";
import { getLastSeq, setLastSeq } from "#lib/event-cursor";
import type { FeedState } from "#lib/recorder/feed";
import { fields } from "#lib/recorder/payload";
import { LogFold } from "#lib/recorder/recording";
import type { WorkerEventsPage } from "#lib/thread/history";

const CASES = 300;
const FIRST_SEED = 1;

const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  retry: () => {},
  loadEarlier: () => {},
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));
const wire = vi.hoisted(() => new Set<(event: DomainEvent) => void>());
vi.mock(import("#lib/recorder/feed"), async (original) => {
  const feeds = await original();
  const subscribe = (listener: (event: DomainEvent) => void) => {
    wire.add(listener);
    return () => wire.delete(listener);
  };
  return { ...feeds, appLog: { ...feeds.appLog, subscribe } };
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

interface Call {
  readonly answer: () => void;
  readonly fail: () => void;
}

/** The log, the server that reads it and the shared log of one case. */
function world(seed: number) {
  const { upTo, odds } = dice(seed);
  const me = crypto.randomUUID();
  /** What the log holds. A seq that is missing was never persisted. */
  const log: DomainEvent[] = [];
  const calls: Call[] = [];
  const pageSize = upTo(6, 1);
  const reach = upTo(30, 2);
  let head = 0;
  let turn = 0;

  const mine = ({ payload }: DomainEvent): boolean => fields(payload).workerId === me;
  const grow = (): DomainEvent => {
    head += 1;
    const isMine = odds(0.4);
    if (isMine && odds(0.3)) turn += 1;
    const of = isMine ? { workerId: me, turnId: `t${turn}` } : { workerId: OTHER, turnId: "o" };
    const event = { seq: head, ts: head * 1000 };
    if (odds(0.2)) return { ...event, type: "agent_turn_delta", payload: of };
    const content = { type: "text", text: `Said At ${head}` };
    const said = { ...of, blockIndex: head, kind: "text", content };
    const isFirst = isMine && !log.some(mine) && odds(0.7);
    const row: DomainEvent = isFirst
      ? { ...event, type: "worker_spawned", payload: { workerId: me, name: "Me" } }
      : { ...event, type: "agent_block", payload: said };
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

  const page = (before: number, after: number): WorkerEventsPage => {
    const asOfSeq = log.at(-1)?.seq ?? 0;
    const above = Math.min(before, asOfSeq + 1);
    const lowest = Math.max(after + 1, log.find(({ type }) => type === "worker_spawned")?.seq ?? 0);
    const from = Math.max(lowest, above - reach);
    const all = log.filter((event) => mine(event) && event.seq >= from && event.seq < above);
    const events = all.slice(-pageSize);
    const reached = events.length < all.length ? (events[0]?.seq ?? from) : Math.min(from, above);
    return { events, nextBefore: reached > lowest ? reached : null, asOfSeq };
  };
  invoke.mockImplementation((_: string, args: { beforeSeq?: number; afterSeq?: number }) => {
    const { promise, resolve, reject } = Promise.withResolvers<WorkerEventsPage>();
    const read = page(args.beforeSeq ?? Number.POSITIVE_INFINITY, args.afterSeq ?? -1);
    calls.push({ answer: () => resolve(read), fail: () => reject("Event Log: disk I/O error") });
    return promise;
  });

  /** The shared log: what it holds of all threads, and from where on. */
  const shared = { rows: [] as DomainEvent[], gaps: new Set<number>(), from: 0, isNull: false };
  /** Whether every part of the log could be read so far, by whoever asked for it. */
  const luck = { isGood: true };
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
  return { me, log, mine, calls, upTo, odds, live, shared, luck, show, follow, begin };
}

/** Runs the case of `seed`; throws where the page shows less than it must. */
async function run(seed: number): Promise<void> {
  setLastSeq(0);
  const { me, log, mine, calls, upTo, odds, live, shared, luck, show, follow, begin } = world(seed);
  const trace: string[] = [];
  const no = (what: string): never => {
    throw new Error(`Case ${seed}: ${what}\n${trace.join("\n")}`);
  };
  /** What stood on the screen since the thread was opened. */
  let stood: ReadonlySet<number> = new Set();
  let stoodTurns: ReadonlySet<string> = new Set();

  const look = ({
    turns,
    recording,
    earlier,
    torn,
    error,
    loading,
  }: ReturnType<typeof useThreadTurns>) => {
    const seqs = [...(recording?.log ?? [])].filter(mine).map(({ seq }) => seq);
    const shown = new Set(seqs);
    trace.push(`  shows ${seqs}${earlier ? " earlier" : ""}${torn ? " torn" : ""}`);
    if (seqs.some((seq, i) => seq <= (seqs[i - 1] ?? -1))) no("an event twice or out of order");
    const ids = new Set(turns.map(({ id }) => id));
    if (ids.size !== turns.length) no("a turn twice");
    if (torn && luck.isGood) no("something is said to be missing, and every read was answered");
    for (const row of feed.state?.recording?.log ?? [])
      if (mine(row) && !shown.has(row.seq)) no(`older than the shared log, which has ${row.seq}`);
    if (!shown.isSupersetOf(stood)) no(`${[...stood.difference(shown)]} left the screen`);
    if (!ids.isSupersetOf(stoodTurns)) no(`${[...stoodTurns.difference(ids)]} left the screen`);
    stood = shown;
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
    stood = new Set();
    stoodTurns = new Set();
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
    } else if (at < 65) await change("wait", () => {}, 260);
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
      // What lies before its new beginning can be missing until it is read.
      luck.isGood = false;
      if (shared.isNull) begin(upTo(8, 1));
      else shared.isNull = true;
      show();
      trace.push(shared.isNull ? "shared anew" : `shared again from ${shared.from}`);
      tile?.rerender();
    } else if (at < 92) await change("load earlier", () => tile?.result.current.loadEarlier());
    else if (at < 93) await change("retry", () => tile?.result.current.retry());
    else {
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
  const isSlow = !isFailed && fails === 0 && isRead && odds(0.5);
  if (!isFailed && !isSlow) follow(true);
  show(isFailed ? "failed" : "ready");
  tile?.rerender();
  tile ??= open();
  const isLost = !isSlow && odds(0.3);
  if (isLost) luck.isGood = false;
  for (let i = 0; i < 60; i++) {
    const call = calls.shift();
    if (call === undefined && i > 2) break;
    await change("last", () => (isLost ? call?.fail() : call?.answer()), 260);
  }
  look(tile.result.current)(getLastSeq());
  tile.unmount();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.useRealTimers());

it("shows every event of the thread or says that one is missing, is never older than the shared log, and takes nothing away", async () => {
  for (let seed = FIRST_SEED; seed < FIRST_SEED + CASES; seed++) await run(seed);
  expect(invoke).toHaveBeenCalled();
});
