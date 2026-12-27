// Brings the event log to a fold and keeps it growing: the newest events
// first, earlier ones when asked, live ones after them. It works in short
// slices with the thread given back between them, so a page being read or
// folded never holds up a frame.
//
// `events_since` only reads forward from a seq, and seqs are shared with events
// that are never persisted, so "the newest 5,000" has to be found: a stretch of
// n seqs holds at most n events, and the density of one stretch says how far
// back to reach for the next.
//
// The seam: the live subscription and the bus's cursor are taken in the same
// tick, so what the cursor covers is read from the log and everything past it
// arrives live. A jump in the live seqs is checked against the log, because
// only that tells an event that was missed from one that was never persisted.

import * as z from "zod";
import { type DomainEvent, DomainEventSchema, onEvent } from "#lib/event-bus";
import { getLastSeq } from "#lib/event-cursor";
import { errorMessage } from "#lib/is-error";
import { fields } from "#lib/recorder/payload";
import { LogFold, type Recording } from "#lib/recorder/recording";
import { invoke } from "#lib/tauri";

/** Events loaded at first and per request for earlier ones: `events_since`'s own cap. */
export const PAGE_EVENTS = 5000;
/** Events folded before the thread is given back. */
const SLICE_EVENTS = 2000;
/** The least time between two recordings while the log grows. */
const PUBLISH_EVERY_MS = 250;
/** The most one step back may outgrow the last: an idle night is a long run of seqs without events. */
const REACH_GROWTH = 16;

/** A forward read of the persisted log. */
interface LogPage {
  /** In seq order. */
  readonly events: readonly DomainEvent[];
  /**
   * The last seq the page reached, when the limit cut it short; null when it
   * holds everything persisted after its cursor.
   */
  readonly through: number | null;
}

/** Where a feed reads: the app's event bus, or a log of a test's own. */
export interface LogSource {
  /** At most `limit` persisted events after `afterSeq`. */
  readonly read: (afterSeq: number, limit: number) => Promise<LogPage>;
  /** Every live event in seq order, the ones that are never persisted included. */
  readonly subscribe: (listener: (event: DomainEvent) => void) => () => void;
  /** The newest seq already delivered live; 0 before the first. */
  readonly head: () => number;
}

const NEVER_PERSISTED = new Set([
  "worker_output",
  "system_metrics",
  "system_log",
  "agent_turn_delta",
]);

/** Whether the log holds this event: the engine's `is_persistent` (`orchestration/engine.rs`). */
export function isPersisted({ type, payload }: DomainEvent): boolean {
  if (type === "worker_input") return Reflect.get(fields(payload), "source") !== "terminal";
  return !NEVER_PERSISTED.has(type);
}

const RowsSchema = z.array(z.unknown());
const CursorSchema = z.object({ seq: z.int().nonnegative() });

/** The persisted log over `events_since`, and the app's one ordered live stream. */
export const appLog: LogSource = {
  async read(afterSeq, limit) {
    const rows = RowsSchema.parse(await invoke("events_since", { afterSeq, limit }));
    const events = rows.flatMap((row) => {
      const parsed = DomainEventSchema.safeParse(row);
      if (parsed.success) return [parsed.data];
      console.error("recorder: skipped an invalid event row", parsed.error.issues);
      return [];
    });
    // From the raw rows: a skipped one must not make a full page look like the last.
    const through = rows.length < limit ? null : CursorSchema.parse(rows.at(-1)).seq;
    return { events, through };
  },
  subscribe: (listener) => onEvent("*", listener),
  head: getLastSeq,
};

/** Some of the newest events before a point. */
interface Newest {
  readonly events: DomainEvent[];
  /** Everything persisted after this seq, up to where the search began, is in `events`. */
  readonly floor: number;
  /** How many seqs the stretch spent per event: the next search's first guess. */
  readonly spread: number;
}

/**
 * The newest `count` events in `(after, upTo]`. The log reads forward only, so
 * this guesses how far back they begin, from how far apart events lie.
 */
async function readNewest(
  read: LogSource["read"],
  { after, upTo, count, spread }: { after: number; upTo: number; count: number; spread: number },
): Promise<Newest> {
  let events: DomainEvent[] = [];
  let floor = upTo;
  /** Up to here a stretch held more than its page; `after` when none did. */
  let dense = after;
  let reach = reachFor(count, spread);
  while (floor > after && events.length < count) {
    const left = count - events.length;
    const start = Math.max(after, floor - reach);
    const page = await read(start, Math.min(PAGE_EVENTS, 2 * left));
    if (page.through !== null && page.through < floor) {
      // It brought the oldest events of the stretch and the newest are wanted:
      // halve what is left above them.
      dense = page.through;
      reach = Math.ceil((floor - dense) / 2);
      continue;
    }
    const found = page.events.filter(({ seq }) => seq <= floor);
    events = [...found, ...events];
    floor = start;
    if (floor <= dense) dense = after;
    if (found.length > 0) {
      reach = Math.min(reachFor(left - found.length, reach / found.length), reach * REACH_GROWTH);
    } else {
      reach = dense > after ? Math.ceil((floor - dense) / 2) : reach * REACH_GROWTH;
    }
  }
  const oldest = events.at(-count);
  if (oldest !== undefined && events.length > count) {
    events = events.slice(-count);
    floor = oldest.seq - 1;
  }
  return { events, floor, spread: Math.max(1, (upTo - floor) / Math.max(1, events.length)) };
}

/**
 * How many seqs to step back for `events` more. A full page that overflows is
 * read for nothing, so a large step aims short; a small one aims past the mark
 * and is cut, which saves a read.
 */
function reachFor(events: number, spread: number): number {
  const aim = events > PAGE_EVENTS / 4 ? 0.85 * Math.min(events, PAGE_EVENTS) : 1.3 * events;
  return Math.max(1, Math.ceil(aim * spread));
}

/** A seq with nothing persisted after it, found in steps that grow from `first`. */
async function readTop(read: LogSource["read"], first: number): Promise<number> {
  let top = first + PAGE_EVENTS;
  for (let step = PAGE_EVENTS; ; step *= REACH_GROWTH) {
    const { through } = await read(top, 1);
    if (through === null) return top;
    top = through + step;
  }
}

/** Gives the thread back to rendering and input. WebKit has no `scheduler`. */
function breathe(): Promise<void> {
  if ("scheduler" in globalThis) return scheduler.yield();
  return sleep(0);
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** A jump in the live seqs: persisted events may lie between the two. */
interface Jump {
  readonly after: number;
  readonly before: number;
}

/** Live events in order, held until the fold gets to them. */
class Inbox {
  #items: (DomainEvent | Jump)[] = [];
  #wake = Promise.withResolvers<void>();
  /** The newest live seq. */
  covered: number;
  /** Up to this seq the recording that is out holds all that the log does, or has a tear there. */
  judged: number;
  /** Whether something came that may not be in that recording yet. */
  isBehind = false;
  /** The newest live seq when the items were taken last. */
  #taken: number;
  /** The newest live time, from events of every kind. */
  clock = 0;
  /** A clock past this wakes the feed although nothing was recorded. */
  alarm = Number.POSITIVE_INFINITY;

  constructor(covered: number) {
    this.covered = covered;
    this.judged = covered;
    this.#taken = covered;
  }

  push(event: DomainEvent): void {
    if (event.seq <= this.covered) return;
    if (event.seq > this.covered + 1) {
      this.#items.push({ after: this.covered, before: event.seq });
    }
    this.covered = event.seq;
    this.clock = Math.max(this.clock, event.ts);
    if (isPersisted(event)) this.#items.push(event);
    if (this.#items.length > 0) this.isBehind = true;
    if (!this.isBehind) this.judged = this.covered;
    if (this.#items.length > 0 || this.clock > this.alarm) this.wake();
  }

  /** A recording of all that was taken goes out. */
  publish(): void {
    this.isBehind = this.#items.length > 0;
    this.judged = this.isBehind ? this.#taken : this.covered;
  }

  wake(): void {
    this.#wake.resolve();
  }

  /** Resolves when there is something to do since the last {@link take}. */
  get woken(): Promise<void> {
    return this.#wake.promise;
  }

  take(): (DomainEvent | Jump)[] {
    this.#wake = Promise.withResolvers();
    this.#taken = this.covered;
    return this.#items.splice(0);
  }
}

export interface FeedState {
  /** `failed`: the log could not be read at all; {@link RecorderFeed.retry} starts over. */
  readonly status: "loading" | "ready" | "failed";
  readonly error: string | null;
  /** Null until the newest events are in. */
  readonly recording: Recording | null;
  /**
   * The log's first event, when it is not loaded. How many lie between is not
   * known: `events_since` cannot count.
   */
  readonly earlier: { readonly seq: number; readonly at: number | null } | null;
  readonly loadingEarlier: boolean;
  /** Why the last request for earlier events failed; what is loaded stands. */
  readonly earlierError: string | null;
}

const LOADING: FeedState = {
  status: "loading",
  error: null,
  recording: null,
  earlier: null,
  loadingEarlier: false,
  earlierError: null,
};

/** How far the reader of the log has come with a recording. */
export interface Reach {
  /** Up to this seq the recording holds all that the log does, or has a tear there. */
  readonly to: number;
  /** Whether it reads on: what came after `to` will be in the next recording, or a tear for it. */
  readonly isBehind: boolean;
}

/** The recording that each reader has out. */
const out = new WeakMap<Recording, Inbox>();

/** How far the log was read that `recording` is of; null for one that no reader has out now. */
export function reachOf(recording: Recording): Reach | null {
  const inbox = out.get(recording);
  return inbox === undefined ? null : { to: inbox.judged, isBehind: inbox.isBehind };
}

/**
 * One reader of the log, for as many views as want its state. `getState` and
 * `subscribe` are the two halves of `useSyncExternalStore`.
 */
export class RecorderFeed {
  readonly #source: LogSource;
  readonly #listeners = new Set<() => void>();
  #state = LOADING;
  #run: AbortController | null = null;
  #inbox: Inbox | null = null;
  #wanted = 0;

  constructor(source: LogSource = appLog) {
    this.#source = source;
  }

  readonly getState = (): FeedState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Starts over from the newest events and follows the log until the returned function is called. */
  readonly start = (): (() => void) => {
    this.#run?.abort();
    const run = new AbortController();
    this.#run = run;
    this.#wanted = 0;
    this.#set(LOADING);
    // One tick for both, so that no event falls between them.
    const inbox = new Inbox(this.#source.head());
    const unsubscribe = this.#source.subscribe((event) => inbox.push(event));
    this.#inbox = inbox;
    run.signal.addEventListener("abort", () => {
      unsubscribe();
      inbox.wake();
    });
    void this.#follow(inbox, inbox.covered, run.signal).catch((error: unknown) => {
      if (run.signal.aborted) return;
      run.abort();
      inbox.isBehind = false;
      this.#set({ ...this.#state, status: "failed", error: errorMessage(error) });
    });
    return () => run.abort();
  };

  /** Reads the log again after a failure, or to close a tear. */
  readonly retry = (): void => {
    this.start();
  };

  /** Asks for the `count` events before the loaded ones. */
  readonly loadEarlier = (count = PAGE_EVENTS): void => {
    if (this.#state.earlier === null || this.#wanted > 0) return;
    this.#wanted = count;
    this.#set({ ...this.#state, loadingEarlier: true, earlierError: null });
    this.#inbox?.wake();
  };

  #set(state: FeedState): void {
    const { recording: before } = this.#state;
    if (before !== null && before !== state.recording) out.delete(before);
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  /** The one loop that touches the fold, so a live event waits while an earlier page goes in. */
  async #follow(inbox: Inbox, head: number, signal: AbortSignal): Promise<void> {
    const read: LogSource["read"] = async (afterSeq, limit) => {
      const page = await this.#source.read(afterSeq, limit);
      signal.throwIfAborted();
      return page;
    };
    const fold = new LogFold();
    const oldest = await read(0, 1);
    const firstSeq = oldest.events[0]?.seq ?? oldest.through;
    const first = firstSeq === null ? null : { seq: firstSeq, at: oldest.events[0]?.ts ?? null };
    let floor = 0;
    let spread = 1;
    if (first !== null) {
      const upTo = head > 0 ? head : await readTop(read, first.seq);
      const range = { after: first.seq - 1, upTo, count: PAGE_EVENTS, spread };
      const newest = await readNewest(read, range);
      ({ floor, spread } = newest);
      await append(fold, newest.events, false, signal);
    }
    let torn = false;
    const publish = (more: Partial<FeedState> = {}) => {
      const earlier = first !== null && first.seq <= floor ? first : null;
      const recording = fold.snapshot(inbox.clock, { torn, earlier: earlier !== null });
      inbox.alarm = fold.silenceAt;
      inbox.publish();
      out.set(recording, inbox);
      this.#set({ ...this.#state, status: "ready", recording, earlier, ...more });
    };
    publish();

    let checked = 0;
    for (;;) {
      await inbox.woken;
      signal.throwIfAborted();
      let live: DomainEvent[] = [];
      for (const item of inbox.take()) {
        if (!("before" in item)) {
          live.push(item);
          continue;
        }
        // One read answers every jump up to the newest live event of its time.
        if (item.before <= checked + 1) continue;
        await append(fold, live, torn, signal);
        torn &&= live.length === 0;
        live = [];
        const reached = inbox.covered;
        try {
          // What an earlier failed read left out starts at the fold's own end.
          let after = torn ? fold.lastSeq : Math.max(item.after, fold.lastSeq);
          for (let through: number | null = after; through !== null && through < reached; ) {
            const page = await read(after, PAGE_EVENTS);
            torn = false;
            await append(fold, page.events, torn, signal);
            through = page.through;
            after = through ?? after;
          }
          checked = reached;
        } catch (error) {
          signal.throwIfAborted();
          console.error("recorder: could not read the events a live gap may hide", error);
          torn = true;
        }
      }
      await append(fold, live, torn, signal);
      torn &&= live.length === 0;

      const done: { loadingEarlier?: false; earlierError?: string } = {};
      if (this.#wanted > 0 && first !== null) {
        try {
          const range = { after: first.seq - 1, upTo: floor, count: this.#wanted, spread };
          const older = await readNewest(read, range);
          for (const _ of fold.prepend(older.events, SLICE_EVENTS)) {
            await breathe();
            signal.throwIfAborted();
          }
          ({ floor, spread } = older);
        } catch (error) {
          signal.throwIfAborted();
          done.earlierError = errorMessage(error);
        }
        this.#wanted = 0;
        done.loadingEarlier = false;
      }
      publish(done);
      await sleep(PUBLISH_EVERY_MS);
    }
  }
}

/** Appends in slices; `torn` says that history before the first event is not loaded. */
async function append(
  fold: LogFold,
  events: readonly DomainEvent[],
  torn: boolean,
  signal: AbortSignal,
): Promise<void> {
  for (let from = 0; from < events.length; from += SLICE_EVENTS) {
    fold.append(events.slice(from, from + SLICE_EVENTS), torn && from === 0);
    if (from + SLICE_EVENTS < events.length) {
      await breathe();
      signal.throwIfAborted();
    }
  }
}
