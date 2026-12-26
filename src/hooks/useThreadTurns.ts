import { useState } from "react";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { appLog } from "#lib/recorder/feed";
import { type Recording, tornAfter } from "#lib/recorder/recording";
import { type LiveTail, type ThreadTurn, turnsOf } from "#lib/thread/turns";
import { useAgentTranscript } from "#store/agent-sessions";

export interface ThreadTurns {
  readonly turns: readonly ThreadTurn[];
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
  readonly tail: LiveTail;
  readonly turns: readonly ThreadTurn[];
}

const NONE: readonly ThreadTurn[] = [];

function build(from: Omit<Built, "turns">, before?: Built): Built {
  const { thread, recording, tail } = from;
  const known = before?.thread === thread ? before.turns : NONE;
  return { ...from, turns: recording === null ? NONE : turnsOf(recording, thread, tail, known) };
}

/**
 * The turns of one thread, from the log and from what this window heard that
 * the recording does not hold yet. A turn keeps its identity until something
 * of it changes, so an event costs the turn it belongs to and no other.
 */
export function useThreadTurns(thread: string): ThreadTurns {
  const { state, retry, loadEarlier } = useRecorderFeed(appLog);
  const { recording } = state;
  const tail = useAgentTranscript(thread);
  const [known, setKnown] = useState(() => build({ thread, recording, tail }));
  // The inputs are compared and not the turns: a turn whose text streams is a new object each time
  // it is built, and a render that asked for another one on that account would never end.
  const current =
    known.thread === thread && known.recording === recording && known.tail === tail
      ? known
      : build({ thread, recording, tail }, known);
  if (current !== known) setKnown(current);

  const spawn = recording?.lanes.get(thread)?.spawn ?? null;
  return {
    turns: current.turns,
    earlier: state.earlier !== null && spawn === null,
    loadingEarlier: state.loadingEarlier,
    earlierError: state.earlierError,
    loadEarlier,
    loading: state.status === "loading",
    error: state.error,
    // What could not be read before the thread began is not its loss.
    torn: recording !== null && tornAfter(recording, spawn ?? -1),
    retry,
  };
}
