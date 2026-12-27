// One thread read back to its first event, for a thread the swarm-wide recording holds only in
// part. It reads `worker_events` from the newest page down, while the live events of the thread
// arrive after them.
//
// The seam: the subscription starts before the first page is asked for, and a page names the
// newest event it had seen. What both bring is folded once, because the fold skips a seq it has.
// A jump in the live seqs may hide an event of this thread, so the newest pages are read again
// until they meet the fold.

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
 * The newest events of `workerId` before `beforeSeq`. Null from a server that
 * cannot say: one too old for the command, or none at all.
 */
export async function workerEvents(
  workerId: string,
  beforeSeq?: number,
): Promise<WorkerEventsPage | null> {
  let raw: unknown;
  try {
    raw = await invoke("worker_events", { workerId, beforeSeq });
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
  /** The thread's newest page before `beforeSeq`; null from a server that cannot give one. */
  readonly read: (thread: string, beforeSeq?: number) => Promise<WorkerEventsPage | null>;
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
  /** Whether the log may hold events of the thread before the first one here. */
  readonly earlier: boolean;
  readonly loadingEarlier: boolean;
  readonly earlierError: string | null;
}

const LOADING: HistoryState = {
  status: "loading",
  error: null,
  recording: null,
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
    if (this.#listeners.size > 0) this.#start();
  };

  readonly loadEarlier = (): void => {
    if (!this.#state.earlier || this.#wanted) return;
    this.#wanted = true;
    this.#set({ ...this.#state, loadingEarlier: true, earlierError: null });
    this.#woken.resolve();
  };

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

  /** The newest page before `before` that holds anything: a page that ran out of time may be empty. */
  async #page(signal: AbortSignal, before?: number): Promise<WorkerEventsPage | null> {
    for (let from = before; ; ) {
      const page = await this.#source.read(this.#thread, from);
      signal.throwIfAborted();
      if (page === null || page.events.length > 0 || page.nextBefore === null) return page;
      from = page.nextBefore;
    }
  }

  /** Everything after the fold's last event, read from the newest page down. */
  async #since(last: number, signal: AbortSignal): Promise<DomainEvent[]> {
    let found: readonly DomainEvent[] = [];
    let before: number | undefined;
    for (;;) {
      const page = await this.#page(signal, before);
      if (page === null) return [...found];
      found = [...page.events, ...found];
      const first = page.events[0]?.seq ?? last;
      if (page.nextBefore === null || page.nextBefore <= last || first <= last) return [...found];
      before = page.nextBefore;
    }
  }

  async #follow(signal: AbortSignal): Promise<void> {
    const fold = this.#fold ?? new LogFold();
    let torn = false;
    const publish = (more: Partial<HistoryState> = {}) => {
      const earlier = this.#before !== null;
      const recording = fold.snapshot(this.#clock, { torn, earlier });
      this.#set({ ...this.#state, status: "ready", recording, earlier, ...more });
    };
    if (this.#fold === null) {
      const newest = await this.#page(signal);
      if (newest === null) {
        this.#run?.abort();
        this.#set({ ...LOADING, status: "unsupported" });
        return;
      }
      fold.append(newest.events);
      this.#fold = fold;
      this.#before = newest.nextBefore;
      publish();
    }

    for (;;) {
      await this.#woken.promise;
      signal.throwIfAborted();
      this.#woken = Promise.withResolvers();
      const live = this.#live.splice(0);
      if (this.#missed) {
        this.#missed = false;
        try {
          const since = await this.#since(fold.lastSeq, signal);
          fold.append(since, torn);
          torn = false;
        } catch (error) {
          signal.throwIfAborted();
          console.error("thread history: could not read the events a live gap may hide", error);
          torn = true;
        }
      }
      fold.append(live, torn);
      torn &&= live.length === 0;
      const done: { loadingEarlier?: false; earlierError?: string } = {};
      if (this.#wanted && this.#before !== null) {
        try {
          const older = await this.#page(signal, this.#before);
          for (const _ of fold.prepend(older?.events ?? [], SLICE_EVENTS)) {
            await sleep(0);
            signal.throwIfAborted();
          }
          this.#before = older?.nextBefore ?? null;
        } catch (error) {
          signal.throwIfAborted();
          done.earlierError = errorMessage(error);
        }
        this.#wanted = false;
        done.loadingEarlier = false;
      }
      publish(done);
      await sleep(PUBLISH_EVERY_MS);
      signal.throwIfAborted();
    }
  }
}
