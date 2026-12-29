/**
 * What a thread changed, as git says it now, read in one order: the seal of
 * what a ship would send, then the list, then the patches of the open files.
 * What is read before a seal is never said to be under it, so whatever changes
 * after the seal makes the server refuse the ship, and whatever changed before
 * it is in what was read after it.
 *
 * One reading runs at a time. A wish during it is one more reading after it.
 * What stands stays while it is read again, and when that fails.
 *
 * @module useChanges
 */

import {
  startTransition,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { errorMessage } from "#lib/is-error";
import { toShipError } from "#lib/ship-error";
import { gitShipPreflight } from "#lib/tauri";
import { type WorkerChanges, workerChanges, workerFileDiff } from "#lib/thread/changes";
import type { ThreadRow } from "#lib/thread/threads";
import { useLink } from "#store/link";
import type { ShipError, ShipPreflight, StagingMode } from "#store/types";

/** One open file: its patch, and the seal under which its reading began. */
export interface OpenFile {
  readonly patch: { readonly text: string; readonly truncated: boolean } | null;
  readonly error: string | null;
  readonly seal: string | null;
}

export interface Changes {
  /** Null: not read yet. `error` then says why, if it failed. */
  readonly list: WorkerChanges | null;
  /** The seal under which `list` was read; null when the server gives none or there is nothing to ship from. */
  readonly seal: string | null;
  readonly preflight: ShipPreflight | null;
  readonly preflightError: ShipError | null;
  /**
   * Whether `preflight` says what stands there now, as far as anybody here can tell: its reading did not
   * fail and began after the last turn, and since then none has begun, nobody left the window, and the
   * server was there. Whoever goes to an editor changes files that nothing tells of.
   */
  readonly isCurrent: boolean;
  /** Whether `preflight` was read since the newest ship stands as it does: one that ended sent what stood there before. */
  readonly isAfterShip: boolean;
  readonly mode: StagingMode;
  readonly setMode: (mode: StagingMode) => void;
  readonly open: ReadonlyMap<string, OpenFile>;
  readonly toggle: (path: string) => void;
  readonly reading: boolean;
  readonly error: string | null;
  /** The server knows the two commands. */
  readonly offered: boolean;
  /** Reads all of it again; resolves when a reading that began after the call has ended, also when it failed. */
  readonly read: () => Promise<void>;
}

/** What `worker_changes` answers for a thread without a worktree. Of a chat no server is asked. */
const NO_WORKTREE = "This Thread Has No Worktree Of Its Own, So There Is Nothing To Compare.";

/** How long nobody must have written before what a running turn changed is read, and how often at most. */
const SETTLED_MS = 2000;
const OFTEN_MS = 5000;

type State = Pick<
  Changes,
  | "list"
  | "seal"
  | "preflight"
  | "preflightError"
  | "mode"
  | "open"
  | "reading"
  | "error"
  | "offered"
> & {
  readonly thread: string;
  /** What the list was read for ({@link purposeOf}). */
  readonly purpose: string | null;
  /** The turn after which the preflight was read, and in which watch; null when a turn ran, outside of a watch, or before it was read. */
  readonly after: { readonly turn: string | null; readonly watch: number } | null;
  /** How the newest ship stood when the preflight was read. */
  readonly ship: string | null;
  /** The newest reading, and the newest question for each open file: an older answer is dropped. */
  readonly newest: number;
  readonly asked: ReadonlyMap<string, number>;
};

/** What a reading is of: in another mode, or when a ship stands otherwise, its seal is none any more. */
const purposeOf = (mode: StagingMode, ship: string): string => `${mode} ${ship}`;

type Action =
  | { readonly do: "mode"; readonly mode: StagingMode }
  | { readonly do: "begin"; readonly ticket: number }
  | { readonly do: "end"; readonly ticket: number }
  | {
      readonly do: "preflight";
      readonly ticket: number;
      readonly mode: StagingMode;
      readonly after: State["after"];
      readonly ship: string;
      readonly preflight: ShipPreflight | null;
      readonly error: ShipError | null;
    }
  | {
      readonly do: "list";
      readonly ticket: number;
      readonly list: WorkerChanges | null;
      readonly seal: string | null;
      readonly purpose: string;
    }
  | { readonly do: "fail"; readonly ticket: number; readonly error: string }
  | { readonly do: "ask"; readonly path: string; readonly ticket: number }
  | { readonly do: "close"; readonly path: string }
  | {
      readonly do: "patch";
      readonly path: string;
      readonly ticket: number;
      readonly file: OpenFile;
    };

/** Another thread is shown, or something is said `of` one: also of one that was left meanwhile. */
type Said = { readonly show: ThreadRow } | { readonly of: string; readonly action: Action };

function firstOf({ id, kind }: ThreadRow): State {
  return {
    thread: id,
    list: null,
    seal: null,
    purpose: null,
    after: null,
    ship: null,
    preflight: null,
    preflightError: null,
    mode: "all",
    open: new Map(),
    asked: new Map(),
    reading: false,
    error: kind === "chat" ? NO_WORKTREE : null,
    offered: true,
    newest: 0,
  };
}

const CLOSED: OpenFile = { patch: null, error: null, seal: null };

/** What is said of a file whose contents may not be shown: its old lines go, too. */
const isRefusal = (error: string): boolean => error.startsWith("Not Shown:");

/** The files of `open` whose lines may be read by `list`. */
function stillOpen(
  open: ReadonlyMap<string, OpenFile>,
  { files }: WorkerChanges,
): ReadonlyMap<string, OpenFile> {
  const shown = new Set(files.filter(({ withheld }) => withheld === null).map(({ path }) => path));
  return new Map(open.entries().filter(([path]) => shown.has(path)));
}

function reduce(state: State, said: Said): State {
  if ("show" in said) return firstOf(said.show);
  const { of, action } = said;
  if (of !== state.thread) return state;
  switch (action.do) {
    case "mode":
      return { ...state, mode: action.mode };
    case "begin":
      return { ...state, reading: true, newest: action.ticket };
    case "ask": {
      const { path, ticket } = action;
      const open = new Map(state.open).set(path, state.open.get(path) ?? CLOSED);
      return { ...state, open, asked: new Map(state.asked).set(path, ticket) };
    }
    case "close": {
      const open = new Map(state.open);
      open.delete(action.path);
      return { ...state, open };
    }
    case "patch": {
      const { path, ticket, file } = action;
      const was = state.open.get(path);
      if (was === undefined || state.asked.get(path) !== ticket) return state;
      const failed = file.error !== null && !isRefusal(file.error);
      const now = failed ? { ...was, error: file.error } : file;
      return { ...state, open: new Map(state.open).set(path, now) };
    }
    case "end":
    case "preflight":
    case "list":
    case "fail":
      return action.ticket === state.newest ? told(state, action) : state;
  }
}

/** What the newest reading says. */
function told(
  state: State,
  action: Extract<Action, { readonly do: "end" | "preflight" | "list" | "fail" }>,
): State {
  switch (action.do) {
    case "end":
      return { ...state, reading: false };
    case "fail":
      return { ...state, error: action.error, offered: true };
    case "preflight": {
      // The files of the other mode are not what this one sends.
      if (action.mode !== state.mode) return state;
      const { preflight, error } = action;
      if (preflight === null) return { ...state, preflightError: error };
      const { after, ship } = action;
      return { ...state, preflight, preflightError: null, after, ship };
    }
    case "list": {
      const { list, seal, purpose } = action;
      if (list === null) return { ...state, offered: false, error: null, seal: null };
      const open = stillOpen(state.open, list);
      return { ...state, list, open, seal, purpose, offered: true, error: null };
    }
  }
}

/** What of the hook a reading asks when it begins: all as it was drawn last. */
interface Now {
  readonly mode: StagingMode;
  readonly ship: string;
  readonly turn: string | null;
  readonly begun: string | null;
  readonly watch: number | null;
  readonly wrote: number | null;
  readonly open: ReadonlyMap<string, OpenFile>;
  /** Whether the thread has a worktree of its own, from which something may be shipped. */
  readonly hasPlace: boolean;
}

/** Who reads one thread. */
interface Reader {
  readonly thread: string;
  /** Says nothing any more once {@link isLeft}: who comes back to the thread has another reader. */
  readonly tell: (action: Action) => void;
  now: Now;
  /** Another thread is shown now: nobody sees what this one would still ask for. */
  isLeft: boolean;
  /** What the last reading was asked for; null before the first one. */
  asked: (Pick<Now, "hasPlace" | "turn" | "begun" | "watch"> & { readonly purpose: string }) | null;
  running: Promise<void> | null;
  again: boolean;
  began: number;
  /** The newest write that the last reading may have seen, and when the first one after it was heard. */
  wrote: number | null;
  since: number | null;
}

/** One number for each question, over all threads: no answer to one can pass for another's. */
let tickets = 0;

function nextTicket(): number {
  tickets += 1;
  return tickets;
}

type Outcome<T> = { readonly value: T } | { readonly thrown: unknown };

const outcomeOf = <T>(asked: Promise<T>): Promise<Outcome<T>> =>
  asked.then(
    (value) => ({ value }),
    (thrown: unknown) => ({ thrown }),
  );

/** A server answers eight calls of a window at once and refuses a ninth: patches leave room for the rest. */
const PATCHES_AT_ONCE = 4;

/** Runs what it is given in that order, {@link PATCHES_AT_ONCE} at a time. */
function makeQueue(): (ask: () => Promise<void>) => Promise<void> {
  const waiting: (() => void)[] = [];
  let free = PATCHES_AT_ONCE;
  return async (ask) => {
    if (free > 0) free -= 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    await ask();
    const next = waiting.shift();
    if (next === undefined) free += 1;
    else next();
  };
}
type Queue = ReturnType<typeof makeQueue>;

/** Reads the patch of `path` for the list or the press that asks, under the seal that is known by then. */
function readPatch(
  reader: Reader,
  path: string,
  seal: string | null,
  inTurn: Queue,
): Promise<void> {
  const ticket = nextTicket();
  reader.tell({ do: "ask", path, ticket });
  return inTurn(async () => {
    if (!reader.isLeft) await askPatch(reader, path, seal, ticket);
  });
}

async function askPatch(
  { thread, tell }: Reader,
  path: string,
  seal: string | null,
  ticket: number,
): Promise<void> {
  const answer = await outcomeOf(workerFileDiff(thread, path));
  const patch = "value" in answer ? answer.value : null;
  const file: OpenFile = {
    patch: patch && { text: patch.patch, truncated: patch.truncated },
    error:
      "thrown" in answer
        ? errorMessage(answer.thrown)
        : patch === null
          ? "This Server Does Not Show Changes Yet"
          : null,
    seal,
  };
  // Thousands of lines may change with it.
  startTransition(() => tell({ do: "patch", path, ticket, file }));
}

async function readOnce(reader: Reader, inTurn: Queue): Promise<void> {
  const { thread, tell } = reader;
  const { mode, ship, turn, begun, watch, wrote, hasPlace } = reader.now;
  const ticket = nextTicket();
  reader.began = performance.now();
  reader.wrote = wrote;
  reader.since = null;
  tell({ do: "begin", ticket });
  let seal: string | null = null;
  if (hasPlace) {
    const answer = await outcomeOf(gitShipPreflight(thread, mode));
    if (reader.isLeft) return;
    const preflight = "value" in answer ? answer.value : null;
    const error = "thrown" in answer ? toShipError(answer.thrown) : null;
    seal = preflight?.seal ?? null;
    const after = turn === null && watch !== null ? { turn: begun, watch } : null;
    tell({ do: "preflight", ticket, mode, after, ship, preflight, error });
  }
  const answer = await outcomeOf(workerChanges(thread));
  if ("thrown" in answer) {
    tell({ do: "fail", ticket, error: errorMessage(answer.thrown) });
  } else {
    const { value: list } = answer;
    tell({ do: "list", ticket, list, seal, purpose: purposeOf(mode, ship) });
    const open = list === null ? [] : [...stillOpen(reader.now.open, list).keys()];
    await Promise.all(open.map((path) => readPatch(reader, path, seal, inTurn)));
  }
  tell({ do: "end", ticket });
}

async function readUntilNobodyWishes(reader: Reader, inTurn: Queue): Promise<void> {
  do {
    reader.again = false;
    await readOnce(reader, inTurn);
  } while (reader.again && !reader.isLeft);
  reader.running = null;
}

function readAgain(reader: Reader, inTurn: Queue): Promise<void> {
  if (reader.running === null) reader.running = readUntilNobodyWishes(reader, inTurn);
  else reader.again = true;
  return reader.running;
}

function readerOf(thread: string, now: Now, send: (said: Said) => void): Reader {
  const reader: Reader = {
    thread,
    tell: (action) => {
      if (!reader.isLeft) send({ of: thread, action });
    },
    now,
    isLeft: false,
    asked: null,
    running: null,
    again: false,
    began: Number.NEGATIVE_INFINITY,
    wrote: null,
    since: null,
  };
  return reader;
}

/**
 * The number of the watch that this window keeps, which ends when somebody leaves it, when the server
 * goes and when the classic view hides the threads, and is another one when all are there again. Null
 * while the window or the server is away.
 */
function useWatch(): number | null {
  const [isHere, setHere] = useState(() => document.hasFocus());
  const [shown, showAgain] = useReducer((times: number) => times + 1, 0);
  const wasHidden = useRef(false);
  // Before it is drawn: a hidden frame runs no effects, so it heard neither of the two go.
  useLayoutEffect(() => {
    if (wasHidden.current) {
      setHere(document.hasFocus());
      showAgain();
    }
    wasHidden.current = false;
    return () => {
      wasHidden.current = true;
    };
  }, []);
  useEffect(() => {
    const listeners = new AbortController();
    const { signal } = listeners;
    window.addEventListener("focus", () => setHere(true), { signal });
    window.addEventListener("blur", () => setHere(false), { signal });
    return () => listeners.abort();
  }, []);
  const isUp = useLink(({ up }) => up);
  const isKept = isHere && isUp;
  const [last, setLast] = useState({ number: 0, isKept, shown });
  if (last.isKept !== isKept || last.shown !== shown) {
    setLast({ number: last.number + 1, isKept, shown });
  }
  return isKept ? last.number : null;
}

/**
 * What `thread` changed. It is read when the thread opens, when a turn of it
 * ends, when a ship stands otherwise than before, when the mode changes, when
 * somebody comes back to the window or from the classic view or the server does, and, while a turn runs
 * and the tab is on screen, shortly after a step wrote.
 */
export function useChanges(
  thread: ThreadRow,
  live: {
    /** The turn that runs; null when none does. */
    readonly turn: string | null;
    /** The newest turn that began, also when it has ended; null while the log knows of none. */
    readonly begun: string | null;
    /** How the newest ship stands, as one line of text. */
    readonly ship: string;
    /** The `seq` of the last write of this thread in the log. */
    readonly wrote: number | null;
    /** Whether the tab is on screen. */
    readonly seen: boolean;
  },
): Changes {
  const { id, kind } = thread;
  const { turn, begun, ship, wrote, seen } = live;
  const [state, send] = useReducer(reduce, thread, firstOf);
  if (state.thread !== id) send({ show: thread });
  const [inTurn] = useState(makeQueue);
  const { list, seal, purpose, after, mode, open, reading, error, offered } = state;
  const { preflight, preflightError } = state;
  const hasPlace = thread.worktreePath !== null;
  const canAsk = kind !== "chat";
  const watch = useWatch();

  const readerRef = useRef<Reader | null>(null);
  useLayoutEffect(() => {
    const now: Now = { mode, ship, turn, begun, watch, wrote, open, hasPlace };
    const reader = readerRef.current;
    if (reader?.thread === id) {
      reader.now = now;
      return;
    }
    if (reader !== null) reader.isLeft = true;
    readerRef.current = readerOf(id, now, send);
  });

  /** Reads it if something is otherwise than when it was read last. */
  const look = useEffectEvent((): void => {
    const reader = readerRef.current;
    if (reader === null) return;
    const { asked } = reader;
    const now = { hasPlace, turn, begun, watch, purpose: purposeOf(mode, ship) };
    reader.asked = now;
    if (asked === null || asked.hasPlace !== hasPlace) {
      void readAgain(reader, inTurn);
      return;
    }
    // A short one may be over before anybody here heard that it began.
    const isUnseen = turn === null && asked.begun !== null && asked.begun !== begun;
    const hasEnded = asked.turn !== null && asked.turn !== turn;
    const isBack = watch !== null && asked.watch !== watch;
    const isOther = asked.purpose !== now.purpose || hasEnded || isUnseen || isBack;
    if (hasPlace && isOther) void readAgain(reader, inTurn);
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever one of these is another
  useEffect(() => {
    if (canAsk) look();
  }, [canAsk, id, hasPlace, turn, begun, ship, mode, watch]);

  useEffect(() => {
    const reader = readerRef.current;
    if (!hasPlace || reader?.thread !== id) return;
    if (turn === null || wrote === null || wrote === reader.wrote) return;
    const now = performance.now();
    reader.since ??= now;
    if (!seen) return;
    const settled = Math.min(now + SETTLED_MS, reader.since + OFTEN_MS);
    const due = Math.max(settled, reader.began + OFTEN_MS);
    const timer = setTimeout(() => void readAgain(reader, inTurn), due - now);
    return () => clearTimeout(timer);
  }, [id, hasPlace, turn, wrote, seen, inTurn]);

  return {
    list,
    seal: purpose === purposeOf(mode, ship) ? seal : null,
    preflight,
    preflightError,
    isCurrent:
      turn === null && after?.turn === begun && after.watch === watch && preflightError === null,
    isAfterShip: state.ship === ship,
    mode,
    setMode: (next) => send({ of: id, action: { do: "mode", mode: next } }),
    open,
    toggle: (path) => {
      const reader = readerRef.current;
      if (reader?.thread !== id) return;
      if (open.has(path)) reader.tell({ do: "close", path });
      else void readPatch(reader, path, preflight?.seal ?? null, inTurn);
    },
    reading,
    error,
    offered,
    read: () => {
      const reader = readerRef.current;
      // A ship outlives the view of its thread, and nobody looks at what it would read then.
      return reader?.thread === id ? readAgain(reader, inTurn) : Promise.resolve();
    },
  };
}
