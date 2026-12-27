import { useEffect, useState } from "react";
import { shallow, useShallow } from "zustand/shallow";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import type { TurnSlots } from "#lib/agent-events";
import { appLog, type FeedState } from "#lib/recorder/feed";
import { nextWake } from "#lib/thread/rail";
import { nextChange } from "#lib/thread/status";
import {
  railOrder,
  type Section,
  sectionOf,
  type ThreadRow,
  type ThreadSources,
  threadsOf,
} from "#lib/thread/threads";
import { type AgentTranscript, useAgentSessionStore } from "#store/agent-sessions";
import {
  type AnswerState,
  answeredHere,
  askedInChats,
  openInChats,
  useAnswers,
} from "#store/answers";
import { useBeginnings } from "#store/beginnings";
import { type ThreadQueue, useCompose } from "#store/compose";
import { useHeardTurns } from "#store/heard-turns";
import { useThreadFacts } from "#store/thread-facts";
import { useWorkerStore } from "#store/workers";

export interface Threads {
  readonly status: FeedState["status"];
  readonly error: string | null;
  readonly retry: () => void;
  readonly rows: ReadonlyMap<string, ThreadRow>;
  /** Every section, most urgent first; one without a thread is empty. */
  readonly order: ReadonlyMap<Section, readonly string[]>;
  /** The time on this computer's clock, by which a thread sleeps. It moves when time alone changes a row. */
  readonly now: number;
  /** As the server counted them last; null when it never did. */
  readonly slots: TurnSlots | null;
}

/** What the rows are made of. Each part keeps its identity until it changes. */
interface Known
  extends Pick<
    ThreadSources,
    "recording" | "workers" | "listed" | "sessions" | "facts" | "begun" | "streamedAt" | "now"
  > {
  readonly heard: ReturnType<typeof useHeardTurns.getState>["threads"];
  readonly queues: ReadonlyMap<string, ThreadQueue>;
  /** The threads whose agent session is over. */
  readonly ended: ReadonlyMap<string, unknown>;
  readonly answers: ReadonlyMap<number, AnswerState>;
  readonly inChats: ReadonlyMap<number, number | null>;
}

interface Joined extends Pick<Threads, "rows" | "order"> {
  readonly from: Known;
}

/** A stream of text is noted this often, not at every piece of it. */
const NOTED_EVERY_MS = 60_000;
/** The furthest a timer is set: a browser fires one of more than 24.8 days at once. */
const FURTHEST_MS = 3_600_000;
/** A timer may fire a moment early. A clock that is behind by more than this was put right. */
const EARLY_MS = 1000;

/** What runs in each live session, and what waits there, with the time that each began. */
function liveOf(heard: Known["heard"]): Pick<ThreadSources, "running" | "queued"> {
  const running = new Map<string, { turn: string; since: number }>();
  const queued = new Map<string, { count: number; since: number }>();
  for (const [id, { running: turn, waiting, at }] of heard) {
    if (turn !== null) running.set(id, { turn, since: at.get(turn) ?? 0 });
    const since = at.get(waiting[0] ?? "");
    if (since !== undefined) queued.set(id, { count: waiting.length, since });
  }
  return { running, queued };
}

/**
 * The messages that wait at the server, and those that this browser still holds back. Only what goes out by
 * itself is work that a thread has before it: not a queue that waits for a word, nor one whose agent has ended.
 */
function withQueues(
  waiting: ThreadSources["queued"],
  { queues, ended }: Pick<Known, "queues" | "ended">,
): ThreadSources["queued"] {
  const all = new Map(waiting);
  for (const [id, { messages, held }] of queues) {
    if (held !== null || ended.has(id)) continue;
    // One that goes out now is a message of the chat already.
    const kept = messages.filter(({ sending }) => !sending);
    const [first] = kept;
    if (first === undefined) continue;
    const { count, since } = all.get(id) ?? { count: 0, since: first.at };
    all.set(id, { count: count + kept.length, since: Math.min(since, first.at) });
  }
  return all;
}

const NOTHING: ReadonlyMap<string, never> = new Map<string, never>();

/** The rows of `from`, and their order: a row that keeps its section keeps its place in it. */
function join(from: Known, before?: Joined): Joined {
  const { answers, inChats, heard, queues, ended, ...known } = from;
  const { running, queued } = liveOf(heard);
  const rows = threadsOf(
    {
      ...known,
      answered: answeredHere(answers, inChats),
      openInChats: openInChats(inChats),
      sessionsListed: false,
      running,
      queued: withQueues(queued, { queues, ended }),
    },
    before?.rows,
  );
  if (rows === before?.rows) return { ...before, from };
  // Before the log is read nothing says which thread is the newest, so that order is not kept.
  const shown = before === undefined || before.from.recording === null ? NOTHING : before.order;
  const held = [...shown].flatMap(([section, ids]) =>
    ids.filter((id) => {
      const row = rows.get(id);
      return row !== undefined && sectionOf(row) === section;
    }),
  );
  return { from, rows, order: railOrder(rows, held) };
}

/** The threads whose chat has text on its way that it did not have `before`. */
function streamsIn(
  transcripts: ReadonlyMap<string, AgentTranscript>,
  before: ReadonlyMap<string, AgentTranscript>,
): string[] {
  return [...transcripts].flatMap(([id, { streaming }]) =>
    streaming.size === 0 || streaming === before.get(id)?.streaming ? [] : [id],
  );
}

/** When text last streamed into each thread's chat: the log does not hold the pieces. */
function useStreamedAt(): ReadonlyMap<string, number> {
  const [streamedAt, setStreamedAt] = useState<ReadonlyMap<string, number>>(NOTHING);
  useEffect(() => {
    const noted = new Map<string, number>();
    return useAgentSessionStore.subscribe(({ transcripts }, { transcripts: before }) => {
      if (transcripts === before) return;
      const now = Date.now();
      const due = streamsIn(transcripts, before).filter(
        (id) => now - (noted.get(id) ?? 0) >= NOTED_EVERY_MS,
      );
      if (due.length === 0) return;
      for (const id of due) noted.set(id, now);
      setStreamedAt(new Map(noted));
    });
  }, []);
  return streamedAt;
}

/**
 * Every thread as one row, and the rail's order of them, kept current from the
 * log, the live sessions and the answers given here. Called once, by the shell.
 */
export function useThreads(): Threads {
  const { state, retry } = useRecorderFeed(appLog);
  const { status, error, recording } = state;
  const [clock, setClock] = useState(Date.now);
  const from: Known = {
    recording,
    workers: useWorkerStore((s) => s.workers),
    listed: useWorkerStore((s) => s.listed),
    sessions: useAgentSessionStore((s) => s.sessions),
    facts: useThreadFacts((s) => s.facts),
    begun: useBeginnings((s) => s.threads),
    heard: useHeardTurns((s) => s.threads),
    queues: useCompose((s) => s.queues),
    ended: useAgentSessionStore((s) => s.ended),
    answers: useAnswers((s) => s.answers),
    inChats: useAgentSessionStore(useShallow((s) => askedInChats(s.transcripts))),
    streamedAt: useStreamedAt(),
    // The server's clock may be ahead of this one.
    now: Math.max(clock, recording?.now ?? 0),
  };
  const [known, setKnown] = useState(() => join(from));
  const joined = shallow(known.from, from) ? known : join(from, known);
  if (joined !== known) setKnown(joined);

  const { rows, order } = joined;
  const { now } = from;
  useEffect(() => {
    const statuses = [...rows.values()].map((row) => row.status);
    const changes = [nextChange(statuses, now), nextWake(rows.values(), clock)].filter(
      (change) => change !== null,
    );
    const putRight = clock - Date.now() > EARLY_MS;
    if (changes.length === 0 && !putRight) return;
    const at = putRight ? 0 : Math.min(...changes, clock + FURTHEST_MS);
    // `at` is what the timer was set for, also when it fires early.
    const id = setTimeout(() => setClock(Math.max(at, Date.now())), at - Date.now());
    return () => clearTimeout(id);
  }, [rows, now, clock]);

  const slots = useAgentSessionStore((s) => s.slots);
  return { status, error, retry, rows, order, now: clock, slots };
}
