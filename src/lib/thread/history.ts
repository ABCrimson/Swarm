// One thread read back to its first event, for a thread the swarm-wide recording holds only in
// part. It reads `worker_events` from the newest page down, while the live events of the thread
// arrive after them.
//
// The seam: the subscription starts before the first page is asked for, and a page names the
// newest event it had seen. What both bring is folded once, because the fold skips a seq it has.
// A jump in the live seqs may hide an event of this thread, so what came after the last seq that
// is sure is read again.

import * as z from "zod";
import { type DomainEvent, DomainEventSchema } from "#lib/event-bus";
import { getLastSeq } from "#lib/event-cursor";
import { errorMessage } from "#lib/is-error";
import { appLog, isPersisted } from "#lib/recorder/feed";
import { fields } from "#lib/recorder/payload";
import { LogFold, type Recording } from "#lib/recorder/recording";
import { invoke } from "#lib/tauri";

/** At most this often a live thread is folded into a new recording. */
const PUBLISH_EVERY_MS = 250;
/** Events folded between two breaths. */
const SLICE_EVENTS = 2000;

const PageSchema = z.object({
  events: z.array(z.unknown()),
  nextBefore: z.int().nonnegative().nullable(),
  asOfSeq: z.int().nonnegative(),
});

/** One page of one thread's events (Rust's `WorkerEventsPage`). */
export interface WorkerEventsPage {
  /** Oldest first inside the page; pages run newest first. */
  readonly events: readonly DomainEvent[];
  /** Where the next page down begins; null once the thread's first event is read. */
  readonly nextBefore: number | null;
  readonly asOfSeq: number;
}

/**
 * The newest events of `workerId` before `beforeSeq` and after `afterSeq`. Null
 * from a server that cannot say: one too old for the command, or none at all.
 */
export async function workerEvents(
  workerId: string,
  beforeSeq?: number,
  afterSeq?: number,
): Promise<WorkerEventsPage | null> {
  let raw: unknown;
  try {
    raw = await invoke("worker_events", { workerId, beforeSeq, afterSeq });
  } catch (err) {
    if (typeof err === "string" && err.startsWith("Unknown Command:")) return null;
    throw err;
  }
  if (raw == null) return null;
  const { events: rows, nextBefore, asOfSeq } = PageSchema.parse(raw);
  const events = rows.flatMap((row) => {
    const parsed = DomainEventSchema.safeParse(row);
    if (parsed.success) return [parsed.data];
    console.error("thread history: skipped an invalid event row", parsed.error.issues);
    return [];
  });
  return { events, nextBefore, asOfSeq };
}

export interface HistorySource {
  /**
   * The thread's newest page before `beforeSeq`, of what came after `afterSeq`;
   * null from a server that cannot give one.
   */
  readonly read: (
    thread: string,
    beforeSeq?: number,
    afterSeq?: number,
  ) => Promise<WorkerEventsPage | null>;
  readonly subscribe: (listener: (event: DomainEvent) => void) => () => void;
  readonly head: () => number;
}

const appHistory: HistorySource = {
  read: workerEvents,
  subscribe: appLog.subscribe,
  head: getLastSeq,
};

export interface HistoryState {
  /** `unsupported`: the server is too old, and the swarm-wide log is all there is. */
  readonly status: "loading" | "ready" | "failed" | "unsupported";
  readonly error: string | null;
  readonly recording: Recording | null;
  /** From this seq on every event of the thread is here; null when none is missing before it. */
  readonly from: number | null;
  /** Whether the log may hold events of the thread before {@link from}. */
  readonly earlier: boolean;
  readonly loadingEarlier: boolean;
  readonly earlierError: string | null;
}

const LOADING: HistoryState = {
  status: "loading",
  error: null,
  recording: null,
  from: null,
  earlier: false,
  loadingEarlier: false,
  earlierError: null,
};

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export class ThreadHistory {
  readonly #thread: string;
  readonly #source: HistorySource;
  readonly #listeners = new Set<() => void>();
  #state = LOADING;
  #run: AbortController | null = null;
  /** What is read so far, and where the next page down begins; both outlive a pause. */
  #fold: LogFold | null = null;
  #before: number | null = null;
  /** Every event of the thread up to this seq was read or heard. */
  #through = 0;
  /** How far down is read without being asked again: {@link reach}. */
  #floor = Number.POSITIVE_INFINITY;
  /** A page on the way down failed: the next one is read when somebody asks, not with every event. */
  #stalled = false;
  #woken = Promise.withResolvers<void>();
  #live: DomainEvent[] = [];
  #heard = 0;
  #clock = 0;
  #missed = false;
  #wanted = false;

  constructor(thread: string, source: HistorySource = appHistory) {
    this.#thread = thread;
    this.#source = source;
  }

  readonly getState = (): HistoryState => this.#state;

  /**
   * Reads while somebody listens. The last one to leave pauses it, and the next one to come
   * goes on from the pages that are here, as after a gap.
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (this.#run === null) this.#start();
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size > 0) return;
      this.#run?.abort();
      this.#run = null;
    };
  };

  /** Reads the thread again from its newest page. */
  readonly retry = (): void => {
    this.#fold = null;
    if (this.#listeners.size === 0) return;
    this.#start();
    this.#set(this.#state);
  };

  /** Reads down to `seq`, in as many pages as that takes. */
  readonly reach = (seq: number): void => {
    this.#floor = Math.min(this.#floor, seq);
    this.#stalled = false;
    if (this.#isAbove()) this.#woken.resolve();
  };

  /** The page before the first one here; after a failed start the first page is read again. */
  readonly loadEarlier = (): void => {
    if (this.#state.status === "failed") this.retry();
    if (!this.#state.earlier || this.#wanted) return;
    this.#wanted = true;
    this.#stalled = false;
    this.#set({ ...this.#state, loadingEarlier: true, earlierError: null });
    this.#woken.resolve();
  };

  /** Whether pages down to the floor are still to be read. */
  #isAbove(): boolean {
    return !this.#stalled && this.#before !== null && this.#before > this.#floor;
  }

  #set(state: HistoryState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  #start(): void {
    this.#run?.abort();
    const run = new AbortController();
    this.#run = run;
    this.#live = [];
    this.#missed = this.#fold !== null;
    this.#wanted = false;
    this.#stalled = false;
    this.#heard = this.#source.head();
    this.#woken = Promise.withResolvers();
    if (this.#missed) this.#woken.resolve();
    this.#state = this.#fold === null ? LOADING : { ...this.#state, loadingEarlier: false };
    const unsubscribe = this.#source.subscribe((event) => this.#hear(event));
    run.signal.addEventListener("abort", () => {
      unsubscribe();
      this.#woken.resolve();
    });
    void this.#follow(run.signal).catch((error: unknown) => {
      if (run.signal.aborted) return;
      run.abort();
      this.#set({ ...this.#state, status: "failed", error: errorMessage(error) });
    });
  }

  #hear(event: DomainEvent): void {
    if (event.seq <= this.#heard) return;
    if (this.#heard > 0 && event.seq > this.#heard + 1) this.#missed = true;
    this.#heard = event.seq;
    this.#clock = Math.max(this.#clock, event.ts);
    // The server's own rule for whose event it is: an envelope's origin is not it.
    const mine = Reflect.get(fields(event.payload), "workerId") === this.#thread;
    if (mine && isPersisted(event)) this.#live.push(event);
    if (this.#live.length > 0 || this.#missed) this.#woken.resolve();
  }

  /**
   * The newest page before `before` that holds anything: a page that ran out of time may be
   * empty. Null from a server that cannot read one thread, which ends the reading.
   */
  async #page(
    signal: AbortSignal,
    before?: number,
    ...after: [seq?: number]
  ): Promise<WorkerEventsPage | null> {
    const [last = -1] = after;
    for (let from = before; ; ) {
      const page = await this.#source.read(this.#thread, from, ...after);
      signal.throwIfAborted();
      if (page === null) {
        this.#run?.abort();
        this.#set({ ...LOADING, status: "unsupported" });
        return null;
      }
      const { events, nextBefore } = page;
      if (events.length > 0 || nextBefore === null || nextBefore <= last + 1) return page;
      from = nextBefore;
    }
  }

  /** Everything after the seq `last`, read from the newest page down. */
  async #since(
    last: number,
    signal: AbortSignal,
  ): Promise<Pick<WorkerEventsPage, "events" | "asOfSeq"> | null> {
    const pages: (readonly DomainEvent[])[] = [];
    let asOfSeq = 0;
    for (let before: number | undefined; ; ) {
      const page = await this.#page(signal, before, last);
      if (page === null) return null;
      pages.unshift(page.events);
      asOfSeq ||= page.asOfSeq;
      const { nextBefore } = page;
      if (nextBefore === null || nextBefore <= last + 1) return { events: pages.flat(), asOfSeq };
      before = nextBefore;
    }
  }

  async #follow(signal: AbortSignal): Promise<void> {
    const fold = this.#fold ?? new LogFold();
    let torn = false;
    const publish = (more: Partial<HistoryState> = {}) => {
      const from = this.#before;
      const earlier = from !== null;
      const recording = fold.snapshot(this.#clock, { torn, earlier });
      this.#set({ ...this.#state, status: "ready", recording, from, earlier, ...more });
    };
    if (this.#fold === null) {
      const newest = await this.#page(signal);
      if (newest === null) return;
      fold.append(newest.events);
      this.#fold = fold;
      this.#before = newest.nextBefore;
      this.#through = newest.asOfSeq;
      publish();
    }
    if (this.#isAbove()) this.#woken.resolve();

    for (;;) {
      await this.#woken.promise;
      signal.throwIfAborted();
      this.#woken = Promise.withResolvers();
      const live = this.#live.splice(0);
      let through = Math.max(this.#through, this.#heard);
      if (this.#missed) {
        this.#missed = false;
        try {
          const since = await this.#since(Math.max(this.#through, fold.lastSeq), signal);
          if (since === null) return;
          // It begins where the last read that came did, so what one failed to bring is here too.
          fold.append(since.events);
          through = Math.max(through, since.asOfSeq);
          torn = false;
        } catch (error) {
          signal.throwIfAborted();
          console.error("thread history: could not read the events a live gap may hide", error);
          torn = true;
          through = this.#through;
        }
      }
      this.#through = through;
      fold.append(live, torn);
      torn &&= live.length === 0;
      const done: { loadingEarlier?: false; earlierError?: string | null } = {};
      if (this.#before !== null && (this.#wanted || this.#isAbove())) {
        const older: (readonly DomainEvent[])[] = [];
        let before: number | null = this.#before;
        done.earlierError = null;
        try {
          do {
            const page = await this.#page(signal, before);
            if (page === null) return;
            older.unshift(page.events);
            before = page.nextBefore;
          } while (before !== null && before > this.#floor);
        } catch (error) {
          signal.throwIfAborted();
          done.earlierError = errorMessage(error);
          this.#stalled = true;
        }
        // Once for all pages: each time everything is folded again.
        for (const _ of fold.prepend(older.flat(), SLICE_EVENTS)) {
          await sleep(0);
          signal.throwIfAborted();
        }
        this.#before = before;
        this.#wanted = false;
        done.loadingEarlier = false;
      }
      publish(done);
      await sleep(PUBLISH_EVERY_MS);
      signal.throwIfAborted();
    }
  }
}
