// The list of threads: what the log holds, what runs now and what a person did,
// joined into one row each. Pure.

import { fields } from "#lib/recorder/payload";
import {
  type Lane,
  onlyReceipt,
  type Prompt,
  type Recording,
  SILENT_AFTER_MS,
  type Turn,
  tornAfter,
} from "#lib/recorder/recording";
import { type Beginning, beginningOf, modelOf } from "#lib/thread/beginning";
import type { LiveSession } from "#lib/thread/live";
import { nameOf } from "#lib/thread/name";
import {
  mostUrgent,
  type StatusInput,
  type StatusKind,
  type ThreadStatus,
  threadStatus,
  URGENCY,
} from "#lib/thread/status";
import { killedTurn } from "#lib/thread/turns";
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
  /**
   * `log`: its name is in the part of the log before the one that is loaded (`names.ts`). Until it is
   * read, and where a thread has none, the title is what the thread was asked, or a word for it.
   */
  readonly titleFrom: "person" | "worker" | "log" | "nothing";
  readonly kind: "agent" | "chat" | "terminal" | "unknown";
  readonly status: ThreadStatus;
  /** Whether `status` is only what was so before a part of the log that could not be read: say that, not the status. */
  readonly unheard: boolean;
  /** The most urgent of itself and its children, without a child that was put away or is `unheard`. */
  readonly family: StatusKind;
  /** From a recorded cause only. */
  readonly parent: string | null;
  readonly children: readonly string[];
  /** Null with no repository known: no worktree, no Ship. */
  readonly repoRoot: string | null;
  /** Where it works: its worktree, or the folder that its agent was started in. */
  readonly worktreePath: string | null;
  /** Whether that is the home folder, which is no project. */
  readonly inHome: boolean;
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
  /** What is known of threads that `recording` may lack: by their own reads, and of workers that left the list. */
  readonly begun: ReadonlyMap<string, Beginning>;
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

/** Who of `ids` was started by whom, by the recorded cause of each start: an agent's own `spawn_worker`. */
function startedBy(
  ids: ReadonlySet<string>,
  { recording, begun }: ThreadSources,
): ReadonlyMap<string, string> {
  const parents = new Map<string, string>();
  for (const id of ids) {
    const parent = begun.get(id)?.parent ?? null;
    if (parent !== null) parents.set(id, parent);
  }
  for (const moment of recording?.moments ?? []) {
    if (moment.kind === "spawned" && moment.worker !== null && moment.by !== null) {
      parents.set(moment.worker, moment.by);
    }
  }
  return parents;
}

/**
 * A tool that blocks a turn until other workers are done, by its name on any
 * server. Swarm offers none itself.
 */
const WAITS = /(?:^|__)wait_for_workers$/;

/** The children that the open call of the last turn waits for, which it names by id or by name. */
function waitedFor(
  lane: Lane | null,
  children: readonly string[],
  { workers, recording }: ThreadSources,
): readonly string[] {
  const turn = lane?.turns.at(-1);
  const call =
    turn?.outcome === "open" ? turn.calls.findLast(({ end }) => end === null) : undefined;
  if (call === undefined || !WAITS.test(call.name)) return NOBODY;
  const { workers: names } = fields(call.input);
  if (!Array.isArray(names)) return NOBODY;
  const named = new Set<unknown>(names);
  return children.filter((id) => {
    const name = workers.get(id)?.name ?? recording?.lanes.get(id)?.name ?? id;
    return named.has(id) || named.has(name);
  });
}

/** What a message would have named its thread, which every publication of the log asks anew. */
const nameBy = new WeakMap<Prompt, string>();

/** What stands for the name of a thread that has none here: the first that is known of what it was asked. */
function wordsFor(lane: Lane | null): string {
  const asked = lane?.prompts.find(({ text }) => text !== null && text.trim() !== "");
  if (asked?.text == null) {
    return lane !== null && lane.spawn === null ? "Older Thread" : "Unnamed Thread";
  }
  const known = nameBy.get(asked) ?? nameOf(asked.text);
  nameBy.set(asked, known);
  return known;
}

function rowOf(
  id: string,
  sources: ThreadSources,
  parent: string | null,
  children: readonly string[],
): ThreadRow {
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
    waitingOn: waitedFor(lane, children, sources),
    now: sources.now,
  });
  const over = alive === false || (lane?.ends.length ?? 0) > 0;
  const gone = over || sources.sessionsListed || agentGone(lane);
  const beginning = beginningOf(lane, parent, sources.begun.get(id));
  const name = worker?.name ?? beginning.name;
  const { recording } = sources;
  const isPart = recording !== null && (recording.earlier || recording.tears.length > 0);
  // The live session says where it stands also where the log that has its start is not here.
  const { root, inHome } =
    beginning.root === null && session !== undefined
      ? { root: session.cwd, inHome: session.inHome === true }
      : beginning;
  return {
    id,
    title: facts.title ?? name ?? wordsFor(lane),
    titleFrom:
      facts.title !== null
        ? "person"
        : name !== null
          ? "worker"
          : worker === undefined && lane?.spawn === null && isPart
            ? "log"
            : "nothing",
    kind: session === undefined ? beginning.kind : "agent",
    status,
    // What the live session said last is not the log's to miss.
    unheard:
      NOW_KINDS.has(status.kind) &&
      !sources.running.has(id) &&
      unheardOf(lane, streamedAt, sources),
    family: status.kind,
    parent,
    children,
    repoRoot: worker?.repoRoot ?? beginning.repoRoot,
    worktreePath: worker?.worktreePath ?? root,
    inHome: worker?.worktreePath === undefined && inHome,
    branch: worker?.branch ?? beginning.branch,
    baseCommit: worker?.baseCommit ?? beginning.baseCommit,
    provider: session?.provider ?? beginning.provider,
    model: session?.model ?? modelOf(beginning),
    tier: session?.trustTier ?? beginning.tier,
    // A server that died says no end of a session, but its list of workers has none of it.
    open: alive !== false && session !== undefined ? true : gone ? false : null,
    lastSeq: Math.max(lane?.heard.at(-1) ?? 0, lane?.spawn ?? 0),
    // One that is over, and that the loaded log says nothing of, is older than all that it holds.
    lastAt: lane?.last ?? (alive === false ? 0 : sources.now),
    facts,
  };
}

const endOf = ({ endSeq, prompt, seq }: Turn): number => endSeq ?? prompt ?? seq;

/**
 * The event that the state of `row` rests on: the question that waits, the end of the turn that it
 * speaks of, or the message of that turn while it runs, whose start has no row of its own; who stopped
 * the thread or started it, where no turn is what it speaks of. Null where the log holds none of these:
 * the last thing that was recorded of it, as the exit of its agent, would tell of something else.
 */
export function restsOn({ id, status }: ThreadRow, recording: Recording | null): number | null {
  if (status.kind === "needs_you") return status.request.seq;
  if ("turn" in status && status.turn !== null) return endOf(status.turn);
  const lane = recording?.lanes.get(id);
  if (recording === null || lane === undefined) return null;
  const last = lane.turns.at(-1);
  const waits = lane.prompts.find(({ state }) => state === "waiting")?.seq ?? null;
  // It runs a turn of which nothing was recorded but its message, if that.
  if (status.kind === "working") return waits;
  if (status.kind === "queued" && waits !== null) return waits;
  const end = lane.ends.at(-1);
  if (status.kind === "stopped" && end?.how === "killed") {
    const cut = recording.turns.get(killedTurn(recording, id) ?? "");
    return cut?.endSeq ?? end.seq;
  }
  return last === undefined ? (end?.seq ?? lane.spawn) : endOf(last);
}

/** The parts of a row that are made anew each time: a status, a question the log does not hold, and lists of ids. */
const MADE_ANEW = new Set(["status", "request", "children", "on"]);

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

/** The states that say how a turn ended. */
const ENDINGS: ReadonlySet<StatusKind> = new Set(["failed", "limited", "finished"]);

/** Whether `child` still counts for `parent`: nobody put it away, alone or with its parent, and the log says what it does. */
function countsFor({ facts: { settledAt } }: ThreadRow, child: ThreadRow): boolean {
  if (child.facts.settledAt !== null || child.unheard) return false;
  return settledAt === null || !ENDINGS.has(child.status.kind) || child.status.since > settledAt;
}

/** Rows equal to `previous` keep their identity, and the whole map does when none changed. */
export function threadsOf(
  sources: ThreadSources,
  previous?: ReadonlyMap<string, ThreadRow>,
): ReadonlyMap<string, ThreadRow> {
  // One that was open, or had a worker, stays also when the loaded log has nothing of it.
  const ids = new Set([
    ...(sources.recording?.lanes.keys() ?? []),
    ...sources.workers.keys(),
    ...sources.begun.keys(),
  ]);
  const parents = startedBy(ids, sources);
  const childrenOf = Map.groupBy(parents.keys(), (id) => parents.get(id));
  const own = new Map<string, ThreadRow>();
  for (const id of ids) {
    own.set(id, rowOf(id, sources, parents.get(id) ?? null, childrenOf.get(id) ?? NOBODY));
  }
  let changed = previous?.size !== ids.size;
  const rows = new Map<string, ThreadRow>();
  for (const [id, alone] of own) {
    const kinds = alone.children.flatMap((of) => {
      const child = own.get(of);
      return child !== undefined && countsFor(alone, child) ? [child.status.kind] : [];
    });
    const row = { ...alone, family: mostUrgent([alone.family, ...kinds]) };
    const known = previous?.get(id);
    const kept = known !== undefined && sameRow(known, row) ? known : row;
    if (kept !== known) changed = true;
    rows.set(id, kept);
  }
  return changed || previous === undefined ? rows : previous;
}

/** Whether a person put the thread away, and nobody in its family works, asks or has ended a turn since. */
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
      // Where a child has it, it ended since: `countsFor` leaves out one that had ended before.
      return status.kind === family && status.since <= settledAt;
    default:
      return true;
  }
}

export function sectionOf(row: ThreadRow): Section {
  if (isSettled(row)) return "settled";
  // What a child asks is known, whatever is not known of its parent.
  if (row.unheard && row.family === row.status.kind) return "quiet";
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

/**
 * Who comes first when neither stands on screen: the most urgent, whoever is so
 * itself before a parent that only has it in its family, the one whose time runs
 * out first, the newest.
 */
function byNeed(a: ThreadRow, b: ThreadRow): number {
  const deadline = ({ status }: ThreadRow): number =>
    status.kind === "needs_you" ? (status.deadline ?? Number.MAX_SAFE_INTEGER) : 0;
  return (
    URGENCY.indexOf(a.family) - URGENCY.indexOf(b.family) ||
    Number(a.status.kind !== a.family) - Number(b.status.kind !== b.family) ||
    deadline(a) - deadline(b) ||
    b.lastAt - a.lastAt ||
    a.id.localeCompare(b.id)
  );
}

/** The states in which a thread itself waits for a person. */
const LOUD: ReadonlySet<StatusKind> = new Set(["needs_you", "failed", "limited"]);

/** The threads that need you, first to last, without a parent that is among them only for a child. */
export function needing(
  rows: ReadonlyMap<string, ThreadRow>,
  order: ReadonlyMap<Section, readonly string[]>,
): readonly ThreadRow[] {
  return (order.get("needs_you") ?? []).flatMap((id) => {
    const row = rows.get(id);
    return row !== undefined && LOUD.has(row.status.kind) ? [row] : [];
  });
}

/**
 * `held` is the order on screen: a row keeps its place in it, and a new row
 * comes before them. A new parent that needs you only for a child comes behind
 * whoever does so themselves and is as urgent: nobody can do anything there.
 */
export function railOrder(
  rows: ReadonlyMap<string, ThreadRow>,
  held: readonly string[],
): ReadonlyMap<Section, readonly string[]> {
  const place = new Map(held.map((id, index) => [id, index]));
  const placeOf = ({ id, family, status }: ThreadRow): number => {
    const known = place.get(id);
    if (known !== undefined) return known;
    if (!LOUD.has(family) || family === status.kind) return -1;
    const last = held.findLastIndex((other) => {
      const kind = rows.get(other)?.status.kind;
      return kind !== undefined && URGENCY.indexOf(kind) <= URGENCY.indexOf(family);
    });
    return last === -1 ? -1 : last + 0.5;
  };
  const sorted = [...rows.values()].sort((a, b) => placeOf(a) - placeOf(b) || byNeed(a, b));
  const by = Map.groupBy(sorted, sectionOf);
  return new Map(SECTIONS.map((section) => [section, (by.get(section) ?? []).map(({ id }) => id)]));
}
