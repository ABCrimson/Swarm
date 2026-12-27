// One thread read back to its first event, for a thread the swarm-wide recording holds only in
// part. It reads `worker_events` from the newest page down, while the live events of the thread
// arrive after them.
//
// What is held is known as spans of the log's seqs, in which no event of the thread is missing.
// Only what proves that adds one: a page, for the seqs that this one call looked through; live
// events that follow each other without a jump; and what the swarm-wide recording has loaded.
// Between two spans is a gap. It is read, and until it is, the recording says that something is
// missing there. Nothing that is held is ever let go, so no turn leaves the screen.

import * as z from "zod";
import { type DomainEvent, DomainEventSchema } from "#lib/event-bus";
import { getLastSeq } from "#lib/event-cursor";
import { errorMessage } from "#lib/is-error";
import { appLog, isPersisted, type Reach, reachOf } from "#lib/recorder/feed";
import { fields } from "#lib/recorder/payload";
import { LogFold, type Recording, search } from "#lib/recorder/recording";
import { invoke } from "#lib/tauri";

/** At most this often a live thread is folded into a new recording. */
const PUBLISH_EVERY_MS = 250;
/** Events folded between two breaths. */
const SLICE_EVENTS = 2000;
/** The events that say what a thread is: its name, its place, and its agent with the model. */
const TELLING = [
  "worker_spawned",
  "worktree_created",
  "agent_session_started",
  "agent_model_changed",
];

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
 * The newest events of `workerId` before `beforeSeq` and after `afterSeq`, of `types` if any are
 * given. Null from a server that cannot say: one too old for the command, or none at all.
 */
export async function workerEvents(
  workerId: string,
  beforeSeq?: number,
  afterSeq?: number,
  types?: readonly string[],
): Promise<WorkerEventsPage | null> {
  let raw: unknown;
  try {
    raw = await invoke("worker_events", { workerId, beforeSeq, afterSeq, types });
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
   * The thread's newest page before `beforeSeq`, of what came after `afterSeq` and is of `types`;
   * null from a server that cannot give one.
   */
  readonly read: (
    thread: string,
    beforeSeq?: number,
    afterSeq?: number,
    types?: readonly string[],
  ) => Promise<WorkerEventsPage | null>;
  readonly subscribe: (listener: (event: DomainEvent) => void) => () => void;
  readonly head: () => number;
  /** How far the reader of the shared log has come with a recording of it; null for an old one. */
  readonly reachOf: (shared: Recording) => Reach | null;
}

const appHistory: HistorySource = {
  read: workerEvents,
  subscribe: appLog.subscribe,
  head: getLastSeq,
  reachOf,
};

export interface HistoryState {
  /**
   * `idle`: nobody asked for more than the shared recording. `unsupported`: the server is too old,
   * and the swarm-wide log is all there is.
   */
  readonly status: "idle" | "loading" | "ready" | "failed" | "unsupported";
  readonly error: string | null;
  readonly recording: Recording | null;
  /** From this seq on every event of the thread is here; null when none is missing before it. */
  readonly from: number | null;
  /** Whether the log may hold events of the thread before {@link from}. */
  readonly earlier: boolean;
  readonly loadingEarlier: boolean;
  readonly earlierError: string | null;
}

/** The state over the swarm-wide recording. */
export interface HistoryView extends HistoryState {
  /**
   * Whether what is missing between the events here is being read, or will be once somebody reads
   * on. False when a read of it has failed and the shared log, which reads by itself, does not have
   * it either, until it is here or asked for anew.
   */
  readonly closing: boolean;
}

const IDLE: HistoryState = {
  status: "idle",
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

/** The seqs after `after` and up to `to`: a stretch that is held whole, or one that is missing. */
interface Span {
  readonly after: number;
  readonly to: number;
}

/** `spans` and `more` as one list, in order, no two of which touch. */
function joined(spans: readonly Span[], more: readonly Span[]): Span[] {
  const all: Span[] = [];
  for (const { after, to } of [...spans, ...more].sort((a, b) => a.after - b.after)) {
    const last = all.at(-1);
    if (last === undefined || after > last.to) all.push({ after, to });
    else if (to > last.to) all[all.length - 1] = { after: last.after, to };
  }
  return all;
}

/** What is missing between `spans`, which are in order. */
const gapsIn = (spans: readonly Span[]): Span[] =>
  spans.slice(1).map(({ after }, i) => ({ after: spans[i]?.to ?? after, to: after }));

/** What of `span` is in none of `spans`, which are in order. */
function without(span: Span, spans: readonly Span[]): Span[] {
  const left: Span[] = [];
  let { after } = span;
  for (const known of spans) {
    if (known.after > after) left.push({ after, to: Math.min(known.after, span.to) });
    after = Math.max(after, known.to);
  }
  left.push({ after, to: span.to });
  return left.filter(({ after, to }) => to > after);
}

/** Where `recording` holds everything that the log holds, which was read up to the seq `read`. */
function spansOf({ log, earlier, tears }: Recording, read: number): Span[] {
  const [first] = log;
  if (first === undefined) return [];
  const whole = {
    after: earlier ? first.seq - 1 : -1,
    to: Math.max(read, log.seqAt(Number.POSITIVE_INFINITY)),
  };
  return without(
    whole,
    tears.map(({ fromSeq, toSeq }) => ({ after: fromSeq, to: toSeq - 1 })),
  );
}

/** Whether a page brought the result of a tool only in part. */
const isCut = ({ payload }: DomainEvent): boolean => fields(payload).truncated === true;

/** The events of one thread that are here, the spans in which none of them is missing, and their fold. */
class Held {
  #rows: DomainEvent[] = [];
  #spans: readonly Span[] = [];
  #fold = new LogFold();
  /** How many of the rows are folded. */
  #folded = 0;
  /** The seqs of the rows right before which something is missing. */
  #breaks: ReadonlySet<number> = new Set();
  #last: { readonly version: number; readonly recording: Recording } | null = null;
  /** Counts the changes among the rows that were here, after which all of them are folded anew. */
  edits = 0;
  /** Counts the changes that a recording shows. */
  version = 0;

  get spans(): readonly Span[] {
    return this.#spans;
  }

  get isEmpty(): boolean {
    return this.#rows.length === 0;
  }

  /** Where the lowest span begins: -1 at the thread's first event, infinity while nothing is known. */
  get after(): number {
    return this.#spans[0]?.after ?? Number.POSITIVE_INFINITY;
  }

  /** Where the highest span ends. */
  get to(): number {
    return this.#spans.at(-1)?.to ?? -1;
  }

  /** Whether the first of the gaps begins before `seq`, and ends by `to`. */
  lacksBefore(seq: number, to = Number.POSITIVE_INFINITY): boolean {
    const [first, second] = this.#spans;
    return first !== undefined && second !== undefined && first.to < seq && second.after <= to;
  }

  /** The seq of the last event. */
  get last(): number {
    return this.#rows.at(-1)?.seq ?? -1;
  }

  /** From this seq on a tear tells of all that is missing; null when that is from the thread's beginning. */
  get from(): number | null {
    // A tear stands between two events, or behind the last one.
    const [first] = this.#rows;
    const gap = first && gapsIn(this.#spans).findLast(({ to }) => to < first.seq);
    const after = gap?.to ?? this.after;
    return after === -1 ? null : after + 1;
  }

  /** Whether something is missing behind the last event. */
  get isTorn(): boolean {
    return gapsIn(this.#spans).some(({ after }) => after >= this.last);
  }

  /** Whether it goes back before the seq after `after`, with an event there or to the thread's beginning. */
  goesBelow(after: number): boolean {
    const [first] = this.#rows;
    return this.after < after && (this.after === -1 || (first !== undefined && first.seq <= after));
  }

  /** The rows from the `count`th on. */
  rowsFrom(count: number): readonly DomainEvent[] {
    return this.#rows.slice(count);
  }

  get length(): number {
    return this.#rows.length;
  }

  /** The same events in the same spans, not folded. */
  copy(): Held {
    const copy = new Held();
    copy.#rows = this.#rows.slice();
    copy.#spans = this.#spans;
    copy.#breaks = this.#breaks;
    copy.edits = this.edits;
    return copy;
  }

  /** Adds `rows`, in the order of their seqs, and `spans`, in which they are all there is of the thread. */
  take(rows: readonly DomainEvent[], spans: readonly Span[]): void {
    const { last, length } = this;
    const told = `${this.from} ${this.isTorn}`;
    const older = rows.filter((row) => {
      if (row.seq > last) return false;
      const here = this.#rows[search(length, (i) => (this.#rows[i]?.seq ?? 0) < row.seq)];
      return here?.seq !== row.seq || (isCut(here) && !isCut(row));
    });
    if (older.length > 0) {
      const bySeq = new Map([...this.#rows, ...older].map((row) => [row.seq, row]));
      this.#rows = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    }
    for (const row of rows) if (row.seq > last) this.#rows.push(row);
    this.#spans = joined(this.#spans, spans);

    const breaks = gapsIn(this.#spans).flatMap(({ after }) => {
      const before = search(this.length, (i) => (this.#rows[i]?.seq ?? 0) <= after);
      return before === 0 ? [] : (this.#rows[before]?.seq ?? []);
    });
    const isSame = breaks.filter((seq) => seq <= last).join() === [...this.#breaks].join();
    this.#breaks = new Set(breaks);
    if (older.length > 0 || !isSame) {
      this.edits += 1;
      this.#fold = new LogFold();
      this.#folded = 0;
    }
    if (
      !isSame ||
      older.length > 0 ||
      length !== this.length ||
      told !== `${this.from} ${this.isTorn}`
    )
      this.version += 1;
  }

  /** Folds what is not folded yet, yielding between slices of `size` events. */
  *folding(size = Number.POSITIVE_INFINITY): Generator<void, void> {
    for (let left = size; ; left -= 1) {
      const row = this.#rows[this.#folded];
      if (row === undefined) return;
      if (left === 0) {
        left = size;
        yield;
        // What came meanwhile may have changed what is next.
        continue;
      }
      this.#fold.append([row], this.#breaks.has(row.seq));
      this.#folded += 1;
    }
  }

  /** The recording of it all, `clock` being the newest time known. */
  snapshot(clock: number): Recording {
    if (this.#last?.version === this.version && clock < this.#fold.silenceAt)
      return this.#last.recording;
    for (const _ of this.folding());
    const recording = this.#fold.snapshot(clock, {
      torn: this.isTorn,
      earlier: this.from !== null,
    });
    this.#last = { version: this.version, recording };
    return recording;
  }
}

/** Live events that follow each other without a jump: a span, and what of it is the thread's. */
interface Run {
  readonly after: number;
  to: number;
  readonly rows: DomainEvent[];
}

/** What {@link ThreadHistory.over} answered last, and of what. */
interface View {
  readonly shared: Recording | null;
  readonly state: HistoryState;
  readonly closing: boolean;
  readonly held: Held;
  readonly version: number;
  readonly seen: HistoryView;
}

export class ThreadHistory {
  readonly #thread: string;
  readonly #source: HistorySource;
  readonly #slice: number;
  readonly #listeners = new Set<() => void>();
  #state = IDLE;
  #run: AbortController | null = null;
  /** What was read, heard and taken from the shared recording. With a page of its own it outlives a pause. */
  #held = new Held();
  #hasPages = false;
  /** Where the shared recording is whole, and where one that was here before it was. */
  #shared: readonly Span[] = [];
  #joined: readonly Span[] = [];
  /** Up to where the shared recording was read when it was taken in. */
  #read = -1;
  #view: View | null = null;
  /** What was heard and is not among what is held yet. The last one goes on. */
  #runs: Run[] = [];
  #heard = 0;
  #clock = 0;
  #woken = Promise.withResolvers<void>();
  /** Whether what is missing is to be read. After a failure that waits for the next reason to ask. */
  #isDue = false;
  /** What was missing before this seq could not be read; -1 while no read failed. */
  #failedTo = -1;
  /** Whether events before the first one here are asked for. */
  #isWanted = false;
  /** Whether {@link tell} has answered, or is about to. */
  #isTold = false;

  constructor(thread: string, source: HistorySource = appHistory, slice: number = SLICE_EVENTS) {
    this.#thread = thread;
    this.#source = source;
    this.#slice = slice;
  }

  readonly getState = (): HistoryState => this.#state;

  /** Whether it would be missed by nobody. */
  get isBare(): boolean {
    return !this.#hasPages && this.#listeners.size === 0;
  }

  /**
   * The state with all that the swarm-wide recording `shared` holds of the thread: the recording
   * is `shared` itself while nothing is held that it lacks. It reads nothing, and answers the same
   * until something changes, so a render may ask.
   */
  readonly over = (shared: Recording | null): HistoryView => {
    const reach = shared === null ? null : this.#source.reachOf(shared);
    const read = reach?.to ?? -1;
    // What is heard and never recorded brings no new recording, but closes a gap that held no more.
    const isFurther = read > this.#read && this.#held.lacksBefore(Number.POSITIVE_INFINITY);
    if (shared !== null && (shared !== this.#view?.shared || isFurther)) this.#join(shared, read);
    const closing = this.#closes(reach?.isBehind === true ? read : Number.POSITIVE_INFINITY);
    const state = this.#state;
    const held = this.#held;
    const { version } = held;
    const was = this.#view;
    if (
      was?.shared === shared &&
      was.state === state &&
      was.closing === closing &&
      was.held === held &&
      was.version === version
    )
      return was.seen;
    const isOwn = shared === null ? this.#hasPages || !held.isEmpty : this.#adds(shared);
    const seen = isOwn
      ? {
          ...state,
          closing,
          recording: held.snapshot(Math.max(this.#clock, shared?.now ?? 0)),
          from: held.from,
          earlier: held.from !== null,
        }
      : { ...state, closing, recording: shared };
    this.#view = { shared, state, closing, held, version, seen };
    return seen;
  };

  /** Listens without reading. The last one to leave pauses the reading. */
  readonly watch = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) this.#pause();
    };
  };

  /** Reads while somebody listens, and goes on after a pause from what is here. */
  readonly subscribe = (listener: () => void): (() => void) => {
    const leave = this.watch(listener);
    if (this.#run === null) this.#start();
    return leave;
  };

  /**
   * Starts reading when the shared recording, which begins at the seq `first`, `lacks` the
   * thread's beginning, or goes on with it, and reads on until it goes back further than that. A
   * recording that was read anew can begin after what is here, and what lies between is read too.
   */
  readonly reach = (first: number | null, lacks: boolean): void => {
    if (this.#run === null) {
      if (lacks || this.#hasPages) this.#start();
      return;
    }
    if (this.#state.status !== "ready" || first === null) return;
    if (this.#held.lacksBefore(first)) {
      this.#isDue = true;
      this.#woken.resolve();
    }
    if (this.#isWanted) return;
    if (this.#held.after > -1 && !this.#held.goesBelow(first - 1)) this.#want();
  };

  /** Asks again for what could not be read. */
  readonly retry = (): void => {
    if (this.#run !== null) this.#start();
  };

  /** The page before the first event here; after a failed start the first page is read again. */
  readonly loadEarlier = (): void => {
    if (this.#state.status === "failed") this.retry();
    if (this.#state.status !== "ready" || !this.#state.earlier || this.#isWanted) return;
    this.#want();
  };

  /**
   * The thread as it is here, with what the log says before that of what the thread is
   * ({@link TELLING}): its turns can fill many pages, and those are read only when somebody wants
   * them. Answers once, and null from then on; after a read of it failed it may be asked again.
   */
  readonly tell = async (): Promise<Recording | null> => {
    if (this.#isTold) return null;
    this.#isTold = true;
    const events: DomainEvent[] = [];
    try {
      for (let before = this.#held.from; before !== null; ) {
        const page = await this.#source.read(this.#thread, before, undefined, TELLING);
        // Nobody waits for it any more, or the server is too old.
        if (page === null || this.#listeners.size === 0) {
          this.#isTold = false;
          return null;
        }
        events.unshift(...page.events);
        before = page.nextBefore;
      }
    } catch (error) {
      console.error("thread history: could not read what the thread is", error);
      this.#isTold = false;
      return null;
    }
    const [first] = events;
    if (first === undefined) return null;
    // Only the first of them is a proof of what lies there: a break after it says that more is missing.
    const whole = this.#held.copy();
    whole.take(events, [{ after: first.seq - 1, to: first.seq }]);
    return whole.snapshot(this.#clock);
  };

  /**
   * Whether what is missing is being read or about to be, as all of it is until a read of it fails.
   * What then lies after `judged` is still for the shared log to bring.
   */
  #closes(judged: number): boolean {
    if (this.#run === null) return this.#hasPages;
    const failedTo = this.#run.signal.aborted ? Number.POSITIVE_INFINITY : this.#failedTo;
    return !this.#held.lacksBefore(failedTo, judged);
  }

  #want(): void {
    this.#isWanted = true;
    this.#isDue ||= this.#missing().length > 0;
    this.#set({ ...this.#state, loadingEarlier: true, earlierError: null });
    this.#woken.resolve();
  }

  #set(state: HistoryState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  #start(): void {
    this.#run?.abort();
    const run = new AbortController();
    this.#run = run;
    // One tick for both, so that no event falls between them.
    this.#heard = this.#source.head();
    const unsubscribe = this.#source.subscribe((event) => this.#hear(event));
    this.#runs = [{ after: this.#heard, to: this.#heard, rows: [] }];
    this.#isDue = true;
    this.#failedTo = -1;
    this.#isWanted = false;
    this.#woken = Promise.withResolvers();
    if (this.#hasPages) this.#woken.resolve();
    run.signal.addEventListener("abort", () => {
      unsubscribe();
      this.#woken.resolve();
    });
    this.#set(
      this.#hasPages ? { ...this.#state, loadingEarlier: false } : { ...IDLE, status: "loading" },
    );
    void this.#follow(run.signal).catch((error: unknown) => {
      if (run.signal.aborted) return;
      run.abort();
      this.#set({ ...this.#state, status: "failed", error: errorMessage(error) });
    });
  }

  #pause(): void {
    this.#run?.abort();
    this.#run = null;
    this.#shared = [];
    this.#view = null;
    if (this.#hasPages) return;
    this.#held = new Held();
    this.#joined = [];
    this.#state = IDLE;
  }

  #hear(event: DomainEvent): void {
    const { seq } = event;
    if (seq <= this.#heard) return;
    let run = this.#runs.at(-1);
    if (run === undefined || seq > this.#heard + 1) {
      run = { after: seq - 1, to: seq, rows: [] };
      this.#runs.push(run);
      this.#isDue = true;
    }
    run.to = seq;
    this.#heard = seq;
    this.#clock = Math.max(this.#clock, event.ts);
    if (this.#isMine(event) && isPersisted(event)) run.rows.push(event);
    if (run.rows.length > 0 || this.#isDue) this.#woken.resolve();
  }

  /** The server's own rule for whose event it is: an envelope's origin is not it. */
  #isMine({ payload }: DomainEvent): boolean {
    return fields(payload).workerId === this.#thread;
  }

  /** Takes in what `shared` holds of the thread and was not looked at before. */
  #join(shared: Recording, read: number): void {
    this.#read = read;
    this.#shared = spansOf(shared, read);
    const spans = this.#shared.flatMap((span) => without(span, this.#joined));
    if (spans.length === 0) return;
    // A recording that was read anew may begin after what was heard since the last fold.
    if (this.#hasPages) this.#settle(false);
    this.#joined = joined(this.#joined, spans);
    const rows = spans.flatMap(({ after, to }) =>
      shared.log
        .between(after + 1, to)
        .filter((event) => this.#isMine(event))
        .toArray(),
    );
    this.#held.take(rows, spans);
  }

  /** Whether something is held that `shared` lacks, or is known to be missing where `shared` says nothing. */
  #adds({ tears }: Recording): boolean {
    const [lowest] = this.#shared;
    return (
      this.#held.goesBelow(lowest?.after ?? Number.POSITIVE_INFINITY) ||
      this.#held.last > (this.#shared.at(-1)?.to ?? -1) ||
      this.#held.isTorn ||
      (this.#hasPages &&
        tears.some(({ fromSeq, toSeq }) =>
          this.#held.spans.some(({ after, to }) => after < toSeq - 1 && to > fromSeq),
        ))
    );
  }

  /** What is missing between the seqs that are held, that were heard, and `more`. */
  #missing(more: readonly Span[] = []): Span[] {
    const runs = this.#runs.filter((run) => this.#tells(run));
    return gapsIn(joined(this.#held.spans, [...runs, ...more]));
  }

  /** Whether what lies between `run` and a page above it is missing, and not just earlier. */
  #tells({ rows, to }: Run): boolean {
    return rows.length > 0 || to > this.#held.after;
  }

  /** Takes in what was heard: `all` of it, or only what follows on what is held. */
  #settle(all: boolean): void {
    const { to } = this.#held;
    const { taken = [], left = [] } = Object.groupBy(this.#runs, ({ after }) =>
      all || after <= to ? "taken" : "left",
    );
    this.#runs = left;
    // All in one, as each `take` costs as much as all the spans, and a long replay can jump thousands of times.
    const spans = taken.filter((run) => this.#tells(run));
    this.#held.take(
      spans.flatMap(({ rows }) => rows),
      spans,
    );
    if (this.#runs.length === 0) this.#runs.push({ after: this.#heard, to: this.#heard, rows: [] });
  }

  /**
   * One call, and the span that it proves: without `before` up to the newest event that was in
   * the log, which held everything that had been heard. Ends the reading at a server that cannot
   * read one thread.
   */
  async #ask(
    signal: AbortSignal,
    before?: number,
    ...after: [seq?: number]
  ): Promise<{ readonly events: readonly DomainEvent[]; readonly span: Span }> {
    const heard = this.#heard;
    const page = await this.#source.read(this.#thread, before, ...after);
    signal.throwIfAborted();
    if (page === null) {
      this.#run?.abort();
      this.#set({ ...IDLE, status: "unsupported" });
      throw signal.reason;
    }
    const { events, nextBefore, asOfSeq } = page;
    return {
      events,
      span: {
        after: Math.max(after[0] ?? -1, (nextBefore ?? 0) - 1),
        to: before === undefined ? Math.max(asOfSeq, heard, events.at(-1)?.seq ?? -1) : before - 1,
      },
    };
  }

  /** Adds what was read. What was held stays as it is until the whole is folded anew. */
  async #take(
    events: readonly DomainEvent[],
    spans: readonly Span[],
    signal: AbortSignal,
  ): Promise<void> {
    for (;;) {
      const held = this.#held;
      const { edits, length } = held;
      const next = held.copy();
      next.take(events, spans);
      if (next.edits === edits) {
        held.take(events, spans);
        return;
      }
      for (const _ of next.folding(this.#slice)) {
        await sleep(0);
        signal.throwIfAborted();
      }
      if (held.edits !== edits) continue;
      next.take(held.rowsFrom(length), held.spans);
      this.#held = next;
      return;
    }
  }

  /**
   * Reads the first page, or what came since and what else is missing, from the newest down, and
   * takes in what was heard. Nothing of it is shown before it reaches what is held.
   */
  async #close(signal: AbortSignal): Promise<void> {
    if (!this.#isDue) {
      this.#settle(true);
      return;
    }
    this.#isDue = false;
    const events: (readonly DomainEvent[])[] = [];
    const spans: Span[] = [];
    let failed = false;
    try {
      let page = this.#hasPages
        ? await this.#ask(signal, undefined, this.#missing()[0]?.after ?? this.#held.to)
        : await this.#ask(signal);
      for (;;) {
        events.unshift(page.events);
        spans.push(page.span);
        const { after } = page.span;
        const gaps = this.#missing(spans);
        const next = gaps.findLast(({ to }) => to <= after);
        if (next === undefined) break;
        page = await this.#ask(signal, next.to + 1, gaps[0]?.after);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!this.#hasPages && spans.length === 0) throw error;
      console.error("thread history: could not read the events a live gap may hide", error);
      failed = true;
    }
    await this.#take(events.flat(), spans, signal);
    this.#hasPages = true;
    // Behind a place that could not be read, what was heard is shown all the same.
    this.#settle(failed);
    if (failed) this.#failedTo = this.#held.to;
  }

  /** Reads down to an event before the first one here; why that failed, or null. */
  async #down(signal: AbortSignal): Promise<string | null> {
    const events: (readonly DomainEvent[])[] = [];
    const { after: start } = this.#held;
    let after = start;
    let failed: string | null = null;
    try {
      // A page that ran out of time may be empty.
      while (after > -1 && events.every((page) => page.length === 0)) {
        const page = await this.#ask(signal, after + 1);
        events.unshift(page.events);
        ({ after } = page.span);
      }
    } catch (error) {
      signal.throwIfAborted();
      failed = errorMessage(error);
    }
    await this.#take(events.flat(), [{ after, to: start }], signal);
    return failed;
  }

  async #publish(signal: AbortSignal, earlierError = this.#state.earlierError): Promise<void> {
    for (const _ of this.#held.folding(this.#slice)) {
      await sleep(0);
      signal.throwIfAborted();
    }
    const { from } = this.#held;
    this.#set({
      ...this.#state,
      status: "ready",
      recording: this.#held.snapshot(this.#clock),
      from,
      earlier: from !== null,
      loadingEarlier: this.#isWanted,
      earlierError,
    });
  }

  async #follow(signal: AbortSignal): Promise<void> {
    if (!this.#hasPages) {
      const lowest = this.#shared[0]?.after ?? Number.POSITIVE_INFINITY;
      await this.#close(signal);
      this.#isWanted = !this.#held.goesBelow(lowest);
      if (this.#isWanted) this.#woken.resolve();
      await this.#publish(signal);
    }
    for (;;) {
      await this.#woken.promise;
      signal.throwIfAborted();
      this.#woken = Promise.withResolvers();
      await this.#close(signal);
      let earlierError: string | null | undefined;
      if (this.#isWanted) {
        earlierError = await this.#down(signal);
        this.#isWanted = false;
      }
      await this.#publish(signal, earlierError);
      await sleep(PUBLISH_EVERY_MS);
      signal.throwIfAborted();
    }
  }
}
