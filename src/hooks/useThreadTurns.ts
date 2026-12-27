import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { appLog } from "#lib/recorder/feed";
import { foldLog, type Recording, tornAfter } from "#lib/recorder/recording";
import { ThreadHistory } from "#lib/thread/history";
import { type ThreadTurn, turnsOf } from "#lib/thread/turns";
import { type AgentTranscript, useAgentTranscript } from "#store/agent-sessions";
import { type AnswerState, decisionsIn, useAnswers } from "#store/answers";
import { noteBeginning } from "#store/beginnings";
import { tailOf, useHeardThread } from "#store/heard-turns";

export interface ThreadTurns {
  readonly turns: readonly ThreadTurn[];
  /**
   * What the turns are made of: the swarm-wide recording, or this thread's own where that one
   * lacks something of it. The own one holds all of the thread that the other does.
   */
  readonly recording: Recording | null;
  /** Whether turns before the first one here may exist and can be loaded. */
  readonly earlier: boolean;
  readonly loadingEarlier: boolean;
  /** Why the last page of earlier turns did not come. What is shown stays. */
  readonly earlierError: string | null;
  readonly loadEarlier: () => void;
  /** The swarm-wide log itself: being read, or why it could not be. */
  readonly loading: boolean;
  readonly error: string | null;
  /** Whether nothing of the swarm-wide log is here. What was held of the thread still is. */
  readonly unread: boolean;
  /** Whether a part of the log that can hold events of this thread is missing. */
  readonly torn: boolean;
  /** Whether that part is only being read: no read of it has failed. */
  readonly closing: boolean;
  /** Reads the whole log again. */
  readonly retry: () => void;
}

/** What the turns are made of, and the turns. */
interface Built {
  readonly thread: string;
  readonly recording: Recording | null;
  /** Whether the log is not read now. */
  readonly unread: boolean;
  readonly transcript: AgentTranscript;
  readonly heard: ReturnType<typeof useHeardThread>;
  readonly answers: ReadonlyMap<number, AnswerState>;
  readonly turns: readonly ThreadTurn[];
}

const NONE: readonly ThreadTurn[] = [];

/** The readers of the threads that were open last, the newest at the end. */
const readers = new Map<string, ThreadHistory>();
const MAX_READERS = 8;

/**
 * The reader of `thread`. One that read pages of its own outlives the tile that shows the thread,
 * or whoever comes back would have to load them again; without a listener it pauses.
 */
function readerOf(thread: string): ThreadHistory {
  const reader = readers.get(thread) ?? new ThreadHistory(thread);
  readers.delete(thread);
  for (const [id, one] of readers) if (one.isBare) readers.delete(id);
  readers.set(thread, reader);
  const [oldest] = readers.keys();
  if (readers.size > MAX_READERS && oldest !== undefined) readers.delete(oldest);
  return reader;
}

/** The newest event of `thread` in what is made of `recording` and of its own read; 0 when none is here. */
export const newestIn = (recording: Recording | null, thread: string): number =>
  recording?.lanes.get(thread)?.heard.at(-1) ?? 0;

/**
 * The same of what the thread's own read brought, for a thread that is being left: the list knows only
 * the log that all threads `shared`, which may hold nothing of an old one. Null when it brought nothing
 * more, and when what came after that event is missing.
 */
export function newestRead(shared: Recording | null, thread: string): number | null {
  const recording = readers.get(thread)?.over(shared).recording ?? null;
  const newest = newestIn(recording, thread);
  return recording === null || recording === shared || tornAfter(recording, newest) ? null : newest;
}

/** What stands for the log until it is read: nothing, since this module was loaded. */
const NO_EVENTS = foldLog([], Date.now());

function build(from: Omit<Built, "turns">, before?: Built): Built {
  const { thread, recording, unread, transcript, heard, answers } = from;
  const known = before?.thread === thread ? before.turns : NONE;
  const tail = {
    ...tailOf(transcript, heard),
    answers: decisionsIn(answers, transcript.items),
    unread,
  };
  // Without the log there is still what this window heard, though nothing says how much came before.
  return { ...from, turns: turnsOf(recording ?? NO_EVENTS, thread, tail, known) };
}

/** Whether `a` and `b` are made of the same parts. */
const alike = (a: Built, b: Omit<Built, "turns">): boolean =>
  a.thread === b.thread &&
  a.recording === b.recording &&
  a.unread === b.unread &&
  a.transcript === b.transcript &&
  a.heard === b.heard &&
  a.answers === b.answers;

/**
 * The turns of one thread, from the log and from what this window heard that
 * the recording does not hold yet. A turn keeps its identity until something
 * of it changes, so an event costs the turn it belongs to and no other.
 */
export function useThreadTurns(thread: string): ThreadTurns {
  const { state, retry, loadEarlier } = useRecorderFeed(appLog);
  const spawnOf = (of: Recording | null) => of?.lanes.get(thread)?.spawn ?? null;
  const lacks =
    state.recording !== null && state.earlier !== null && spawnOf(state.recording) === null;
  // All that the shared log ever held of the thread while it was open, and what its own reader
  // brought: a turn that is on the screen stays, whichever of the two is read anew or fails.
  const history = readerOf(thread);
  const read = useSyncExternalStore(history.watch, () => history.over(state.recording));
  const [oldest] = state.recording?.log ?? [];
  const first = oldest?.seq ?? null;
  // It reads when the shared log lacks the thread's beginning, and goes on when that catches up.
  useEffect(() => history.reach(first, lacks), [history, first, lacks]);
  /** The thread for which the shared log was asked too, as its own reader brought too little: why is old news then. */
  const [passed, setPassed] = useState<string | null>(null);

  const { recording } = read;
  const isOwn = recording !== state.recording;
  // The list is made of the shared log, which may lack the beginning. Before the paint, or the
  // head would stand without its words under the turns.
  useLayoutEffect(() => {
    if (recording !== null) noteBeginning(thread, recording);
  }, [thread, recording]);
  const from = {
    thread,
    recording,
    unread: read.status !== "ready" && (state.recording === null || state.status === "failed"),
    transcript: useAgentTranscript(thread),
    heard: useHeardThread(thread),
    answers: useAnswers((s) => s.answers),
  };
  const [known, setKnown] = useState(() => build(from));
  // The inputs are compared and not the turns: a turn whose text streams is a new object each time
  // it is built, and a render that asked for another one on that account would never end.
  const current = alike(known, from) ? known : build(from, known);
  if (current !== known) setKnown(current);

  const spawn = spawnOf(recording);
  // Its worker can leave the list before anybody reads that far.
  const part = read.status === "ready" && !read.loadingEarlier && spawn === null ? read.from : null;
  useEffect(() => {
    if (part === null) return;
    void history.tell().then((told) => {
      if (told !== null) noteBeginning(thread, told);
    });
  }, [history, thread, part]);
  const why = state.earlierError ?? (passed === thread ? null : (read.error ?? read.earlierError));
  return {
    turns: current.turns,
    recording,
    earlier: (isOwn ? read.earlier : state.earlier !== null) && spawn === null,
    loadingEarlier:
      read.status === "loading" ||
      read.loadingEarlier ||
      (lacks && read.status === "idle") ||
      (!isOwn && state.loadingEarlier),
    earlierError: isOwn && read.status === "ready" ? read.earlierError : why,
    loadEarlier: () => {
      history.loadEarlier();
      if (isOwn && read.status === "ready") return;
      setPassed(thread);
      loadEarlier();
    },
    loading: state.status === "loading",
    error: state.error,
    unread: state.recording === null,
    // What is missing before the thread began is not its loss.
    torn: recording !== null && tornAfter(recording, spawn ?? -1),
    closing: read.closing || state.status === "loading" || (lacks && read.status === "idle"),
    retry: () => {
      retry();
      history.retry();
    },
  };
}
