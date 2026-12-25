// The list of threads: what the log holds, what runs now and what a person did,
// joined into one row each. Pure.

import { type Lane, modelAt, type Recording } from "#lib/recorder/recording";
import type { LiveSession } from "#lib/thread/live";
import { type StatusKind, type ThreadStatus, threadStatus, URGENCY } from "#lib/thread/status";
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
  readonly queued: ReadonlyMap<string, { readonly count: number; readonly since: number }>;
  readonly streamedAt: ReadonlyMap<string, number>;
  /** The seqs of requests answered in this window, in either frame. */
  readonly answered: ReadonlySet<number>;
  readonly now: number;
}

const NOBODY: readonly string[] = [];

/** Whether the last thing heard of the worker is the end of its agent. */
function agentGone(lane: Lane | null): boolean {
  const exit = lane?.agentExits.at(-1);
  return exit !== undefined && exit >= (lane?.heard.at(-1) ?? 0);
}

function rowOf(id: string, sources: ThreadSources): ThreadRow {
  const lane = sources.recording?.lanes.get(id) ?? null;
  const worker = sources.workers.get(id);
  const session = sources.sessions.get(id);
  const facts = sources.facts.get(id) ?? NO_FACTS;
  const alive = worker !== undefined || (sources.listed ? false : null);
  const status = threadStatus({
    lane,
    alive,
    session: session ?? (sources.sessionsListed ? null : undefined),
    answered: sources.answered,
    streamedAt: sources.streamedAt.get(id) ?? null,
    queued: sources.queued.get(id) ?? null,
    seenSeq: facts.seenSeq,
    waitingOn: NOBODY,
    now: sources.now,
  });
  const gone = alive === false || sources.sessionsListed || agentGone(lane);
  const name = worker?.name ?? lane?.name ?? null;
  const turn = lane?.turns.at(-1)?.id ?? null;
  return {
    id,
    title: facts.title ?? name ?? id.slice(0, 8),
    titleFrom: facts.title !== null ? "person" : name !== null ? "worker" : "id",
    kind: session === undefined ? (lane?.kind ?? "unknown") : "agent",
    status,
    family: status.kind,
    parent: null,
    children: NOBODY,
    repoRoot: lane?.repoRoot ?? null,
    worktreePath: worker?.worktreePath ?? lane?.root ?? null,
    branch: worker?.branch ?? lane?.branch ?? null,
    baseCommit: lane?.baseCommit ?? null,
    provider: session?.provider ?? lane?.provider ?? null,
    model: session?.model ?? (lane === null ? null : modelAt(lane, Number.POSITIVE_INFINITY, turn)),
    tier: session?.trustTier ?? null,
    open: session !== undefined ? true : gone ? false : null,
    lastSeq: Math.max(lane?.heard.at(-1) ?? 0, lane?.spawn ?? 0),
    lastAt: lane?.last ?? sources.now,
    facts,
  };
}

/** Whether two rows say the same. A status is made anew each time, so its fields are compared. */
function sameRow(a: ThreadRow, b: ThreadRow): boolean {
  const same = (x: object, y: object): boolean => {
    const theirs = new Map(Object.entries(y));
    const ours = Object.entries(x);
    return (
      ours.length === theirs.size &&
      ours.every(([key, value]) => key === "status" || Object.is(value, theirs.get(key)))
    );
  };
  return same(a, b) && a.status.kind === b.status.kind && same(a.status, b.status);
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

export function sectionOf(row: ThreadRow): Section {
  if (row.facts.settledAt !== null) return "settled";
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
