import { useEffect, useState } from "react";
import { shallow, useShallow } from "zustand/shallow";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { appLog, type FeedState } from "#lib/recorder/feed";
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
import { useHeardTurns } from "#store/heard-turns";
import { useWorkerStore } from "#store/workers";

export interface Threads {
  readonly status: FeedState["status"];
  readonly error: string | null;
  readonly retry: () => void;
  readonly rows: ReadonlyMap<string, ThreadRow>;
  /** Every section, most urgent first; one without a thread is empty. */
  readonly order: ReadonlyMap<Section, readonly string[]>;
}

/** What the rows are made of. Each part keeps its identity until it changes. */
interface Known
  extends Pick<
    ThreadSources,
    "recording" | "workers" | "listed" | "sessions" | "streamedAt" | "now"
  > {
  readonly heard: ReturnType<typeof useHeardTurns.getState>["threads"];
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

const NOTHING: ReadonlyMap<string, never> = new Map<string, never>();

/** The rows of `from`, and their order: a row that keeps its section keeps its place in it. */
function join(from: Known, before?: Joined): Joined {
  const { answers, inChats, heard, ...known } = from;
  const rows = threadsOf(
    {
      ...known,
      answered: answeredHere(answers, inChats),
      openInChats: openInChats(inChats),
      sessionsListed: false,
      facts: NOTHING,
      ...liveOf(heard),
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
    heard: useHeardTurns((s) => s.threads),
    answers: useAnswers((s) => s.answers),
    inChats: useAgentSessionStore(useShallow((s) => askedInChats(s.transcripts))),
    streamedAt: useStreamedAt(),
    now: Math.max(clock, recording?.now ?? 0),
  };
  const [known, setKnown] = useState(() => join(from));
  const joined = shallow(known.from, from) ? known : join(from, known);
  if (joined !== known) setKnown(joined);

  const { rows, order } = joined;
  const { now } = from;
  useEffect(() => {
    const statuses = [...rows.values()].map((row) => row.status);
    const change = nextChange(statuses, now);
    if (change === null) return;
    const at = Math.min(change, now + FURTHEST_MS);
    // A timer may fire a moment early, and `at` is what it was set for.
    const id = setTimeout(() => setClock(Math.max(at, Date.now())), at - Date.now());
    return () => clearTimeout(id);
  }, [rows, now]);

  return { status, error, retry, rows, order };
}
