// What this window heard of each thread's turns that the agent chat's own store
// does not keep: which message began a turn, once it has settled, and when a
// turn or a wait began. It listens from the moment the threads' chunk is
// loaded, whichever frame is on screen, because a hidden frame runs no effects.

import { create } from "zustand";
import { type HeardTurns, pairTurns } from "#lib/thread/turns";
import { type AgentTranscript, useAgentSessionStore } from "#store/agent-sessions";

interface Heard extends HeardTurns {
  /** The turn that runs by the live session; null when none does. */
  readonly running: string | null;
  /** The messages of this window that no turn has begun for, oldest first. */
  readonly waiting: readonly string[];
}

type Sessions = ReturnType<typeof useAgentSessionStore.getState>;

export const useHeardTurns = create<{ readonly threads: ReadonlyMap<string, Heard> }>()(() => ({
  threads: new Map(),
}));

const NOTHING: Heard = { prompts: new Map(), at: new Map(), running: null, waiting: [] };

/** What is known of a thread once `transcript` was heard. */
function heardOf(transcript: AgentTranscript, thread: string, state: Sessions, was: Heard): Heard {
  const { currentTurnId: running } = transcript;
  const { prompts, waiting: rows } = pairTurns({ ...transcript, prompts: was.prompts });
  // A message that waited when the session ended is not in the queue any more.
  const waiting = state.ended.has(thread) ? [] : rows.map(({ id }) => id);
  const at = new Map(was.at);
  const turn = state.sessions.get(thread)?.turn;
  for (const id of waiting) if (!at.has(id)) at.set(id, Date.now());
  if (running !== null && !at.has(running)) {
    at.set(running, turn?.turnId === running ? turn.startedAtMs : Date.now());
  }
  return { prompts, at, running, waiting };
}

/** Whether a change of a chat can say anything new: a piece of streamed text cannot, once its turn is known. */
const moved = (a: AgentTranscript, b: AgentTranscript | undefined): boolean =>
  a.items !== b?.items || a.currentTurnId !== b.currentTurnId;

function hear(state: Sessions, before: Sessions | null): void {
  const { transcripts, ended } = state;
  if (transcripts === before?.transcripts && ended === before.ended) return;
  const { threads } = useHeardTurns.getState();
  const next = new Map<string, Heard>();
  let changed = false;
  for (const [id, transcript] of transcripts) {
    const was = threads.get(id);
    const same =
      was !== undefined &&
      ended.has(id) === before?.ended.has(id) &&
      !moved(transcript, before?.transcripts.get(id));
    next.set(id, same ? was : heardOf(transcript, id, state, was ?? NOTHING));
    if (!same) changed = true;
  }
  if (changed || next.size !== threads.size) useHeardTurns.setState({ threads: next });
}

hear(useAgentSessionStore.getState(), null);
useAgentSessionStore.subscribe(hear);
