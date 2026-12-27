import { useState, useSyncExternalStore } from "react";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { appLog } from "#lib/recorder/feed";
import { foldLog, type Recording, tornAfter } from "#lib/recorder/recording";
import { type HistoryState, ThreadHistory } from "#lib/thread/history";
import { type ThreadTurn, turnsOf } from "#lib/thread/turns";
import { type AgentTranscript, useAgentTranscript } from "#store/agent-sessions";
import { type AnswerState, decisionsIn, useAnswers } from "#store/answers";
import { tailOf, useHeardThread } from "#store/heard-turns";

export interface ThreadTurns {
  readonly turns: readonly ThreadTurn[];
  /** What the turns are made of: the swarm-wide recording, or this thread's own when that one lacks its beginning. */
  readonly recording: Recording | null;
  /** Whether turns before the first one here may exist and can be loaded. */
  readonly earlier: boolean;
  readonly loadingEarlier: boolean;
  /** Why the last page of earlier turns did not come. What is shown stays. */
  readonly earlierError: string | null;
  readonly loadEarlier: () => void;
  /** The log itself: being read, or not readable at all. */
  readonly loading: boolean;
  readonly error: string | null;
  /** Whether a part of the log that can hold events of this thread could not be read. */
  readonly torn: boolean;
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
const nobody = () => () => {};
const nothing = (): HistoryState | null => null;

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
  // Its own reader starts when the swarm-wide log lacks the thread's beginning, and stays while
  // the thread is shown: the turns it brought do not leave when the shared log catches up.
  const [own, setOwn] = useState<{ thread: string; history: ThreadHistory } | null>(null);
  if (lacks && own?.thread !== thread) setOwn({ thread, history: new ThreadHistory(thread) });
  const history = own?.thread === thread ? own.history : null;
  const read = useSyncExternalStore(history?.subscribe ?? nobody, history?.getState ?? nothing);
  // Until it has read its first page, what the shared log holds stands. From a server that
  // cannot read one thread, and when the reading failed, the shared log is all there is.
  const mine = read?.status === "ready" ? read : null;

  const recording = mine?.recording ?? state.recording;
  const from = {
    thread,
    recording,
    unread: mine === null && (recording === null || state.status === "failed"),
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
  const { earlier, loadingEarlier, earlierError } = mine ?? {
    ...state,
    earlier: state.earlier !== null,
  };
  return {
    turns: current.turns,
    recording,
    earlier: earlier && spawn === null,
    loadingEarlier: loadingEarlier || read?.status === "loading",
    earlierError: earlierError ?? read?.error ?? null,
    loadEarlier: mine === null || history === null ? loadEarlier : history.loadEarlier,
    loading: state.status === "loading",
    error: state.error,
    // What could not be read before the thread began is not its loss.
    torn: recording !== null && tornAfter(recording, spawn ?? -1),
    retry: () => {
      retry();
      history?.retry();
    },
  };
}
