// The recording: the persisted event log folded into lanes, turns, requests
// and marks. Pure: no DOM, no React, no clock of its own. `#lib/recorder/feed`
// brings the events; `as-of`, `digest` and `thread` answer from the result.
//
// What the adapters record since they record messages, and what the fold does
// for a log without it. A recorded word is never overruled by an inferred one:
// - `agent_turn_requested` is a message a person sent, on disk before it was
//   queued. Every event of its turn names it in `causeSeq`, and the settlement
//   that ends it in `requestId`. An older log has none, and its turns answer
//   nothing (`Turn.prompt`).
// - `agent_turn_dispatched` opens a CLI turn: that is its start, whatever
//   `durationMs` says. A turn without one starts at its settlement less
//   `durationMs`; until then it is only known by its first event
//   (`startKnown`).
// - A settlement for a message without a start is that message's end, and no
//   turn. Where the start may be in what is not loaded it is a turn's.
// - `agent_permission_resolved` ends a permission request and says by whom.
//   Without one, the result of the tool call that it held up is the first sign
//   of an answer, and the end of its turn gives it up.
// - `cancelled` on a settlement says that a person stopped the turn. Without
//   it, only the text of an `error` tells an interrupted turn from a failure.
//
// What no log says, and what the fold does about it:
// - A webview chat turn has a start and never an end. It reaches as far as the
//   last event that cites it as its cause.
// - A Codex sub-agent's items and turns are not recorded, only its permission
//   requests: each names a turn no other event names. Such a request is the
//   worker's, never a turn of its own. It ends by its own row; in a lane whose
//   turns record no start, nothing but the sub-agent's reported end says that it
//   was answered.
// - A crash of Swarm records nothing, so whatever was open lacks its end. A turn
//   stays open and falls silent. A message is `lost` once its worker or its
//   agent is gone or has answered a later one, and where a part of the log that
//   may hold its end could not be read; a later row that names it says better.
// - A worker's shell can exit while its agent runs on: `worker_state` ends the
//   shell, `agent_session_exited` the agent, and the worker is gone with the
//   second of the two.
// - A worker runs one turn at a time, one that Codex runs by itself included, so
//   a turn still open when the next one begins has lost its end.
// - A command that Codex leaves running can outlive the turn that began it, by
//   any number of turns. Its result ends the call and opens no turn.
// - Seqs are shared with events that are never persisted, so a hole in the
//   seqs is not missing history. Only the feed can tell what was not read
//   (`Recording.tears`).
// - Files are written by a webview tool (`file_written`) and by agents' own
//   edit tools (a successful tool result).
// - Codex reports no price, and its token usage is a running total over the
//   thread.

import { mayBeResultOf, mayBeUnsent } from "#lib/agent-events";
import type { DomainEvent } from "#lib/event-bus";
import {
  askedCall,
  count,
  fields,
  namedCall,
  openCall,
  relativePath,
  SUBAGENT_TOOLS,
  sameInput,
  text,
  wordsOf,
  writtenBy,
} from "#lib/recorder/payload";
import type { ShipRecord, ShipStep } from "#lib/thread/ship";

/** A stretch in which no worker recorded anything for longer than this folds. */
export const FOLD_AFTER_MS = 5 * 60_000;
/** A worker unheard for longer than this is silent, mid-turn or not. */
export const SILENT_AFTER_MS = 15 * 60_000;
/**
 * Claude Code's adapter denies a request nobody answers after this long
 * (`PERMISSION_DECISION_TIMEOUT`, `agent/claude_code.rs`), so an older one is
 * not waiting whatever the log lacks: a subagent's request, for one, holds up a
 * tool call that is never recorded. A request that gives its own `expiresAtMs`
 * is held to that instead.
 */
export const CLAUDE_ASK_EXPIRES_MS = 10 * 60_000;
/**
 * What Codex's adapter calls the things it asks for (`agent/codex/reader.rs`).
 * They tell its requests from Claude Code's where no session start is loaded.
 */
export const CODEX_ASKS: ReadonlySet<string> = new Set([
  "commandExecution",
  "fileChange",
  "permissions",
]);
/** The states in which a Codex sub-agent asks for nothing more (`CollabAgentStatus`, `SubAgentActivityKind`). */
const SUBAGENT_OVER = new Set(["completed", "errored", "interrupted", "shutdown", "notFound"]);
/** A turn cut off this shortly before its worker was killed was cut off by the kill. */
const KILL_TEARDOWN_MS = 10_000;

/** The adapters' own words for a stopped turn (`TURN_CANCELLED`, `TURN_INTERRUPTED`), for a row without `cancelled`. */
const INTERRUPTED = new Set(["Turn Cancelled", "Turn Interrupted"]);
/**
 * `PROCESS_EXITED_WITHOUT_RECEIPT` and `APP_CLOSED_BEFORE_THE_TURN_ENDED`: a settlement that the
 * adapter wrote, for a process that died or for one still running when the app closed its log.
 */
const CUT_OFF = ["Process Exited Without A Receipt", "The App Closed Before This Turn Ended"];
/**
 * `PERMISSION_TIMED_OUT` and `DENIED_BY_USER` (`agent/claude_code.rs`), the latter with the note that
 * may follow it: all that the result says then. Within other words they are a call's own.
 */
const TIMED_OUT = /^No Decision Arrived In Time(?:; Denied Automatically)?$/;
const DENIED_BY_USER = /^Denied By The User(?:: |$)/;
/** How Claude Code's result for a call begins whose turn was stopped, whether the call still waited or ran. */
const REJECTED =
  /^The user doesn't want to proceed with this tool use\. The tool use was rejected\b/;
/** How its result for a call begins that it left out where nobody stopped the turn. */
const LEFT_OUT =
  /^\[Tool call (?:skipped|not run|not completed): [^\]]*\b(?:before this call ran|did not run|had no effects)\b/;
/** How it begins for a call that it refused for its tool or its input, before anything of it was begun. */
const REFUSED_INPUT = /^<tool_use_error>(?:InputValidationError:|Error: No such tool available\b)/;
/** All that it says for a call of a tool of its own on a file that a rule of its settings denies. Nothing else says so before the turn ends. */
const DENIED_FILE =
  /^<tool_use_error>File is (?:in a directory that is denied by your permission settings|covered by a Read deny rule in your permission settings and cannot be (?:edited|written))\.<\/tool_use_error>$/;
/** All that it says for a command whose folder moved between its question and its start. */
const MOVED_AWAY =
  /^The working directory no longer leads where it did when this call was permission-checked \([^)]*\), so the call was not run\. Make the call again to have it checked afresh\.$/;
/** How it begins for a call that was approved and that it still did not run: its shell was lost, or the answer was not for it. */
const HELD_BACK =
  /^This (?:call was not run\. Claude Code (?:could not|tried)|tool call was refused and did not run: the permission answer for it could not be matched)\b/;
/** How it begins for a call whose tool looked at its input and did nothing with it. A tool that threw, and one that was cancelled, may have acted. */
const LOOKED_ONLY = /^<tool_use_error>(?!Error calling tool|Error: Streaming fallback|Cancelled\b)/;
/**
 * How its result for a call begins that it stopped while it ran, or what it goes on to say after the words of
 * a rejection, which are wrong then. What a tool found or printed may hold the same words anywhere else.
 */
const STOPPED_RUNNING =
  /^(?:\[Tool call stopped while running:|The user doesn't want to proceed with this tool use\. The tool use was rejected\b[\s\S]*?\bCorrection\b[^:]*: this call was stopped while running\b)/;
/** How it begins for a call that was given up, with its task, its session or its turn, whether it had begun or not. */
const LEAVES_OPEN =
  /^(?:\[Tool call not completed: [^\]]*\bmay have run in part or in full\b|\[Tool call interrupted: [^\]]*\bso its outcome is unknown\b|[^.\n]*, so this tool call was cancelled\. If it had already started, some of its effects may have happened\b)/;
/** The scheduler's words for a message that no session ran to its end (`agent/scheduler.rs`). */
const RECEIPT = /^(?:No Live Session For This Worker|Turn Rejected)(?::|$)/;
/** What follows them where Codex had been given the message and did not say which turn it began (`send_turn`, `agent/codex.rs`). */
const UNACKNOWLEDGED =
  /\bcodex (?:did not acknowledge turn\/start|acknowledged turn\/start with(?:out a turn| a turn that had ended)|session closed before acknowledging)\b/;

// ── The recording ───────────────────────────────────
//
// These types are what 0.15.0's server-side projection may replace: a page
// that reads only them, and not the log, survives that change.

/** What ended a request, as the log says it (Rust's `ResolvedBy`). */
export type EndedBy =
  "user" | "timeout" | "turn_cancelled" | "provider" | "turn_ended" | "session_closed";

/** A message a person sent to an agent. */
export interface Prompt {
  readonly seq: number;
  readonly at: number;
  readonly worker: string;
  /** The id its turn and its ending name. */
  readonly id: string;
  /** The id its client gave it: that window's own copy has it too. */
  readonly client: string | null;
  /** Null where the text was not recorded. */
  readonly text: string | null;
  /** Whether `text` is only its start. */
  readonly truncated: boolean;
  /** The bytes of all of it; null where the text was not recorded. */
  readonly bytes: number | null;
  /**
   * `waiting` in the queue; `started`, and `turn` answers it; `unsent`, ended without a start;
   * `lost`: its worker or its agent is gone, or answered a later one, and the log holds no ending.
   * What is not loaded may hold that ending, or be why it is not known.
   */
  readonly state: "waiting" | "started" | "unsent" | "lost";
  readonly turn: string | null;
  readonly end: number | null;
  readonly endSeq: number | null;
  /** Why it was not sent. */
  readonly error: string | null;
  /** Whether a person took it back, by Stop, a kill or closing the app. */
  readonly cancelled: boolean;
}

/** One tool call of a turn. */
export interface ToolCall {
  readonly id: string;
  readonly seq: number;
  readonly at: number;
  /** When its result arrived; null while the log holds none. */
  readonly end: number | null;
  readonly endSeq: number | null;
  readonly name: string;
  readonly input: unknown;
  readonly failed: boolean;
}

/**
 * How a turn ended. `open` has no settlement in the loaded log and is its
 * worker's last; `lost` has none either, and its worker went on to another;
 * `cut` lost its process; `unrecorded` is a chat turn, whose end the log never
 * holds.
 */
type TurnOutcome = "open" | "lost" | "finished" | "failed" | "interrupted" | "cut" | "unrecorded";

/** Something an agent said. */
interface Said {
  readonly seq: number;
  readonly text: string;
  /** Its turn ended before it was all said. */
  readonly partial?: true;
}

export interface Turn {
  readonly id: string;
  readonly worker: string;
  /** The seq of the message it answers, loaded or not; null where the log names none. */
  readonly prompt: number | null;
  readonly outcome: TurnOutcome;
  /** Whether the log says that a person stopped it. Its process can have had to be ended for that (`cut`). */
  readonly cancelled: boolean;
  /** Its first event in the log. */
  readonly seq: number;
  readonly at: number;
  /** When it began, as far as is known; before `at` where only the length its settlement gave tells it. */
  readonly start: number;
  readonly startKnown: boolean;
  /**
   * Its last event: for a chat turn, the last one that names it as the cause.
   * An answer that only a chat of this window knows is no event, and moves only `last` (`answered`).
   */
  readonly lastSeq: number;
  readonly last: number;
  readonly end: number | null;
  readonly endSeq: number | null;
  readonly error: string | null;
  readonly dollars: number | null;
  readonly tokens: number | null;
  /** What the agent said, in order. */
  readonly said: readonly Said[];
  readonly calls: readonly ToolCall[];
  /** The seqs of its permission requests, into {@link Recording.requests}. */
  readonly requests: readonly number[];
}

/**
 * How a request ended: as its own row says ({@link PermissionRequest.by}), or
 * inferred. Inferred, `allowed` ran, `denied` and `timedOut` say so in the tool
 * result, and `abandoned` outlived its turn, its sub-agent or its worker, or was
 * open when the turn was stopped. Two are only ever inferred: `unclear` closed
 * with an error that names no decision, and `unanswered` is a sub-agent's, asked
 * before a turn of its worker ended, where nothing tells whether it still waits.
 */
type RequestOutcome =
  "waiting" | "allowed" | "denied" | "timedOut" | "abandoned" | "unclear" | "unanswered";

/** A request that blocked an agent until a person answered. */
export interface PermissionRequest {
  readonly seq: number;
  /** The provider's own id, which the answer names; null when the event has none. Codex counts from 0 again in every process, so only `seq` is unique. */
  readonly requestId: string | null;
  readonly at: number;
  readonly worker: string;
  /** The turn of its worker it was asked in; null between turns. */
  readonly turn: string | null;
  /** The thread of the Codex sub-agent that asked; null when the worker itself did, as far as is known. */
  readonly subagent: string | null;
  /** The id of the tool call it held up; null when the log does not hold one. */
  readonly call: string | null;
  /** The seq of that call, whose id another can have as well; null when it is not loaded. */
  readonly callSeq: number | null;
  readonly tool: string;
  readonly input: unknown;
  readonly reason: string | null;
  readonly outcome: RequestOutcome;
  /**
   * When it ended, where `by` says how. Inferred, it is an upper bound on the wait, unless it
   * `outlived` its worker's turn: an allowed command's end includes its own run.
   */
  readonly end: number | null;
  readonly endSeq: number | null;
  /** Whether a turn of its worker ended first, as a sub-agent's can: `end` is then that turn's, and says nothing of the wait. */
  readonly outlived: boolean;
  /**
   * When the wait ends without an event: its adapter answers by itself, or a
   * person did in a chat (`answered`). Null when neither is known.
   */
  readonly expires: number | null;
  /** When a person answered it, by the log or, where that does not say, by a chat of this window (`answered`); null when not known. */
  readonly answeredAt: number | null;
  /** What ended it, by its own row; null while it is open and where `outcome` is inferred. */
  readonly by: EndedBy | null;
  /** What a person wrote to the agent with a denial; with `provider`, why Swarm declined it by itself. */
  readonly note: string | null;
}

/** A ship as the log tells it. */
interface Ship extends ShipRecord {
  /** The seq of its `commit_created`. */
  readonly commit: number | null;
}

/** Why a killed worker's worktree stays, by the log's word for it. */
const KEPT = new Map<unknown, "dirty" | "astray">([
  ["preserved_dirty", "dirty"],
  ["preserved_astray", "astray"],
]);
type Kept = "dirty" | "astray" | null;

/** What a mark on the strip says; `running`, `sent`, `shipStarted`, `called` and `result` are never in {@link Recording.moments}. */
type MomentDetail =
  | { readonly kind: "spawned" }
  | {
      /** `chat` started; `silent` is an open turn unheard past {@link SILENT_AFTER_MS}. */
      readonly kind: "chat" | "finished" | "failed" | "interrupted" | "cut" | "silent" | "running";
      readonly turn: string;
    }
  /** A message to the worker. Its text and what became of it are in {@link Recording.prompts} under this moment's seq. */
  | { readonly kind: "sent" }
  /** The end of a message that never reached a turn; `prompt` is its seq. */
  | { readonly kind: "unsent"; readonly prompt: number }
  /** Its state is in {@link Recording.requests} under this moment's seq. */
  | { readonly kind: "asked"; readonly turn: string | null }
  /** A denial the provider had already made when it reported it: nothing waits. */
  | {
      readonly kind: "refused";
      readonly turn: string | null;
      readonly tool: string;
      readonly input: unknown;
      readonly reason: string | null;
    }
  /** `calls` are the seqs of the tool calls that sent them out. */
  | { readonly kind: "subagents"; readonly turn: string; readonly calls: readonly number[] }
  | {
      readonly kind: "commit";
      readonly ship: string | null;
      readonly sha: string;
      /** The seqs it covers. */
      readonly from: number | null;
      readonly to: number | null;
    }
  | { readonly kind: "shipped" | "shipFailed" | "shipStarted"; readonly ship: string }
  | {
      readonly kind: "message";
      /** Null for a message to everyone. */
      readonly to: string | null;
      readonly topic: string | null;
      readonly body: unknown;
    }
  /**
   * `kept` says why its worktree stays: uncommitted work, or it no longer belonged to its
   * repository. `turn` is the one it cut off.
   */
  | { readonly kind: "killed"; readonly kept: Kept; readonly turn: string | null }
  | { readonly kind: "exited" }
  | { readonly kind: "state"; readonly state: string }
  /** The provider moved to another model by itself. */
  | {
      readonly kind: "model";
      readonly turn: string | null;
      readonly from: string | null;
      readonly to: string;
      /** Whether only its turn answers with it; the session's model then stays. */
      readonly once: boolean;
      readonly reason: string | null;
    }
  | { readonly kind: "input"; readonly text: string | null }
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "other"; readonly type: string }
  | { readonly kind: "called" | "result"; readonly turn: string };

export type Moment = MomentDetail & {
  readonly seq: number;
  readonly at: number;
  /** The worker it is about; null when the event names none. */
  readonly worker: string | null;
  /** The recorded cause: the event's own `causeSeq`. */
  readonly cause: number | null;
  /** The worker that caused it, when the log names one. */
  readonly by: string | null;
};

/** How and when a worker stopped: killed, or its shell exited with no agent running. One that exited stays registered and can still be killed. */
export interface LaneEnd {
  readonly how: "killed" | "exited";
  readonly seq: number;
  readonly at: number;
  readonly by: string | null;
}

/** A running sum, from this event on. */
interface Money {
  readonly seq: number;
  readonly at: number;
  readonly dollars: number;
  readonly tokens: number;
}

/** The model a worker answers with from this event on. */
interface ModelUse {
  readonly seq: number;
  readonly model: string;
  /** The one turn it is for; null when it holds until the next one. */
  readonly turn: string | null;
}

export interface Lane {
  readonly id: string;
  /** Null when its spawn is not loaded. */
  readonly name: string | null;
  /** The seq of its spawn; null when that is not loaded. */
  readonly spawn: number | null;
  /** `unknown` when no turn is loaded and an agent's start may be in what is not. */
  readonly kind: "agent" | "chat" | "terminal" | "unknown";
  readonly provider: string | null;
  /** In log order; read it through {@link modelAt}. */
  readonly models: readonly ModelUse[];
  /** What its agent may do unasked, by its last start; null where no start that says so is loaded. */
  readonly tier: string | null;
  /** Whether its provider reports a price; null when its session start is not loaded. */
  readonly priced: boolean | null;
  /** Its worktree, else the folder that its agent was started in. */
  readonly root: string | null;
  /** Whether that is the home folder of whoever runs the server. */
  readonly inHome: boolean;
  /** The branch checked out there, the repository it belongs to and the commit it began from; null without a `worktree_created`. */
  readonly branch: string | null;
  readonly repoRoot: string | null;
  readonly baseCommit: string | null;
  readonly first: number;
  readonly last: number;
  readonly turns: readonly Turn[];
  readonly requests: readonly PermissionRequest[];
  /** The messages it was sent, in log order. */
  readonly prompts: readonly Prompt[];
  readonly ends: readonly LaneEnd[];
  /** The seqs at which an agent session of it ended, whatever became of its shell. */
  readonly agentExits: readonly number[];
  /** The seqs of what it did itself, unlike what was done to it. */
  readonly heard: readonly number[];
  /** Codex tokens are its threads' last running totals, never a sum of settlements. */
  readonly money: readonly Money[];
}

/** A stretch between two neighbouring events of the loaded log; `toSeq` is infinite for one that no event ends. */
export interface Stretch {
  readonly from: number;
  readonly to: number;
  readonly fromSeq: number;
  readonly toSeq: number;
}

export interface FileWrite {
  readonly seq: number;
  readonly at: number;
  readonly worker: string | null;
  /** Relative to the worker's worktree where that is known. */
  readonly path: string;
  /** The path as recorded, which tells two worktrees' copies apart. */
  readonly file: string;
  /** How many different files had been written by then. */
  readonly distinct: number;
}

/**
 * The loaded log folded. Every value in it is immutable, and a later snapshot
 * shares whatever did not change, so identity says what to redraw.
 *
 * Times are the events' own, held to never run backwards: the log is ordered by
 * seq, and a corrected system clock must not put an effect before its cause.
 */
export interface Recording {
  readonly log: LogView;
  /** Whether the log goes back before what is loaded. */
  readonly earlier: boolean;
  /** The time of the first and the last loaded event; both 0 when nothing is loaded. */
  readonly from: number;
  readonly to: number;
  /** The newest instant known: past `to` when the live clock has moved on without a record. */
  readonly now: number;
  /** The newest session name in the loaded log. */
  readonly session: string | null;
  /** In the order the log first names them. */
  readonly lanes: ReadonlyMap<string, Lane>;
  readonly turns: ReadonlyMap<string, Turn>;
  /** By the seq of the request. */
  readonly requests: ReadonlyMap<number, PermissionRequest>;
  /** By the seq of the message. */
  readonly prompts: ReadonlyMap<number, Prompt>;
  readonly ships: ReadonlyMap<string, Ship>;
  /** In log order. */
  readonly moments: readonly Moment[];
  /** Quiet folds: nobody recorded anything. */
  readonly quiet: readonly Stretch[];
  /** History that exists or may exist and is not loaded: never a quiet fold. */
  readonly tears: readonly Stretch[];
  readonly files: readonly FileWrite[];
  /** Dollars over all workers, in log order. */
  readonly spend: readonly {
    readonly seq: number;
    readonly at: number;
    readonly dollars: number;
  }[];
  /**
   * The seqs that name each seq as their cause. An event that names its turn is not among them:
   * the turn holds it, and names its message (`Turn.prompt`).
   */
  readonly effects: ReadonlyMap<number, readonly number[]>;
}

/** How many leading items of a seq-ordered list happened by `seq`. */
export function countTo(items: readonly { readonly seq: number }[], seq: number): number {
  return search(items.length, (i) => (items[i]?.seq ?? Number.POSITIVE_INFINITY) <= seq);
}

/** The number of leading indexes for which `holds`, which must be true up to a point and false after it. */
export function search(length: number, holds: (index: number) => boolean): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (holds(middle)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The first `length` rows of an append-only log. A snapshot keeps its view
 * while the fold goes on appending behind it, so neither copies 50,000 rows.
 */
class LogView implements Iterable<DomainEvent> {
  readonly #rows: readonly DomainEvent[];
  readonly #times: readonly number[];
  readonly length: number;

  constructor(rows: readonly DomainEvent[], times: readonly number[]) {
    this.#rows = rows;
    this.#times = times;
    this.length = rows.length;
  }

  /** The time of the first loaded event; 0 when nothing is loaded. */
  get from(): number {
    return this.#times[0] ?? 0;
  }

  /** The event with exactly this seq. */
  find(seq: number): DomainEvent | undefined {
    const row = this.#rows[this.#upTo(seq) - 1];
    return row?.seq === seq ? row : undefined;
  }

  /** The time of the newest event up to `seq`; the first event's time before that. */
  timeOf(seq: number): number {
    return this.#times[Math.max(0, this.#upTo(seq) - 1)] ?? 0;
  }

  /** The seq of the newest event recorded by `at`; -1 before the first. */
  seqAt(at: number): number {
    const upTo = search(this.length, (i) => (this.#times[i] ?? Number.POSITIVE_INFINITY) <= at);
    return this.#rows[upTo - 1]?.seq ?? -1;
  }

  /** The events from the seq `first` to the seq `last`, both included. */
  *between(first: number, last: number): Generator<DomainEvent, void> {
    const end = this.#upTo(last);
    for (let i = this.#upTo(first - 1); i < end; i++) {
      const row = this.#rows[i];
      if (row !== undefined) yield row;
    }
  }

  *[Symbol.iterator](): Generator<DomainEvent, void> {
    for (let i = 0; i < this.length; i++) {
      const row = this.#rows[i];
      if (row !== undefined) yield row;
    }
  }

  #upTo(seq: number): number {
    return search(this.length, (i) => (this.#rows[i]?.seq ?? Number.POSITIVE_INFINITY) <= seq);
  }
}

/** The model `lane` answered with at the event `seq`, in `turn`; the first one known before any is. */
export function modelAt(
  { models }: Pick<Lane, "models">,
  seq: number,
  turn: string | null,
): string | null {
  const used = models.findLast((use) => use.seq <= seq && (use.turn === null || use.turn === turn));
  return (used ?? models.find((use) => use.turn === null))?.model ?? null;
}

/**
 * Whether a person stopped the agent session that exited at `seq`. The exit
 * itself does not say: the turn that ran does, whose process was ended for that.
 * Of one that was idle nobody knows.
 */
export function wasStopped({ turns, agentExits }: Lane, seq: number): boolean {
  const turn = turns.findLast(({ endSeq }) => endSeq !== null && endSeq < seq);
  if (turn?.outcome !== "cut" || !turn.cancelled || !agentExits.includes(seq)) return false;
  return (turn.endSeq ?? -1) > (agentExits.findLast((exit) => exit < seq) ?? -1);
}

/** Whether part of the log between two times could not be read. */
export function tornIn({ tears }: Recording, from: number, to: number): boolean {
  return tears.some((tear) => tear.from < to && tear.to > from);
}

/** Whether part of the log after the event `seq` could not be read. */
export function tornAfter({ tears }: Recording, seq: number): boolean {
  return (tears.at(-1)?.toSeq ?? -1) > seq;
}

/** Whether some of what a turn did may be missing: events before its first loaded one, or between two of them. */
export function partlyLoaded({ earlier, lanes, tears }: Recording, turn: Turn): boolean {
  const lane = lanes.get(turn.worker);
  if (lane === undefined) return earlier || tears.length > 0;
  const previous = lane.turns[lane.turns.findIndex(({ id }) => id === turn.id) - 1];
  const after = previous?.lastSeq ?? lane.spawn;
  return (
    (earlier && after === null) ||
    tears.some(
      ({ fromSeq, toSeq, to }) =>
        toSeq > (after ?? -1) &&
        fromSeq < (turn.endSeq ?? Number.POSITIVE_INFINITY) &&
        !(turn.startKnown && turn.start >= to),
    )
  );
}

/**
 * Whether `request` was still waiting after event `seq`, at the time `at`. A
 * wait is over before its recorded end, or without one, once its adapter or a
 * person in the chat has answered.
 */
export function isWaiting(request: PermissionRequest, seq: number, at: number): boolean {
  return (
    request.seq <= seq &&
    (request.endSeq === null || request.endSeq > seq) &&
    (request.expires === null || at < request.expires)
  );
}

/**
 * When the wait ended, as far as is known: at the answer, else at the first
 * sign of one in the log. Null when neither is known, as for a sub-agent's
 * request that outlived its worker's turn.
 */
export function waitedUntil({ answeredAt, end, outlived }: PermissionRequest): number | null {
  return answeredAt ?? (outlived ? null : end);
}

// ── The fold ────────────────────────────────────────

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** A record under construction, and the immutable copy last handed out. */
class TurnDraft {
  readonly lane: LaneDraft;
  readonly data: Mutable<Omit<Turn, "calls" | "said" | "requests">>;
  readonly calls: ToolCall[] = [];
  readonly said: Said[] = [];
  readonly requests: number[] = [];
  #published: Turn | null = null;

  constructor(lane: LaneDraft, id: string, outcome: TurnOutcome, seq: number, at: number) {
    this.lane = lane;
    this.data = {
      id,
      worker: lane.id,
      prompt: null,
      outcome,
      cancelled: false,
      seq,
      at,
      start: at,
      startKnown: outcome === "unrecorded",
      lastSeq: seq,
      last: at,
      end: null,
      endSeq: null,
      error: null,
      dollars: null,
      tokens: null,
    };
  }

  /**
   * Must be called with every change: it is what gives the next snapshot a new
   * identity. What comes after its end does not make the turn longer.
   */
  touch(seq: number, at: number): void {
    if (this.data.end === null) {
      this.data.lastSeq = seq;
      this.data.last = at;
    }
    this.#published = null;
    this.lane.touch();
  }

  /** Its worker went on without it. It was last heard when it was. */
  lose(): void {
    this.data.outcome = "lost";
    this.#published = null;
    this.lane.touch();
  }

  publish(): Turn {
    this.#published ??= {
      ...this.data,
      calls: this.calls.slice(),
      said: this.said.slice(),
      requests: this.requests.slice(),
    };
    return this.#published;
  }
}

class LaneDraft {
  readonly id: string;
  readonly first: number;
  last: number;
  name: string | null = null;
  spawn: number | null = null;
  provider: string | null = null;
  tier: string | null = null;
  priced: boolean | null = null;
  root: string | null = null;
  inHome = false;
  branch: string | null = null;
  repoRoot: string | null = null;
  baseCommit: string | null = null;
  chats = false;
  /** Whether an agent session runs: it is a process of its own, which its worker's shell can go before. */
  agent = false;
  kept: Kept = null;
  /** The provider thread its token total belongs to. */
  thread: string | null = null;
  /** Whether its shell exited while its agent ran on. */
  shellGone = false;
  /** The requests that no turn of its own will answer for: a sub-agent's, and one whose turn is not known yet. */
  readonly loose = new Set<number>();
  /** Whether its log says how a question ended: it says when a turn started. */
  recordsEnds = false;
  dollars = 0;
  /** Tokens of its threads before {@link thread}. */
  settledTokens = 0;
  threadTokens = 0;
  readonly turns: TurnDraft[] = [];
  readonly requests: number[] = [];
  readonly prompts: number[] = [];
  readonly ends: LaneEnd[] = [];
  readonly agentExits: number[] = [];
  readonly models: ModelUse[] = [];
  readonly heard: number[] = [];
  readonly money: Money[] = [];
  #published: Lane | null = null;
  #torn = -1;

  constructor(id: string, at: number) {
    this.id = id;
    this.first = at;
    this.last = at;
  }

  touch(): void {
    this.#published = null;
  }

  /** An agent runs: a shell exit recorded before that was known did not end the worker. */
  runs(): void {
    this.agent = true;
    while (this.ends.at(-1)?.how === "exited") {
      this.ends.pop();
      this.shellGone = true;
    }
  }

  /** `torn` is the seq the last tear ends at. */
  #kind(torn: number): Lane["kind"] {
    if (this.provider !== null) return "agent";
    if (this.chats) return "chat";
    // Only an agent is sent a message.
    if (this.turns.length > 0 || this.prompts.length > 0) return "agent";
    return this.spawn === null || torn > this.spawn ? "unknown" : "terminal";
  }

  publish(
    requests: ReadonlyMap<number, PermissionRequest>,
    prompts: ReadonlyMap<number, Prompt>,
    torn: number,
  ): Lane {
    if (torn !== this.#torn) this.#published = null;
    this.#torn = torn;
    this.#published ??= {
      id: this.id,
      name: this.name,
      spawn: this.spawn,
      kind: this.#kind(torn),
      provider: this.provider,
      models: this.models.slice(),
      tier: this.tier,
      priced: this.priced,
      root: this.root,
      inHome: this.inHome,
      branch: this.branch,
      repoRoot: this.repoRoot,
      baseCommit: this.baseCommit,
      first: this.first,
      last: this.last,
      turns: this.turns.map((turn) => turn.publish()),
      requests: this.requests.flatMap((seq) => requests.get(seq) ?? []),
      prompts: this.prompts.flatMap((seq) => prompts.get(seq) ?? []),
      ends: this.ends.slice(),
      agentExits: this.agentExits.slice(),
      heard: this.heard.slice(),
      money: this.money.slice(),
    };
    return this.#published;
  }
}

/** Done to a worker, not by it: no sign that its agent is alive. */
const DONE_TO_IT = new Set([
  "agent_turn_requested",
  "worker_input",
  "worker_state",
  "worker_killed",
  "session_worker_added",
  "session_worker_removed",
  "worktree_created",
  "worktree_removed",
  "ship_progress",
  "ship_settled",
  "commit_created",
]);

/** The worker an event is about: its subject, else whoever sent or caused it. */
export function subjectOf(event: DomainEvent): string | null {
  const { workerId, fromWorker } = fields(event.payload);
  return text(workerId) ?? text(fromWorker) ?? event.originWorker ?? null;
}

/** Tokens a settlement reports: Codex's running thread total, or Claude Code's own turn. */
function tokensOf(usage: unknown): { total: number; running: boolean } | null {
  const use = fields(usage);
  const running = count(fields(use.total).totalTokens);
  if (running !== null) return { total: running, running: true };
  const parts = [
    count(use.input_tokens),
    count(use.cache_creation_input_tokens),
    count(use.cache_read_input_tokens),
    count(use.output_tokens),
  ].filter((part) => part !== null);
  return parts.length > 0
    ? { total: parts.reduce((sum, part) => sum + part, 0), running: false }
    : null;
}

/**
 * Why it is asked. Claude Code says it beside the input, and only that is its own word: what a tool's input
 * holds is the agent's, whatever the field is called. Codex says nothing there, and its own approvals have a
 * reason in the input, which is not told as Codex's word: it is why Codex tries again or asks at all, or else what
 * the model wrote to justify leaving the sandbox, and nothing in the request says which (`WHOSE_WORDS`). A log of
 * 0.14.1 or older may hold the agent's description of its call as the message.
 */
export function reasonOf(tool: string, input: unknown, message: string | null): string | null {
  return message ?? (CODEX_ASKS.has(tool) ? text(fields(input).reason) : null);
}

/** What stands beside a reason that Codex gives, wherever it is shown. */
export const WHOSE_WORDS = "Codex Does Not Say Whose Words These Are";

/** What the agent says of the call it asks for, or a tool is told: never why the provider asks. */
export const descriptionOf = (input: unknown): string | null => text(fields(input).description);

/** What the result of a call says of the question that held it up, or would have. */
export function requestOutcome(failed: boolean, content: unknown): RequestOutcome {
  const result = fields(content);
  if (result.status === "declined") return "denied";
  // A failed command still ran, so it was allowed; Codex records its exit code.
  if (!failed || count(result.exitCode) !== null) return "allowed";
  const words = wordsOf(content) ?? "";
  // Claude Code opens a failed command's result with its exit code. What follows is the command's own.
  if (/^Exit code \d+/i.test(words)) return "allowed";
  if (TIMED_OUT.test(words)) return "timedOut";
  if (DENIED_BY_USER.test(words)) return "denied";
  if (isStoppedRunning(content)) return "allowed";
  return isNeverAnswered(content) ? "abandoned" : "unclear";
}

/** Whether a failed result says that its call was stopped while it ran: what it did until then stands. */
export const isStoppedRunning = (content: unknown): boolean =>
  STOPPED_RUNNING.test(wordsOf(content) ?? "");

/** Whether a failed result says neither that its call began nor that it did not, where it does not say that it was stopped while it ran. */
export const leavesOpen = (content: unknown): boolean => LEAVES_OPEN.test(wordsOf(content) ?? "");

/** Whether a failed result that does not say more says that its call still waited, for an answer or for its turn to run, when it was given up: it never ran. */
const isNeverAnswered = (content: unknown): boolean => {
  const words = wordsOf(content) ?? "";
  return REJECTED.test(words) || LEFT_OUT.test(words);
};

/** Whether a failed result says itself that its call never began, which holds for one that was allowed, too. */
export const isNeverBegun = (content: unknown): boolean => {
  const words = wordsOf(content) ?? "";
  return LEFT_OUT.test(words) || REFUSED_INPUT.test(words);
};

/** Whether a failed result of a tool of Claude Code's own is its word that it did not run the call. From a server the same words are the server's. */
export const isHeldBack = (content: unknown): boolean => {
  const words = wordsOf(content) ?? "";
  return [DENIED_FILE, MOVED_AWAY, HELD_BACK].some((form) => form.test(words));
};

/** Whether a failed result is known to come before its tool wrote anything. */
export const isBeforeWriting = (content: unknown): boolean =>
  LOOKED_ONLY.test(wordsOf(content) ?? "");

/** Whether `error` of a settlement is the scheduler's own: no agent reported anything of the turn. */
export const isReceipt = (error: string | null | undefined): boolean => RECEIPT.test(error ?? "");

/** Whether `error`, the end of a message that never became a turn, leaves open whether an agent began it. */
export const isUnacknowledged = (error: string | null): boolean => UNACKNOWLEDGED.test(error ?? "");

type Settled = Pick<Turn, "seq" | "endSeq" | "error">;

/** Whether a turn is only the receipt for a message: its worker had no session any more, or did not take it. */
export const onlyReceipt = ({ seq, endSeq, error }: Settled): boolean =>
  seq === endSeq && isReceipt(error);

/** Whether a turn is such a receipt and leaves open whether an agent began the message. */
export const mayHaveRun = (turn: Settled): boolean =>
  onlyReceipt(turn) && isUnacknowledged(turn.error);

/** Whether a turn is such a receipt and says that no agent began the message. */
export const neverRan = (turn: Settled): boolean => onlyReceipt(turn) && !mayHaveRun(turn);

/** How the settlement of a turn says that it ended. */
export function turnOutcome(
  status: unknown,
  error: string | null,
  cancelled: boolean,
): "finished" | "interrupted" | "cut" | "failed" {
  if (CUT_OFF.some((words) => error?.startsWith(words))) return "cut";
  if (cancelled) return "interrupted";
  if (status === "ok") return "finished";
  // Rows of a build that did not record a stop say it in words.
  return error !== null && INTERRUPTED.has(error) ? "interrupted" : "failed";
}

const ENDED_BY: ReadonlySet<unknown> = new Set<EndedBy>([
  "user",
  "timeout",
  "turn_cancelled",
  "provider",
  "turn_ended",
  "session_closed",
]);

function isEndedBy(by: unknown): by is EndedBy {
  return ENDED_BY.has(by);
}

/** How a request ended, by its own row; null where the row cannot be read. */
function resolvedOutcome(by: EndedBy, decision: unknown): RequestOutcome | null {
  if (by === "timeout") return "timedOut";
  if (by !== "user") return "abandoned";
  return decision === "deny" ? "denied" : decision === "allow" ? "allowed" : null;
}

/** Whether the log says that nobody allowed what `request` asks. Swarm says why where it declined by itself. */
export function isDenied({ by, outcome, note }: PermissionRequest): boolean {
  if (outcome === "denied" || outcome === "timedOut") return true;
  return outcome === "abandoned" && by !== null && (by !== "provider" || note !== null);
}

/** What tells a request apart: Codex uses an id again in the next turn. */
function askKey(worker: string, turnId: unknown, requestId: unknown): string {
  return JSON.stringify([worker, turnId, requestId]);
}

/** What the feed knows to be missing around the loaded events. */
interface Missing {
  /** Whether what followed the last loaded event could not be read. */
  readonly torn: boolean;
  /** Whether the log goes back before the first one. */
  readonly earlier: boolean;
}

/** Everything folded so far; {@link LogFold} replaces it whole when older events go in front. */
class Folding {
  /** The seq of the last folded event; -1 before the first. */
  lastSeq = -1;
  /** See {@link LogFold.silenceAt}. */
  silenceAt = Number.POSITIVE_INFINITY;
  #rows: DomainEvent[] = [];
  #times: number[] = [];
  #session: string | null = null;
  #lanes = new Map<string, LaneDraft>();
  #turns = new Map<string, TurnDraft>();
  /** Turns without a settlement. */
  #open = new Set<TurnDraft>();
  #requests = new Map<number, PermissionRequest>();
  /** The seq of each request, by {@link askKey}. */
  #asked = new Map<string, number>();
  /** The request each unfinished tool call is held up by, by the call's seq. */
  #heldUp = new Map<number, number>();
  /** The call that a request says it is about, by the request's seq. */
  #about = new Map<number, string>();
  #prompts = new Map<number, Prompt>();
  /** The seq of each message, by its id. */
  #sent = new Map<string, number>();
  #ships = new Map<string, Ship>();
  #moments: Moment[] = [];
  #quiet: Stretch[] = [];
  #tears: Stretch[] = [];
  #files: FileWrite[] = [];
  #distinct = new Set<string>();
  #spend: { readonly seq: number; readonly at: number; readonly dollars: number }[] = [];
  #effects = new Map<number, readonly number[]>();
  #threads = new Map<string, number>();

  /** The loaded events, oldest first: the array itself, which only ever grows. */
  get rows(): readonly DomainEvent[] {
    return this.#rows;
  }

  get tears(): readonly Stretch[] {
    return this.#tears;
  }

  snapshot(clock: number, { torn, earlier }: Missing): Recording {
    const to = this.#times.at(-1) ?? 0;
    const now = Math.max(to, clock);
    const requests = new Map(this.#requests);
    // What became of a message may be in the part that is missing now.
    const prompts = new Map(
      this.#prompts
        .entries()
        .map(([seq, prompt]) => [
          seq,
          torn && prompt.state === "waiting" ? { ...prompt, state: "lost" as const } : prompt,
        ]),
    );
    const tears = this.#tears.slice();
    if (torn) {
      tears.push({ from: to, to: now, fromSeq: this.lastSeq, toSeq: Number.POSITIVE_INFINITY });
    }
    const lastTear = tears.at(-1)?.toSeq ?? -1;
    return {
      earlier,
      log: new LogView(this.#rows, this.#times),
      from: this.#times[0] ?? 0,
      to,
      now,
      session: this.#session,
      moments: this.#momentsAt(now, tears),
      lanes: new Map(
        this.#lanes.entries().map(([id, lane]) => [id, lane.publish(requests, prompts, lastTear)]),
      ),
      turns: new Map(this.#turns.entries().map(([id, turn]) => [id, turn.publish()])),
      requests,
      prompts,
      ships: new Map(this.#ships),
      quiet: this.#quiet.slice(),
      tears,
      files: this.#files.slice(),
      spend: this.#spend.slice(),
      effects: new Map(this.#effects),
    };
  }

  /** The recorded marks, and one where each open turn was last heard before it fell silent. */
  #momentsAt(now: number, tears: readonly Stretch[]): Moment[] {
    this.silenceAt = Number.POSITIVE_INFINITY;
    const silent: Moment[] = [];
    const torn = tears.at(-1)?.toSeq ?? -1;
    for (const { data, requests } of this.#open) {
      // It can have gone on, and ended, in what could not be read.
      if (torn > data.lastSeq) continue;
      // A request with an expiry is answered well before the turn counts as silent.
      const held = requests.some((seq) => {
        const request = this.#requests.get(seq);
        return request?.outcome === "waiting" && request.expires === null;
      });
      if (held) continue;
      if (now - data.last > SILENT_AFTER_MS) {
        const { worker, lastSeq: seq, last: at, id: turn } = data;
        silent.push({ kind: "silent", turn, worker, seq, at, cause: null, by: null });
      } else {
        this.silenceAt = Math.min(this.silenceAt, data.last + SILENT_AFTER_MS);
      }
    }
    if (silent.length === 0) return this.#moments.slice();
    silent.sort((a, b) => a.seq - b.seq);
    const merged: Moment[] = [];
    let next = 0;
    for (const moment of this.#moments) {
      for (let s = silent[next]; s !== undefined && s.seq < moment.seq; s = silent[++next]) {
        merged.push(s);
      }
      merged.push(moment);
    }
    return merged.concat(silent.slice(next));
  }

  /** `torn` says that history right before this event is not loaded. */
  add(event: DomainEvent, torn: boolean): void {
    const { seq } = event;
    if (seq <= this.lastSeq) return;
    const before = this.#times.at(-1);
    const at = Math.max(before ?? 0, event.ts);
    if (before !== undefined && (torn || at - before > FOLD_AFTER_MS)) {
      const stretch = { from: before, to: at, fromSeq: this.lastSeq, toSeq: seq };
      (torn ? this.#tears : this.#quiet).push(stretch);
      // What became of a message may be in what is not loaded.
      if (torn) for (const lane of this.#lanes.values()) this.#lose(lane);
    }
    this.lastSeq = seq;
    this.#rows.push(event);
    this.#times.push(at);

    const { causeSeq } = event;
    const turnId = text(fields(event.payload).turnId);
    if (causeSeq !== undefined) {
      // Everything a turn does names the same message: listed again for each, that copies without end.
      if (turnId === null) {
        this.#effects.set(causeSeq, [...(this.#effects.get(causeSeq) ?? []), seq]);
      }
      this.#turns.get(chatTurnId(causeSeq))?.touch(seq, at);
    }
    const subject = subjectOf(event);
    const lane = subject === null ? null : this.#lane(subject, at);
    const unsent = this.#unsent(event);
    if (lane !== null && unsent === null && !DONE_TO_IT.has(event.type)) lane.heard.push(seq);
    const { originWorker } = event;
    if (originWorker !== undefined && originWorker !== subject) {
      this.#lane(originWorker, at).heard.push(seq);
    }

    if (unsent !== null) this.#notSent(unsent, event, at);
    else if (!this.#record(event, at, lane)) {
      this.#mark(event, at, { kind: "other", type: event.type }, subject);
    }
    const turn = this.#turns.get(turnId ?? "");
    if (turn !== undefined && causeSeq !== undefined) this.#answers(turn, causeSeq);
  }

  /** The message this event ends without a turn, if it does. */
  #unsent({ type, payload }: DomainEvent): Prompt | null {
    if (type !== "agent_turn_settled") return null;
    const { turnId, requestId } = fields(payload);
    if (this.#turns.has(text(turnId) ?? "") || !mayBeUnsent(fields(payload))) return null;
    const prompt = this.#prompts.get(this.#sent.get(text(requestId) ?? "") ?? -1);
    if (prompt === undefined || prompt.state === "started") return null;
    // Its turn may have begun in what could not be read.
    return this.#tears.some((tear) => tear.toSeq > prompt.seq) ? null : prompt;
  }

  #notSent(prompt: Prompt, event: DomainEvent, at: number): void {
    const { error, cancelled } = fields(event.payload);
    this.#prompts.set(prompt.seq, {
      ...prompt,
      state: "unsent",
      end: at,
      endSeq: event.seq,
      error: text(error),
      cancelled: cancelled === true,
    });
    this.#mark(event, at, { kind: "unsent", prompt: prompt.seq }, prompt.worker);
  }

  /** Messages of `lane` that nothing will end any more: all, or those before `seq`. */
  #lose(lane: LaneDraft, before = Number.POSITIVE_INFINITY): void {
    for (const seq of lane.prompts) {
      const prompt = this.#prompts.get(seq);
      if (prompt?.state !== "waiting" || seq >= before) continue;
      this.#prompts.set(seq, { ...prompt, state: "lost" });
      lane.touch();
    }
  }

  /** The start of a turn, and the message it answers. */
  #begin(turn: TurnDraft, { payload, causeSeq }: DomainEvent): void {
    const { data, lane } = turn;
    // Its first event is this one, so it stands where it started.
    data.startKnown = true;
    lane.recordsEnds = true;
    const seq = this.#sent.get(text(fields(payload).requestId) ?? "") ?? causeSeq;
    if (seq !== undefined) this.#answers(turn, seq);
  }

  /** The first cause that a turn's events name is the message it answers. */
  #answers({ data, lane }: TurnDraft, seq: number): void {
    if (data.prompt !== null) return;
    data.prompt = seq;
    // A worker takes its messages in the order the log has them.
    this.#lose(lane, seq);
    const prompt = this.#prompts.get(seq);
    if (prompt === undefined) return;
    this.#prompts.set(seq, { ...prompt, state: "started", turn: data.id });
    lane.touch();
  }

  /** The lane of a worker heard of at `at`. */
  #lane(id: string, at: number): LaneDraft {
    let lane = this.#lanes.get(id);
    if (lane === undefined) {
      lane = new LaneDraft(id, at);
      this.#lanes.set(id, lane);
    }
    lane.last = at;
    lane.touch();
    return lane;
  }

  #mark(event: DomainEvent, at: number, detail: MomentDetail, worker: string | null): void {
    this.#moments.push({
      ...detail,
      seq: event.seq,
      at,
      worker,
      cause: event.causeSeq ?? null,
      by: event.originWorker ?? null,
    });
  }

  /** The CLI turn an event belongs to, which its first event opens. */
  #turn(lane: LaneDraft, id: string, seq: number, at: number): TurnDraft {
    lane.runs();
    let turn = this.#turns.get(id);
    if (turn === undefined) {
      const before = lane.turns.at(-1);
      if (before !== undefined && this.#open.delete(before)) {
        before.lose();
        for (const request of before.requests) this.#giveUp(request, seq, at);
      }
      turn = new TurnDraft(lane, id, "open", seq, at);
      this.#turns.set(id, turn);
      this.#open.add(turn);
      lane.turns.push(turn);
      this.#claim(turn);
    }
    turn.touch(seq, at);
    return turn;
  }

  /** Gives a turn the requests that named it before its first event was loaded. */
  #claim({ data, lane, requests }: TurnDraft): void {
    for (const seq of lane.loose) {
      const request = this.#requests.get(seq);
      if (request === undefined) continue;
      const { threadId, turnId } = fields(request.input);
      if (turnId === data.id) {
        lane.loose.delete(seq);
        requests.push(seq);
        this.#requests.set(seq, { ...request, turn: data.id, subagent: null });
        this.#moments = this.#moments.map((moment) =>
          moment.seq === seq && moment.kind === "asked" ? { ...moment, turn: data.id } : moment,
        );
      } else if (request.subagent === null && this.#tears.every((tear) => tear.fromSeq < seq)) {
        // The worker's own turn would have ended in between, and nothing is missing.
        this.#requests.set(seq, { ...request, subagent: text(threadId) });
      }
    }
  }

  /** Whether the event is understood; one that is not becomes a plain mark. */
  #record(event: DomainEvent, at: number, lane: LaneDraft | null): boolean {
    const { seq } = event;
    const p = fields(event.payload);
    switch (event.type) {
      case "session_created":
        this.#session = text(p.name) ?? this.#session;
        return true;
      case "session_deleted":
      case "session_worker_added":
      case "session_worker_removed":
        return true;
      case "file_written": {
        const path = text(p.path);
        if (path === null) return false;
        const worker = lane?.id ?? null;
        const shown = relativePath(path, lane?.root);
        this.#wrote(path, shown, worker, seq, at);
        this.#mark(event, at, { kind: "file", path: shown }, worker);
        return true;
      }
      default:
        return lane !== null && this.#recordFor(lane, event, at);
    }
  }

  /** The events that are about one worker. */
  #recordFor(lane: LaneDraft, event: DomainEvent, at: number): boolean {
    const { seq } = event;
    const p = fields(event.payload);
    const mark = (detail: MomentDetail): true => {
      this.#mark(event, at, detail, lane.id);
      return true;
    };
    switch (event.type) {
      case "worker_spawned":
        lane.name = text(p.name);
        lane.spawn = seq;
        return mark({ kind: "spawned" });
      case "worktree_created":
        lane.root = text(p.worktreePath);
        lane.inHome = false;
        lane.branch = text(p.branch);
        lane.repoRoot = text(p.repoRoot);
        lane.baseCommit = text(p.baseCommit);
        return true;
      case "worktree_removed":
        lane.kept = KEPT.get(p.disposition) ?? null;
        return true;
      case "worker_killed": {
        // A kill also settles what waited behind the turn that it cut.
        const last = lane.turns.findLast(({ data }) => !onlyReceipt(data))?.data;
        const cut = last?.outcome === "cut" && at - (last.end ?? 0) <= KILL_TEARDOWN_MS;
        const running = last !== undefined && last.outcome === "open";
        lane.ends.push({ how: "killed", seq, at, by: event.originWorker ?? null });
        lane.shellGone = false;
        this.#close(lane, seq, at);
        this.#lose(lane);
        return mark({ kind: "killed", kept: lane.kept, turn: cut || running ? last.id : null });
      }
      case "worker_state": {
        const state = text(p.state);
        if (state === null) return false;
        if (state !== "error") return mark({ kind: "state", state });
        // The state of a shell that ended on its own, a clean `exit` included. An
        // agent session outlives it, and can go on asking and settling.
        if (lane.ends.length === 0) {
          if (lane.agent) lane.shellGone = true;
          else {
            lane.ends.push({ how: "exited", seq, at, by: event.originWorker ?? null });
            this.#close(lane, seq, at);
          }
        }
        return mark({ kind: "exited" });
      }
      case "worker_input":
        return mark({ kind: "input", text: text(p.preview) });
      case "bus_message":
        return mark({
          kind: "message",
          to: text(p.toWorker),
          topic: text(p.topic),
          body: p.payload,
        });
      case "ship_progress":
      case "ship_settled":
      case "commit_created":
        return this.#ship(lane, event, at);
      case "agent_session_started": {
        lane.runs();
        lane.provider = text(p.provider);
        lane.tier = text(p.trustTier);
        const model = text(p.model);
        if (model !== null) lane.models.push({ seq, model, turn: null });
        if (lane.root === null) {
          lane.root = text(p.cwd);
          lane.inHome = p.inHome === true;
        }
        const { nativeCost } = fields(p.capabilities);
        lane.priced = typeof nativeCost === "boolean" ? nativeCost : null;
        const thread = text(p.sessionKey);
        if (thread !== lane.thread) {
          lane.settledTokens += lane.threadTokens;
          lane.threadTokens = 0;
          lane.thread = thread;
        }
        return true;
      }
      case "agent_session_exited": {
        lane.agent = false;
        lane.agentExits.push(seq);
        const cut = this.#close(lane, seq, at);
        this.#lose(lane);
        if (lane.shellGone) {
          lane.shellGone = false;
          lane.ends.push({ how: "exited", seq, at, by: null });
          return mark({ kind: "exited" });
        }
        return cut === null || mark({ kind: "cut", turn: cut });
      }
      case "agent_model_changed": {
        const to = text(p.to);
        if (to === null) return false;
        const from = text(p.from);
        const id = text(p.turnId);
        if (id === null) lane.runs();
        else this.#turn(lane, id, seq, at);
        const once = p.scope === "turn";
        // The start of the session is not loaded: this names what it had till now.
        if (lane.models.length === 0 && from !== null) {
          lane.models.push({ seq: -1, model: from, turn: null });
        }
        lane.models.push({ seq, model: to, turn: once ? id : null });
        return mark({ kind: "model", turn: id, from, to, once, reason: text(p.reason) });
      }
      case "agent_turn_started": {
        const turn = new TurnDraft(lane, chatTurnId(seq), "unrecorded", seq, at);
        this.#turns.set(turn.data.id, turn);
        lane.turns.push(turn);
        lane.chats = true;
        const model = text(p.model);
        if (model !== null && lane.provider === null) lane.models.push({ seq, model, turn: null });
        return mark({ kind: "chat", turn: turn.data.id });
      }
      case "agent_turn_requested":
        return this.#send(lane, event, at);
      case "agent_turn_dispatched": {
        const id = text(p.turnId);
        if (id === null) return false;
        this.#begin(this.#turn(lane, id, seq, at), event);
        return true;
      }
      case "agent_permission_resolved":
        return this.#resolve(lane, event, at);
      case "agent_permission_request": {
        const id = text(p.turnId);
        if (id === null) return false;
        const own = this.#isOwn(lane, id, p);
        lane.runs();
        return this.#ask(lane, own ? this.#turn(lane, id, seq, at) : null, event, at);
      }
      case "agent_tool_result": {
        const id = text(p.turnId);
        if (id === null) return false;
        lane.runs();
        this.#turns.get(id)?.touch(seq, at);
        return this.#returned(lane, event, at);
      }
      case "agent_block":
      case "agent_tool_call":
      case "agent_turn_settled": {
        const id = text(p.turnId);
        return id !== null && this.#step(this.#turn(lane, id, seq, at), event, at);
      }
      default:
        return false;
    }
  }

  /** The events inside a CLI turn. */
  #step(turn: TurnDraft, event: DomainEvent, at: number): boolean {
    const { seq } = event;
    const { lane } = turn;
    const p = fields(event.payload);
    switch (event.type) {
      case "agent_block": {
        const words = p.kind === "text" ? wordsOf(p.content) : null;
        if (words !== null) {
          turn.said.push({ seq, text: words, ...(p.partial === true && { partial: true }) });
        }
        this.#subagentsOver(lane, text(p.kind), p.content, seq, at);
        return true;
      }
      case "agent_tool_call": {
        const id = text(p.toolUseId);
        const name = text(p.name);
        if (id === null || name === null) return false;
        turn.calls.push({
          id,
          seq,
          at,
          end: null,
          endSeq: null,
          name,
          input: p.input,
          failed: false,
        });
        if (SUBAGENT_TOOLS.has(name)) this.#fanOut(turn, event, at);
        this.#adopt(turn, id, seq, name, p.input);
        return true;
      }
      case "agent_turn_settled":
        this.#settle(turn, event, at);
        return true;
      default:
        return false;
    }
  }

  /** What a tool call came back with. */
  #returned(lane: LaneDraft, { seq, payload }: DomainEvent, at: number): boolean {
    const p = fields(payload);
    const id = text(p.toolUseId);
    if (id === null) return false;
    const failed = p.isError === true;
    const turn = this.#turns.get(text(p.turnId) ?? "");
    const calls = turn?.calls ?? [];
    const index = openCall(calls, id, p.content);
    const call = calls[index];
    if (call !== undefined) {
      calls[index] = { ...call, end: at, endSeq: seq, failed };
      if (!failed) {
        for (const path of writtenBy(call.name, call.input)) {
          this.#wrote(path, relativePath(path, lane.root), lane.id, seq, at);
        }
      }
    }
    const request =
      call === undefined ? this.#askedUnloaded(turn, id, p.content) : this.#heldUp.get(call.seq);
    if (call !== undefined) this.#heldUp.delete(call.seq);
    if (request !== undefined) {
      this.#answer(request, requestOutcome(failed, p.content), seq, at);
    }
    return true;
  }

  /** The oldest open request of `turn` that names the call `id`, which is not loaded, and that the result `content` can answer. */
  #askedUnloaded(turn: TurnDraft | undefined, id: string, content: unknown): number | undefined {
    return turn?.requests.find((seq) => {
      const request = this.#requests.get(seq);
      return (
        request?.outcome === "waiting" &&
        request.call === id &&
        request.callSeq === null &&
        mayBeResultOf(request.input, content)
      );
    });
  }

  /** Subagents started while an earlier one of the same turn still runs are one fan-out. */
  #fanOut(turn: TurnDraft, event: DomainEvent, at: number): void {
    const call = event.seq;
    const index = this.#moments.findLastIndex(
      (moment) => moment.kind === "subagents" || moment.seq < turn.data.seq,
    );
    const group = this.#moments[index];
    if (
      group?.kind === "subagents" &&
      group.turn === turn.data.id &&
      turn.calls.some(({ seq, end }) => end === null && group.calls.includes(seq))
    ) {
      this.#moments[index] = { ...group, calls: [...group.calls, call] };
      return;
    }
    const detail = { kind: "subagents", turn: turn.data.id, calls: [call] } as const;
    this.#mark(event, at, detail, turn.lane.id);
  }

  /** A message on its way to `lane`. */
  #send(lane: LaneDraft, { seq, payload }: DomainEvent, at: number): boolean {
    const p = fields(payload);
    const id = text(p.requestId);
    if (id === null) return false;
    this.#sent.set(id, seq);
    this.#prompts.set(seq, {
      seq,
      at,
      worker: lane.id,
      id,
      client: text(p.clientRequestId),
      text: text(p.prompt),
      truncated: p.truncated === true,
      bytes: count(p.promptBytes),
      state: this.#agentGone(lane) ? "lost" : "waiting",
      turn: null,
      end: null,
      endSeq: null,
      error: null,
      cancelled: false,
    });
    lane.prompts.push(seq);
    return true;
  }

  /** Whether the agent of `lane` is known to have exited, and no other to have started since. */
  #agentGone({ agent, agentExits }: LaneDraft): boolean {
    const exit = agentExits.at(-1);
    return !agent && exit !== undefined && this.#tears.every(({ toSeq }) => toSeq <= exit);
  }

  /** Whether the worker's own thread asks; a request that cannot be told yet is not said to. */
  #isOwn(lane: LaneDraft, turnId: string, p: ReturnType<typeof fields>): boolean {
    const thread = CODEX_ASKS.has(text(p.tool) ?? "") ? text(fields(p.input).threadId) : null;
    if (thread === null || this.#turns.get(turnId)?.lane === lane) return true;
    return thread === lane.thread;
  }

  /** `turn` is null when the worker's own thread is not known to ask. */
  #ask(lane: LaneDraft, turn: TurnDraft | null, event: DomainEvent, at: number): boolean {
    const { seq } = event;
    const p = fields(event.payload);
    const tool = text(p.tool);
    if (tool === null) return false;
    const input = fields(p.input);
    const reason = reasonOf(tool, p.input, text(p.message));
    const running = lane.turns.at(-1);
    const during = turn ?? (running?.data.outcome === "open" ? running : null);
    const turnId = during?.data.id ?? null;
    if (p.suggestedDecision === "deny") {
      const detail = { kind: "refused", turn: turnId, tool, input: p.input, reason } as const;
      this.#mark(event, at, detail, lane.id);
      return true;
    }
    const named = askedCall(p);
    if (named !== null) this.#about.set(seq, named);
    // Codex records each call that it asks about. Claude Code does not record a sub-agent's, and a row
    // that names none is tied only by asking for the same tool with the same input (`sameInput`).
    // Claude Code can ask before it lists a call, so one that is over is not it (`#adopt`).
    const calls = turn?.calls.filter(({ end }) => end === null || CODEX_ASKS.has(tool)) ?? [];
    const earlier = turn?.requests.flatMap((one) => this.#requests.get(one) ?? []) ?? [];
    const taken = new Set(earlier.map((one) => one.callSeq ?? -1));
    const denied = new Set(earlier.filter(isDenied).map((one) => one.callSeq ?? -1));
    const held =
      named !== null
        ? namedCall(calls, named, { seq, tool, input: p.input }, taken, denied)
        : turn?.calls.find(
            (called) =>
              called.end === null &&
              called.name === tool &&
              !this.#heldUp.has(called.seq) &&
              sameInput(called.input, p.input, lane.root),
          );
    const call = held?.id ?? (turn === null ? null : text(input.itemId));
    const callSeq = held?.seq ?? null;
    const known = lane.thread !== null || during !== null;
    this.#requests.set(seq, {
      seq,
      requestId: text(p.requestId),
      at,
      worker: lane.id,
      turn: turnId,
      subagent: turn === null && known ? text(input.threadId) : null,
      call,
      callSeq,
      tool,
      input: p.input,
      reason,
      outcome: "waiting",
      end: null,
      endSeq: null,
      expires:
        count(p.expiresAtMs) ??
        ((lane.provider ?? "claude_code") === "claude_code" && !CODEX_ASKS.has(tool)
          ? at + CLAUDE_ASK_EXPIRES_MS
          : null),
      answeredAt: null,
      outlived: false,
      by: null,
      note: null,
    });
    this.#asked.set(askKey(lane.id, p.turnId, p.requestId), seq);
    if (callSeq !== null) this.#heldUp.set(callSeq, seq);
    if (turn === null) lane.loose.add(seq);
    lane.requests.push(seq);
    during?.requests.push(seq);
    during?.touch(seq, at);
    this.#mark(event, at, { kind: "asked", turn: turnId }, lane.id);
    return true;
  }

  /** The recorded end of a request, over whatever was inferred before it. */
  #resolve(lane: LaneDraft, event: DomainEvent, at: number): boolean {
    const p = fields(event.payload);
    const { by } = p;
    if (!isEndedBy(by)) return false;
    const outcome = resolvedOutcome(by, p.decision);
    if (outcome === null) return false;
    const seq = this.#asked.get(askKey(lane.id, p.turnId, p.requestId));
    const request = seq === undefined ? undefined : this.#requests.get(seq);
    // Its request lies before the loaded log.
    if (request === undefined) return true;
    this.#requests.set(request.seq, {
      ...request,
      outcome,
      end: at,
      endSeq: event.seq,
      outlived: false,
      answeredAt: by === "user" ? at : null,
      by,
      note: text(p.note),
    });
    // It stays among the lane's `loose` ones: its turn may still be heard of, and takes it then.
    const turn = this.#turns.get(request.turn ?? "");
    if (turn?.data.outcome === "open") turn.touch(event.seq, at);
    return true;
  }

  /** Ties a tool call to the request that was recorded before it. One of Codex's asks about an earlier one. */
  #adopt(turn: TurnDraft, call: string, callSeq: number, name: string, input: unknown): void {
    for (const seq of turn.requests) {
      const request = this.#requests.get(seq);
      if (request?.outcome !== "waiting" || request.call !== null) continue;
      if (request.subagent !== null) continue;
      const named = this.#about.get(seq);
      const same =
        named === undefined
          ? request.tool === name && sameInput(request.input, input, turn.lane.root)
          : named === call;
      if (!same) continue;
      this.#requests.set(seq, { ...request, call, callSeq });
      this.#heldUp.set(callSeq, seq);
      return;
    }
  }

  #answer(seq: number, outcome: RequestOutcome, endSeq: number, end: number): void {
    const request = this.#requests.get(seq);
    if (request?.outcome !== "waiting") return;
    const outlived = outcome === "unanswered";
    this.#requests.set(seq, { ...request, outcome, end, endSeq, outlived });
  }

  /** A turn of its worker is over, and the request with it unless a sub-agent made it. */
  #giveUp(seq: number, endSeq: number, end: number): void {
    if (this.#requests.get(seq)?.subagent === null) this.#answer(seq, "abandoned", endSeq, end);
  }

  /** Closes the requests of the sub-agents that an item of the worker's own thread reports as over. */
  #subagentsOver(
    lane: LaneDraft,
    kind: string | null,
    content: unknown,
    endSeq: number,
    end: number,
  ): void {
    if (lane.loose.size === 0) return;
    const item = fields(content);
    const states = new Map(Object.entries(fields(item.agentsStates)));
    for (const seq of lane.loose) {
      const thread = text(fields(this.#requests.get(seq)?.input).threadId);
      if (thread === null) continue;
      const status =
        kind === "collabAgentToolCall"
          ? fields(states.get(thread)).status
          : kind === "subAgentActivity" && item.agentThreadId === thread
            ? item.kind
            : null;
      if (SUBAGENT_OVER.has(text(status) ?? "")) this.#gone(lane, seq, endSeq, end);
    }
  }

  /** What asked is gone. A request that had stopped counting as waiting before keeps that time. */
  #gone(lane: LaneDraft, seq: number, endSeq: number, end: number): void {
    lane.loose.delete(seq);
    lane.touch();
    const request = this.#requests.get(seq);
    if (request?.outcome === "unanswered") {
      this.#requests.set(seq, { ...request, outcome: "abandoned" });
    } else this.#answer(seq, "abandoned", endSeq, end);
  }

  #settle(turn: TurnDraft, event: DomainEvent, at: number): void {
    const { data, lane } = turn;
    if (data.end !== null) return;
    const { seq } = event;
    const p = fields(event.payload);
    const length = count(p.durationMs) ?? 0;
    // 0 is the length of a settlement the adapter wrote for a dead process.
    if (length > 0 && !data.startKnown) {
      const previous = lane.turns[lane.turns.indexOf(turn) - 1]?.data;
      const free = previous?.end ?? previous?.last ?? 0;
      data.start = Math.min(data.at, Math.max(free, at - length));
      data.startKnown = true;
    }
    data.error = text(p.error);
    data.cancelled = p.cancelled === true;
    const outcome = turnOutcome(p.status, data.error, data.cancelled);
    this.#end(turn, outcome, seq, at);
    this.#charge(turn, count(p.costUsd), tokensOf(p.usage), seq, at);
    this.#mark(event, at, { kind: outcome, turn: data.id }, lane.id);
  }

  #charge(
    { data, lane }: TurnDraft,
    dollars: number | null,
    tokens: ReturnType<typeof tokensOf>,
    seq: number,
    at: number,
  ): void {
    if (dollars === null && tokens === null) return;
    if (tokens?.running) {
      // A thread resumed by another worker goes on counting from where it was.
      const before = lane.thread === null ? null : (this.#threads.get(lane.thread) ?? 0);
      data.tokens = before === null ? null : Math.max(0, tokens.total - before);
      if (lane.thread !== null) this.#threads.set(lane.thread, tokens.total);
      lane.threadTokens = tokens.total;
    } else if (tokens !== null) {
      data.tokens = tokens.total;
      lane.settledTokens += tokens.total;
    }
    data.dollars = dollars;
    lane.dollars += dollars ?? 0;
    lane.money.push({
      seq,
      at,
      dollars: lane.dollars,
      tokens: lane.settledTokens + lane.threadTokens,
    });
    if (dollars !== null) {
      this.#spend.push({ seq, at, dollars: (this.#spend.at(-1)?.dollars ?? 0) + dollars });
    }
  }

  #end(turn: TurnDraft, outcome: TurnOutcome, seq: number, at: number): void {
    turn.touch(seq, at);
    turn.data.outcome = outcome;
    turn.data.end = at;
    turn.data.endSeq = seq;
    this.#open.delete(turn);
    for (const request of turn.requests) this.#giveUp(request, seq, at);
    for (const request of turn.lane.loose) {
      if (outcome === "cut") this.#gone(turn.lane, request, seq, at);
      // Rows of a build that did not record how a question ended.
      else if (!turn.lane.recordsEnds) this.#answer(request, "unanswered", seq, at);
    }
  }

  /** The worker or its agent is gone, and so is whatever it had open; the turn that cut off, if any. */
  #close(lane: LaneDraft, seq: number, at: number): string | null {
    let cut: string | null = null;
    for (const turn of lane.turns) {
      if (turn.data.outcome !== "open") continue;
      cut = turn.data.id;
      this.#end(turn, "cut", seq, at);
    }
    for (const request of lane.loose) this.#gone(lane, request, seq, at);
    return cut;
  }

  #ship(lane: LaneDraft, event: DomainEvent, at: number): boolean {
    const { seq } = event;
    const p = fields(event.payload);
    if (event.type === "commit_created") {
      const sha = text(p.sha);
      if (sha === null) return false;
      // The event does not name its ship. The step before it said the commit; without that it is
      // the newest one still open, because a crash leaves an older one open for good.
      const open = this.#ships
        .values()
        .filter((one) => one.worker === lane.id && one.end === null)
        .toArray();
      const ship =
        open.findLast((one) => one.sha === sha) ?? open.findLast((one) => one.sha === null);
      if (ship !== undefined) this.#ships.set(ship.id, { ...ship, commit: seq, sha });
      const detail = { kind: "commit", ship: ship?.id ?? null, sha } as const;
      this.#mark(event, at, { ...detail, from: count(p.seqFrom), to: count(p.seqTo) }, lane.id);
      return true;
    }
    const id = text(p.shipId);
    if (id === null) return false;
    const ship = this.#ships.get(id) ?? {
      id,
      worker: lane.id,
      seq,
      at,
      end: null,
      endSeq: null,
      ok: null,
      commit: null,
      sha: null,
      step: null,
      pushedRef: null,
      url: null,
      error: null,
    };
    if (event.type === "ship_progress") {
      const name = text(p.step);
      const { status } = p;
      const says = status === "running" || status === "ok" || status === "error";
      // A row that comes after the receipt opens nothing again.
      const step: ShipStep | null =
        ship.end === null && name !== null && says ? { name, status, at } : null;
      const done = step?.status === "ok" ? text(p.detail) : null;
      this.#ships.set(id, {
        ...ship,
        step: step ?? ship.step,
        sha: (step?.name === "commit" ? done : null) ?? ship.sha,
        pushedRef: (step?.name === "push" ? done : null) ?? ship.pushedRef,
      });
      return true;
    }
    const ok = p.status === "ok";
    const error = fields(p.error);
    this.#ships.set(id, {
      ...ship,
      end: at,
      endSeq: seq,
      ok,
      sha: text(p.commitSha) ?? ship.sha,
      pushedRef: text(p.pushedRef) ?? ship.pushedRef,
      url: text(p.prUrl),
      error: ok
        ? null
        : {
            kind: text(error.kind),
            message: text(error.message),
            remedy: text(error.remedy),
            output: text(error.output),
          },
    });
    this.#mark(event, at, { kind: ok ? "shipped" : "shipFailed", ship: id }, lane.id);
    return true;
  }

  #wrote(file: string, path: string, worker: string | null, seq: number, at: number): void {
    this.#distinct.add(file);
    this.#files.push({ seq, at, worker, path, file, distinct: this.#distinct.size });
  }
}

/** The tool call that a `called` or a `result` moment is of. */
export function callAt(
  recording: Recording,
  { turn, seq }: Extract<Moment, { kind: "called" | "result" }>,
): ToolCall | undefined {
  return recording.turns.get(turn)?.calls.find((call) => call.seq === seq || call.endSeq === seq);
}

/**
 * Folds the log event by event and hands out snapshots. The feed owns one and
 * decides when to spend the time; {@link foldLog} is the same in one step.
 */
export class LogFold {
  #folding = new Folding();

  get length(): number {
    return this.#folding.rows.length;
  }

  /** The seq of the last folded event; -1 before the first. */
  get lastSeq(): number {
    return this.#folding.lastSeq;
  }

  /**
   * When the next open turn falls silent, as of the last snapshot: from then on
   * a new snapshot differs although nothing was recorded.
   */
  get silenceAt(): number {
    return this.#folding.silenceAt;
  }

  /**
   * Folds newer events, in seq order. One at or before the last is already in
   * and is skipped. `torn` says that what lies between is not loaded.
   */
  append(events: Iterable<DomainEvent>, torn = false): void {
    const { lastSeq } = this;
    for (const event of events) this.#folding.add(event, torn && this.lastSeq === lastSeq);
  }

  /**
   * Puts older events in front, yielding between slices of `size` events so the
   * caller can give the thread back. The log is folded again from its new
   * start, because an earlier event changes what later ones mean (a name, a
   * tool call's start, a thread's token total). Until the last slice this fold
   * still answers with the log it had; nothing may be appended before then.
   */
  *prepend(events: readonly DomainEvent[], size: number): Generator<void, void> {
    yield* this.#refold([events, this.#folding.rows], Number.POSITIVE_INFINITY, size);
  }

  /**
   * Puts `events`, which are all that the log holds after the seq `after`, in their places among
   * the ones that are here, and closes the tears there. It yields as {@link prepend} does.
   */
  *mend(events: readonly DomainEvent[], after: number, size: number): Generator<void, void> {
    const { rows, tears } = this.#folding;
    const here = new Set(rows.map(({ seq }) => seq));
    const missing = events.filter(({ seq }) => seq > after && !here.has(seq));
    if (missing.length === 0 && tears.every(({ toSeq }) => toSeq <= after)) return;
    const all = [...rows, ...missing].sort((a, b) => a.seq - b.seq);
    yield* this.#refold([all], after, size);
  }

  /** Folds `parts` in place of what is here, without the tears that end after the seq `closed`. */
  *#refold(
    parts: readonly Iterable<DomainEvent>[],
    closed: number,
    size: number,
  ): Generator<void, void> {
    const torn = new Set(
      this.#folding.tears.filter(({ toSeq }) => toSeq <= closed).map(({ toSeq }) => toSeq),
    );
    const next = new Folding();
    let left = size;
    for (const part of parts) {
      for (const event of part) {
        next.add(event, torn.has(event.seq));
        left -= 1;
        if (left === 0) {
          left = size;
          yield;
        }
      }
    }
    this.#folding = next;
  }

  /** The recording as it stands, `clock` being the newest time known from anywhere. */
  snapshot(clock = 0, { torn = false, earlier = false }: Partial<Missing> = {}): Recording {
    return this.#folding.snapshot(clock, { torn, earlier });
  }
}

/** Folds a whole log at once. */
export function foldLog(events: Iterable<DomainEvent>, clock?: number): Recording {
  const fold = new LogFold();
  fold.append(events);
  return fold.snapshot(clock);
}

/** The id a chat turn is folded under: the log gives it none, only its start's seq. */
function chatTurnId(seq: number): string {
  return `chat:${seq}`;
}
