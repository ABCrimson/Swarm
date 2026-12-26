// The list of threads: what the log holds, what runs now and what a person did,
// joined into one row each. Pure.

import {
  type Lane,
  modelAt,
  onlyReceipt,
  type Recording,
  SILENT_AFTER_MS,
  tornAfter,
} from "#lib/recorder/recording";
import type { LiveSession } from "#lib/thread/live";
import {
  type StatusInput,
  type StatusKind,
  type ThreadStatus,
  threadStatus,
  URGENCY,
} from "#lib/thread/status";
import type { Worker } from "#store/types";

/** What a person did to a thread. */
export interface ThreadFacts {
  readonly title: string | null;
  readonly pinned: boolean;
  readonly settledAt: number | null;
  readonly snoozedUntil: number | null;
  /** The newest seq on screen when the thread was last left; 0 when never opened. */
  readonly seenSeq: number;
  readonly seenAt: number | null;
  /** When this row last changed. */
  readonly changedAt: number;
}

export const NO_FACTS: ThreadFacts = {
  title: null,
  pinned: false,
  settledAt: null,
  snoozedUntil: null,
  seenSeq: 0,
  seenAt: null,
  changedAt: 0,
};

export interface ThreadRow {
  /** The worker's UUID. */
  readonly id: string;
  /** As recorded: escape it where it is drawn. */
  readonly title: string;
  readonly titleFrom: "person" | "worker" | "id";
  readonly kind: "agent" | "chat" | "terminal" | "unknown";
  readonly status: ThreadStatus;
  /** Whether `status` is only what was so before a part of the log that could not be read: say that, not the status. */
  readonly unheard: boolean;
  /** The most urgent of itself and its children. */
  readonly family: StatusKind;
  /** From a recorded cause only. */
  readonly parent: string | null;
  readonly children: readonly string[];
  /** Null with no repository known: no worktree, no Ship. */
  readonly repoRoot: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly baseCommit: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  /** Null when not recorded. */
  readonly tier: string | null;
  /**
   * Whether a message can be sent: a live session, not only a live shell. Null when nobody has said;
   * only `false` means the thread has ended.
   */
  readonly open: boolean | null;
  readonly lastSeq: number;
  readonly lastAt: number;
  readonly facts: ThreadFacts;
}

export type Section = "needs_you" | "working" | "finished" | "quiet" | "settled";

export interface ThreadSources {
  /** Null until the feed's first page is in. */
  readonly recording: Recording | null;
  readonly workers: ReadonlyMap<string, Worker>;
  /** Whether `list_workers` has answered (`#store/workers`). */
  readonly listed: boolean;
  readonly sessions: ReadonlyMap<string, LiveSession>;
  /** Whether a list of the server's sessions has answered. */
  readonly sessionsListed: boolean;
  readonly facts: ReadonlyMap<string, ThreadFacts>;
  readonly queued: ReadonlyMap<string, NonNullable<StatusInput["queued"]>>;
  readonly running: ReadonlyMap<string, NonNullable<StatusInput["running"]>>;
  readonly streamedAt: ReadonlyMap<string, number>;
  /** When each request was answered in this window, in either frame, by its seq. */
  readonly answered: ReadonlyMap<number, number>;
  /** Seqs of the requests that this window's agent chats still offer. */
  readonly openInChats: ReadonlySet<number>;
  readonly now: number;
}

const NOBODY: readonly string[] = [];

/** Whether the last thing heard of the worker is the end of its agent, or the scheduler's receipt for a message. */
function agentGone(lane: Lane | null): boolean {
  const exit = lane?.agentExits.at(-1);
  if (lane === null || exit === undefined) return false;
  const receipts = new Set(lane.turns.filter(onlyReceipt).map(({ seq }) => seq));
  return exit >= (lane.heard.findLast((seq) => !receipts.has(seq)) ?? 0);
}

/** The states that say what a thread does now. The others are recorded, or known without the log. */
const NOW_KINDS: ReadonlySet<StatusKind> = new Set(["new", "idle", "working", "waiting", "silent"]);

/** Whether what came after the last thing heard of the worker could not be read, and nothing else tells of it. */
function unheardOf(lane: Lane | null, streamedAt: number | null, sources: ThreadSources): boolean {
  const { recording, now } = sources;
  if (recording === null) return false;
  if (streamedAt !== null && now - streamedAt <= SILENT_AFTER_MS) return false;
  return lane === null
    ? recording.earlier || recording.tears.length > 0
    : tornAfter(recording, lane.heard.at(-1) ?? -1);
}

/**
 * The messages that wait for their turn: the log holds those of every window,
 * and `own`, what this window sent, may be ahead of it.
 */
function queueOf(lane: Lane | null, own: StatusInput["queued"]): StatusInput["queued"] {
  const logged = lane?.prompts.filter(({ state }) => state === "waiting") ?? [];
  const [oldest] = logged;
  if (oldest === undefined) return own;
  return {
    count: Math.max(logged.length, own?.count ?? 0),
    since: Math.min(oldest.at, own?.since ?? oldest.at),
  };
}

function rowOf(id: string, sources: ThreadSources): ThreadRow {
  const lane = sources.recording?.lanes.get(id) ?? null;
  const worker = sources.workers.get(id);
  const session = sources.sessions.get(id);
  const facts = sources.facts.get(id) ?? NO_FACTS;
  const alive = worker !== undefined || (sources.listed ? false : null);
  const streamedAt = sources.streamedAt.get(id) ?? null;
  const status = threadStatus({
    lane,
    alive,
    session: session ?? (sources.sessionsListed ? null : undefined),
    answered: sources.answered,
    openInChat: sources.openInChats,
    streamedAt,
    queued: queueOf(lane, sources.queued.get(id) ?? null),
    running: sources.running.get(id) ?? null,
    seenSeq: facts.seenSeq,
    waitingOn: NOBODY,
    now: sources.now,
  });
  const over = alive === false || (lane?.ends.length ?? 0) > 0;
  const gone = over || sources.sessionsListed || agentGone(lane);
  const name = worker?.name ?? lane?.name ?? null;
  const turn = lane?.turns.at(-1)?.id ?? null;
  return {
    id,
    title: facts.title ?? name ?? id.slice(0, 8),
    titleFrom: facts.title !== null ? "person" : name !== null ? "worker" : "id",
    kind: session === undefined ? (lane?.kind ?? "unknown") : "agent",
    status,
    // What the live session said last is not the log's to miss.
    unheard:
      NOW_KINDS.has(status.kind) &&
      !sources.running.has(id) &&
      unheardOf(lane, streamedAt, sources),
    family: status.kind,
    parent: null,
    children: NOBODY,
    repoRoot: lane?.repoRoot ?? null,
    worktreePath: worker?.worktreePath ?? lane?.root ?? null,
    branch: worker?.branch ?? lane?.branch ?? null,
    baseCommit: lane?.baseCommit ?? null,
    provider: session?.provider ?? lane?.provider ?? null,
    model: session?.model ?? (lane === null ? null : modelAt(lane, Number.POSITIVE_INFINITY, turn)),
    tier: session?.trustTier ?? lane?.tier ?? null,
    // A server that died says no end of a session, but its list of workers has none of it.
    open: alive !== false && session !== undefined ? true : gone ? false : null,
    lastSeq: Math.max(lane?.heard.at(-1) ?? 0, lane?.spawn ?? 0),
    lastAt: lane?.last ?? sources.now,
    facts,
  };
}

/** The parts of a row that are made anew each time: a status, and a question the log does not hold. */
const MADE_ANEW = new Set(["status", "request"]);

/** Whether two rows say the same, by their fields and those of the parts that are made anew. */
function sameRow(a: object, b: object): boolean {
  const theirs = new Map<string, unknown>(Object.entries(b));
  const ours = Object.entries(a);
  return (
    ours.length === theirs.size &&
    ours.every(([key, value]: [string, unknown]) => {
      const other = theirs.get(key);
      if (Object.is(value, other)) return true;
      return (
        MADE_ANEW.has(key) &&
        typeof value === "object" &&
        typeof other === "object" &&
        value !== null &&
        other !== null &&
        sameRow(value, other)
      );
    })
  );
}

/** Rows equal to `previous` keep their identity, and the whole map does when none changed. */
export function threadsOf(
  sources: ThreadSources,
  previous?: ReadonlyMap<string, ThreadRow>,
): ReadonlyMap<string, ThreadRow> {
  const ids = new Set([...(sources.recording?.lanes.keys() ?? []), ...sources.workers.keys()]);
  let changed = previous?.size !== ids.size;
  const rows = new Map<string, ThreadRow>();
  for (const id of ids) {
    const row = rowOf(id, sources);
    const known = previous?.get(id);
    const kept = known !== undefined && sameRow(known, row) ? known : row;
    if (kept !== known) changed = true;
    rows.set(id, kept);
  }
  return changed || previous === undefined ? rows : previous;
}

/** Whether a person put the thread away, and it neither works, nor asks, nor has ended a turn since. */
function isSettled({ facts: { settledAt }, family, status }: ThreadRow): boolean {
  if (settledAt === null) return false;
  switch (family) {
    case "needs_you":
    case "working":
    case "waiting":
    case "queued":
      return false;
    case "failed":
    case "limited":
    case "finished":
      return status.since <= settledAt;
    default:
      return true;
  }
}

export function sectionOf(row: ThreadRow): Section {
  if (isSettled(row)) return "settled";
  if (row.unheard) return "quiet";
  switch (row.family) {
    case "needs_you":
    case "failed":
    case "limited":
      return "needs_you";
    case "working":
    case "waiting":
    case "queued":
      return "working";
    case "finished":
      return "finished";
    default:
      return "quiet";
  }
}

const SECTIONS: readonly Section[] = ["needs_you", "working", "finished", "quiet", "settled"];

/** Who comes first when neither stands on screen: the most urgent, the one whose time runs out first, the newest. */
function byNeed(a: ThreadRow, b: ThreadRow): number {
  const deadline = ({ status }: ThreadRow): number =>
    status.kind === "needs_you" ? (status.deadline ?? Number.MAX_SAFE_INTEGER) : 0;
  return (
    URGENCY.indexOf(a.family) - URGENCY.indexOf(b.family) ||
    deadline(a) - deadline(b) ||
    b.lastAt - a.lastAt ||
    a.id.localeCompare(b.id)
  );
}

/** `held` is the order on screen: a row keeps its place in it, and a new row comes before them. */
export function railOrder(
  rows: ReadonlyMap<string, ThreadRow>,
  held: readonly string[],
): ReadonlyMap<Section, readonly string[]> {
  const place = new Map(held.map((id, index) => [id, index]));
  const sorted = [...rows.values()].sort(
    (a, b) => (place.get(a.id) ?? -1) - (place.get(b.id) ?? -1) || byNeed(a, b),
  );
  const by = Map.groupBy(sorted, sectionOf);
  return new Map(SECTIONS.map((section) => [section, (by.get(section) ?? []).map(({ id }) => id)]));
}
