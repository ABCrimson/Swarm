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
} from "react";
import { errorMessage } from "#lib/is-error";
import { toShipError } from "#lib/ship-error";
import { gitShipPreflight } from "#lib/tauri";
import { type WorkerChanges, workerChanges, workerFileDiff } from "#lib/thread/changes";
import type { ThreadRow } from "#lib/thread/threads";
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
/** How old a reading is that a window which comes back takes again. */
const OLD_MS = 10_000;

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
  /** The newest reading, and the newest question for each open file: an older answer is dropped. */
  readonly newest: number;
  readonly asked: ReadonlyMap<string, number>;
};

/** What a reading is of: in another mode, or when a ship stands otherwise, its seal is none any more. */
const purposeOf = (mode: StagingMode, ship: string): string => `${mode} ${ship}`;

type Action =
  | { readonly do: "show"; readonly thread: ThreadRow }
  | { readonly do: "mode"; readonly mode: StagingMode }
  | { readonly do: "begin"; readonly ticket: number }
  | { readonly do: "end"; readonly ticket: number }
  | {
      readonly do: "preflight";
      readonly ticket: number;
      readonly mode: StagingMode;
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

function firstOf({ id, kind }: ThreadRow): State {
  return {
    thread: id,
    list: null,
    seal: null,
    purpose: null,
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

function reduce(state: State, action: Action): State {
  switch (action.do) {
    case "show":
      return firstOf(action.thread);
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
      return { ...state, preflight: preflight ?? state.preflight, preflightError: error };
    }
    case "list": {
      const { list, seal, purpose } = action;
      if (list === null) return { ...state, offered: false, error: null, seal: null };
      const open = stillOpen(state.open, list);
      return { ...state, list, open, seal, purpose, offered: true, error: null };
    }
  }
}

type Dispatch = (action: Action) => void;

/** What of the hook a reading asks when it begins: all as it was drawn last. */
interface Now {
  readonly mode: StagingMode;
  readonly ship: string;
  readonly turn: string | null;
  readonly wrote: number | null;
  readonly open: ReadonlyMap<string, OpenFile>;
  /** Whether the thread has a worktree of its own, from which something may be shipped. */
  readonly hasPlace: boolean;
}

/** Who reads one thread. */
interface Reader {
  readonly thread: string;
  now: Now;
  /** What the last reading was asked for; null before the first one. */
  asked: (Pick<Now, "hasPlace" | "turn"> & { readonly purpose: string }) | null;
  running: Promise<void> | null;
  again: boolean;
  began: number;
  ended: number;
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

/** Reads the patch of `path` for the list or the press that asks, under the seal that is known by then. */
async function readPatch(
  thread: string,
  path: string,
  seal: string | null,
  dispatch: Dispatch,
): Promise<void> {
  const ticket = nextTicket();
  dispatch({ do: "ask", path, ticket });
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
  startTransition(() => dispatch({ do: "patch", path, ticket, file }));
}

async function readOnce(reader: Reader, dispatch: Dispatch): Promise<void> {
  const { thread } = reader;
  const { mode, ship, wrote, hasPlace } = reader.now;
  const ticket = nextTicket();
  reader.began = performance.now();
  reader.wrote = wrote;
  reader.since = null;
  dispatch({ do: "begin", ticket });
  let seal: string | null = null;
  if (hasPlace) {
    const answer = await outcomeOf(gitShipPreflight(thread, mode));
    const preflight = "value" in answer ? answer.value : null;
    const error = "thrown" in answer ? toShipError(answer.thrown) : null;
    seal = preflight?.seal ?? null;
    dispatch({ do: "preflight", ticket, mode, preflight, error });
  }
  const answer = await outcomeOf(workerChanges(thread));
  if ("thrown" in answer) {
    dispatch({ do: "fail", ticket, error: errorMessage(answer.thrown) });
  } else {
    const { value: list } = answer;
    dispatch({ do: "list", ticket, list, seal, purpose: purposeOf(mode, ship) });
    const open = list === null ? [] : [...stillOpen(reader.now.open, list).keys()];
    await Promise.all(open.map((path) => readPatch(thread, path, seal, dispatch)));
  }
  reader.ended = performance.now();
  dispatch({ do: "end", ticket });
}

async function readUntilNobodyWishes(reader: Reader, dispatch: Dispatch): Promise<void> {
  do {
    reader.again = false;
    await readOnce(reader, dispatch);
  } while (reader.again);
  reader.running = null;
}

function readAgain(reader: Reader, dispatch: Dispatch): Promise<void> {
  if (reader.running === null) reader.running = readUntilNobodyWishes(reader, dispatch);
  else reader.again = true;
  return reader.running;
}

const readerOf = (thread: string, now: Now): Reader => ({
  thread,
  now,
  asked: null,
  running: null,
  again: false,
  began: Number.NEGATIVE_INFINITY,
  ended: Number.NEGATIVE_INFINITY,
  wrote: null,
  since: null,
});

/**
 * What `thread` changed. It is read when the thread opens, when a turn of it
 * ends, when a ship stands otherwise than before, when the mode changes, when
 * the window comes back after a while, and, while a turn runs and the tab is on
 * screen, shortly after a step wrote.
 */
export function useChanges(
  thread: ThreadRow,
  live: {
    /** The turn that runs; null when none does. */
    readonly turn: string | null;
    /** How the newest ship stands, as one line of text. */
    readonly ship: string;
    /** The `seq` of the last write of this thread in the log. */
    readonly wrote: number | null;
    /** Whether the tab is on screen. */
    readonly seen: boolean;
  },
): Changes {
  const { id, kind } = thread;
  const { turn, ship, wrote, seen } = live;
  const [state, dispatch] = useReducer(reduce, thread, firstOf);
  if (state.thread !== id) dispatch({ do: "show", thread });
  const { list, seal, purpose, preflight, preflightError, mode, open, reading, error, offered } =
    state;
  const hasPlace = thread.worktreePath !== null;
  const canAsk = kind !== "chat";

  const readerRef = useRef<Reader | null>(null);
  useLayoutEffect(() => {
    const now: Now = { mode, ship, turn, wrote, open, hasPlace };
    if (readerRef.current?.thread === id) readerRef.current.now = now;
    else readerRef.current = readerOf(id, now);
  });

  /** Reads it if something is otherwise than when it was read last. */
  const look = useEffectEvent((): void => {
    const reader = readerRef.current;
    if (reader === null) return;
    const { asked } = reader;
    const now = { hasPlace, turn, purpose: purposeOf(mode, ship) };
    reader.asked = now;
    const isOther =
      asked === null ||
      asked.hasPlace !== hasPlace ||
      (hasPlace && (asked.purpose !== now.purpose || (asked.turn !== null && asked.turn !== turn)));
    if (isOther) void readAgain(reader, dispatch);
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever one of these is another
  useEffect(() => {
    if (canAsk) look();
  }, [canAsk, id, hasPlace, turn, ship, mode]);

  useEffect(() => {
    const reader = readerRef.current;
    if (!hasPlace || reader?.thread !== id) return;
    if (turn === null || wrote === null || wrote === reader.wrote) return;
    const now = performance.now();
    reader.since ??= now;
    if (!seen) return;
    const settled = Math.min(now + SETTLED_MS, reader.since + OFTEN_MS);
    const due = Math.max(settled, reader.began + OFTEN_MS);
    const timer = setTimeout(() => void readAgain(reader, dispatch), due - now);
    return () => clearTimeout(timer);
  }, [id, hasPlace, turn, wrote, seen]);

  useEffect(() => {
    if (!hasPlace) return;
    const comeBack = (): void => {
      const reader = readerRef.current;
      if (reader === null || performance.now() - reader.ended < OLD_MS) return;
      void readAgain(reader, dispatch);
    };
    window.addEventListener("focus", comeBack);
    return () => window.removeEventListener("focus", comeBack);
  }, [hasPlace]);

  return {
    list,
    seal: purpose === purposeOf(mode, ship) ? seal : null,
    preflight,
    preflightError,
    mode,
    setMode: (next) => dispatch({ do: "mode", mode: next }),
    open,
    toggle: (path) => {
      if (open.has(path)) dispatch({ do: "close", path });
      else void readPatch(id, path, preflight?.seal ?? null, dispatch);
    },
    reading,
    error,
    offered,
    read: () => {
      const reader = readerRef.current;
      // A ship outlives the view of its thread, and nobody looks at what it would read then.
      return reader?.thread === id ? readAgain(reader, dispatch) : Promise.resolve();
    },
  };
}
