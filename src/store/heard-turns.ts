// What this window heard of each thread's turns that the agent chat's own store
// does not keep: which message began a turn, once it has settled, when a turn or
// a wait began, and what was typed for a worker that was killed. It listens from the moment the threads' chunk is
// loaded, whichever frame is on screen, because a hidden frame runs no effects.

import { create } from "zustand";
import { pairTurns, sentAfter } from "#lib/thread/messages";
import type { HeardTurns, LiveTail } from "#lib/thread/turns";
import { type AgentTranscript, useAgentSessionStore } from "#store/agent-sessions";

type UserRow = Extract<AgentTranscript["items"][number], { kind: "user" }>;

interface Heard extends HeardTurns {
  /** The turn that runs by the live session; null when none does. */
  readonly running: string | null;
  /** The messages of this window that no turn has begun for, oldest first. */
  readonly waiting: readonly string[];
  /** The messages of a worker that was killed: its chat goes with it, and what was typed must not. */
  readonly kept: readonly UserRow[];
}

type Sessions = ReturnType<typeof useAgentSessionStore.getState>;

export const useHeardTurns = create<{ readonly threads: ReadonlyMap<string, Heard> }>()(() => ({
  threads: new Map(),
}));

/** What a thread's chat and what was heard of it say together. */
export const tailOf = (transcript: LiveTail, heard: Heard | undefined): LiveTail => ({
  ...transcript,
  ...heard,
  items: [...(heard?.kept ?? []), ...transcript.items],
});

/** What was heard of one thread; undefined when nothing was. */
export const useHeardThread = (thread: string): Heard | undefined =>
  useHeardTurns((s) => s.threads.get(thread));

const NOTHING: Heard = {
  prompts: new Map(),
  at: new Map(),
  running: null,
  waiting: [],
  left: [],
  unknown: [],
  kept: [],
};

const messagesOf = ({ items }: AgentTranscript): UserRow[] =>
  items.filter((row) => row.kind === "user");

/**
 * Whether `thread` has no session any more. A server that died says no end: the list it gives when it is
 * back leaves the worker out, and is newer than all that was heard of it.
 */
function isGone({ ended, killed, listSeq, sessions, heard }: Sessions, thread: string) {
  if (ended.has(thread) || killed.has(thread)) return true;
  const session = sessions.get(thread);
  if (session === undefined) return false;
  const { asOfSeq, startedSeq = asOfSeq } = session;
  if (startedSeq === undefined || asOfSeq === listSeq) return false;
  return Math.max(startedSeq, heard.get(thread) ?? -1) <= listSeq;
}

/** What is known of a thread once `transcript` was heard. */
function heardOf(transcript: AgentTranscript, thread: string, state: Sessions, was: Heard): Heard {
  // A message that waited when the session went is not in the queue any more.
  const gone = isGone(state, thread);
  const running = gone ? null : transcript.currentTurnId;
  const known = gone ? [...was.left, ...was.waiting] : was.left;
  const unknown = gone ? maybeTaken(was) : was.unknown;
  const { prompts, waiting: rows } = pairTurns({
    ...transcript,
    prompts: was.prompts,
    left: known,
  });
  const taken = new Set(prompts.values());
  const left = known.filter((id) => !taken.has(id));
  const waiting = gone ? [] : rows.map(({ id }) => id);
  const at = new Map(was.at);
  const turn = state.sessions.get(thread)?.turn;
  for (const id of waiting) if (!at.has(id)) at.set(id, Date.now());
  if (running !== null) {
    // The server's list may know an earlier beginning than the first event that came here.
    const since = turn?.turnId === running ? turn.startedAtMs : Date.now();
    at.set(running, Math.min(since, at.get(running) ?? since));
  }
  return { ...was, prompts, at, running, waiting, left, unknown };
}

/**
 * The messages that waited when the session went, and that no turn ran ahead of: they may have been taken,
 * unless their own rows say that they were not sent.
 */
function maybeTaken({ running, waiting, unknown }: Heard): readonly string[] {
  if (running !== null) return unknown;
  return [...unknown, ...waiting];
}

/** What stays of a thread whose worker was killed, and whose chat was `last`. */
function keptOf(last: AgentTranscript, was: Heard): Heard {
  const left = [...was.left, ...was.waiting];
  const unknown = maybeTaken(was);
  const over = new Set(left);
  const sent = sentAfter(last.items);
  const rows = messagesOf(last).map((row) => ({
    ...row,
    ...(over.has(row.id) && !unknown.includes(row.id) && { failure: "unsent" as const }),
    // The rows that it stood among go with the chat.
    sentAfter: sent.get(row.id) ?? -1,
  }));
  return { ...was, running: null, waiting: [], left, unknown, kept: [...was.kept, ...rows] };
}

/** What a chat that is heard for the first time says of the messages that no turn began for. */
function firstOf(transcript: AgentTranscript, ended: boolean): Heard {
  if (!ended) return NOTHING;
  const unsent = messagesOf(transcript).filter(({ failure }) => failure === "unsent");
  return { ...NOTHING, left: unsent.map(({ id }) => id) };
}

/** Whether a change of a chat can say anything new: a piece of streamed text cannot, once its turn is known. */
const moved = (a: AgentTranscript, b: AgentTranscript | undefined): boolean =>
  a.items !== b?.items || a.currentTurnId !== b.currentTurnId;

function hear(state: Sessions, before: Sessions | null): void {
  const { transcripts, ended, killed, sessions, listSeq } = state;
  if (
    transcripts === before?.transcripts &&
    ended === before.ended &&
    sessions === before.sessions &&
    listSeq === before.listSeq
  ) {
    return;
  }
  const { threads } = useHeardTurns.getState();
  const next = new Map<string, Heard>();
  let changed = false;
  for (const [id, transcript] of transcripts) {
    const was = threads.get(id);
    const same =
      was !== undefined &&
      before !== null &&
      isGone(state, id) === isGone(before, id) &&
      sessions.get(id)?.turn?.startedAtMs === before.sessions.get(id)?.turn?.startedAtMs &&
      !moved(transcript, before.transcripts.get(id));
    const first = was ?? firstOf(transcript, ended.has(id));
    next.set(id, same ? was : heardOf(transcript, id, state, first));
    if (!same) changed = true;
  }
  for (const [id, was] of threads) {
    if (next.has(id) || !killed.has(id)) continue;
    const last = before?.transcripts.get(id);
    next.set(id, last === undefined ? was : keptOf(last, was));
    if (last !== undefined) changed = true;
  }
  if (changed || next.size !== threads.size) useHeardTurns.setState({ threads: next });
}

hear(useAgentSessionStore.getState(), null);
useAgentSessionStore.subscribe(hear);
