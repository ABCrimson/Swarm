// What a thread is doing, one state each, from the log and the live session.
// Pure, and never from `Worker.state`: that is its shell's.

import {
  type Lane,
  type PermissionRequest,
  reasonOf,
  SILENT_AFTER_MS,
  type ToolCall,
  type Turn,
} from "#lib/recorder/recording";
import { isAsk, type LiveSession, replaces, unloggedSeq } from "#lib/thread/live";

export type ThreadStatus =
  /** `deadline`: when the provider answers by itself; null when it waits. */
  | {
      readonly kind: "needs_you";
      readonly since: number;
      readonly request: PermissionRequest;
      readonly deadline: number | null;
    }
  | { readonly kind: "failed"; readonly since: number; readonly turn: Turn }
  /** `resetsAt` stays null until an event carries it; the provider's words are in `turn.error`. */
  | {
      readonly kind: "limited";
      readonly since: number;
      readonly turn: Turn;
      readonly resetsAt: number | null;
    }
  /** `sinceKnown` is false while `since` is only the first event heard. */
  | {
      readonly kind: "working";
      readonly since: number;
      readonly sinceKnown: boolean;
      readonly turn: Turn | null;
      readonly call: ToolCall | null;
    }
  | {
      readonly kind: "waiting";
      readonly since: number;
      readonly turn: Turn;
      readonly on: readonly string[];
    }
  | { readonly kind: "queued"; readonly since: number; readonly count: number }
  | { readonly kind: "finished"; readonly since: number; readonly turn: Turn }
  | { readonly kind: "silent"; readonly since: number; readonly turn: Turn | null }
  | { readonly kind: "stopped"; readonly since: number; readonly by: string | null }
  | { readonly kind: "new" | "idle" | "ended"; readonly since: number };

export type StatusKind = ThreadStatus["kind"];

/** Most urgent first: the order of the rail, of Home and of a family's one mark. */
export const URGENCY: readonly StatusKind[] = [
  "needs_you",
  "failed",
  "limited",
  "working",
  "waiting",
  "queued",
  "finished",
  "silent",
  "stopped",
  "new",
  "idle",
  "ended",
];

export interface StatusInput {
  /** Null for a live worker the loaded log does not name. */
  readonly lane: Lane | null;
  /** Null until `list_workers` has answered: nothing is called ended on that. */
  readonly alive: boolean | null;
  /** Null when the server's list does not name one; undefined when no list has answered. */
  readonly session: LiveSession | null | undefined;
  /** When each request was answered in this window, in either frame, by its seq; infinite while the answer is on its way. */
  readonly answered: ReadonlyMap<number, number>;
  /** Seqs of the requests that this window's agent chat still offers. */
  readonly openInChat: ReadonlySet<number>;
  /** When text last streamed in: the fold does not hear deltas. */
  readonly streamedAt: number | null;
  /** The messages that wait for their turn, and since when the oldest does. */
  readonly queued: { readonly count: number; readonly since: number } | null;
  /** The turn that the live session runs. The log holds it once something of it is recorded, which streamed text is not. */
  readonly running: { readonly turn: string; readonly since: number } | null;
  readonly seenSeq: number;
  /** The children that the open call says it waits for; empty when it names none. */
  readonly waitingOn: readonly string[];
  readonly now: number;
}

/**
 * No event says that an account's limit was reached, only the provider's words
 * do. A full disk, a context or a file that is too long, and a server that is
 * busy ("not your usage limit") are none.
 */
const LIMIT_WORDS = new RegExp(
  [
    String.raw`\b(?:hit|reached) your (?:[\w.'’-]+ ){0,3}(?<!\b(?:context|window|size) )limit\b`,
    String.raw`\b(?:usage|session|weekly|\d+-hour) limit reached\b`,
    String.raw`\b(?:fable|opus|sonnet|haiku)(?: [\d.]+)? limit reached\b`,
    String.raw`\bout of (?:extra )?usage\b`,
    String.raw`\brate limit(?:ed| reached| exceeded)\b`,
    String.raw`\bquota exceeded\. check your plan\b`,
  ].join("|"),
  "i",
);

/** Whether `error` says that an account's limit ended the turn. */
export const isLimit = (error: string | null): boolean => LIMIT_WORDS.test(error ?? "");

const past = (deadline: number | null, now: number): boolean =>
  deadline !== null && now >= deadline;

/** Whether the log leaves `request` of `lane` open, as far as it can: a sub-agent's may outlive its worker's turn. */
function asksStill(request: PermissionRequest, lane: Lane, input: StatusInput): boolean {
  const { session, openInChat, now } = input;
  const { seq, outcome, call, expires, endSeq } = request;
  if (outcome !== "waiting" && outcome !== "unanswered") return false;
  // After the machine slept the clock is ahead of the adapter's timer. Its denial would be the call's result.
  if (past(expires, now) && !(call !== null && openInChat.has(seq))) return false;
  const listed = session?.openPermissions;
  if (listed !== undefined) return listed.some((ask) => isAsk(ask, request));
  // The worker's next turn is the sign that a person has been there (`needs`, digest.ts).
  return outcome === "waiting" || openInChat.has(seq) || lane.turns.at(-1)?.endSeq === endSeq;
}

/** The oldest question a person can answer now, from the log or from the server's own list. */
function openRequest(input: StatusInput): PermissionRequest | null {
  const { lane, session, answered, now } = input;
  // What such a session reports was decided already: nobody can answer it.
  if (session?.capabilities.interactivePermissions === false) return null;
  const listed = session?.openPermissions ?? [];
  const recorded = lane?.requests ?? [];
  const open = lane === null ? [] : recorded.filter((request) => asksStill(request, lane, input));
  for (const asked of listed) {
    const { expiresAtMs = null } = asked;
    // What the log holds of one was asked above.
    if (recorded.some((known) => isAsk(asked, known)) || past(expiresAtMs, now)) continue;
    const worker = session?.workerId ?? lane?.id ?? "";
    open.push({
      // The log may not have written it yet, and the provider waits all the same.
      seq: asked.seq ?? unloggedSeq(asked, worker),
      requestId: asked.requestId,
      at: asked.askedAtMs,
      worker,
      turn: asked.turnId,
      subagent: null,
      call: null,
      callSeq: null,
      tool: asked.tool,
      input: asked.input,
      reason: reasonOf(asked.tool, asked.input, asked.message ?? null),
      outcome: "waiting",
      end: null,
      endSeq: null,
      outlived: false,
      expires: expiresAtMs,
      answeredAt: null,
      by: null,
      note: null,
    });
  }
  // An answer names the id, and Codex counts from 0 again in every process: an
  // older request with the id of a newer one is of a process that is gone.
  const again = (request: PermissionRequest): boolean =>
    request.requestId !== null &&
    (recorded.some(({ seq, requestId }) => requestId === request.requestId && seq > request.seq) ||
      listed.some((ask) => replaces(ask, request)));
  return (
    open
      .filter((request) => !answered.has(request.seq) && !again(request))
      .toSorted((a, b) => a.seq - b.seq)[0] ?? null
  );
}

/** Since when the live session runs a turn that `lane` holds nothing of; null when it runs none. */
function startedUnrecorded({ lane, alive, running }: StatusInput): number | null {
  if (running === null || alive === false || lane?.ends.at(-1)?.how === "killed") return null;
  return lane?.turns.some(({ id }) => id === running.turn) ? null : running.since;
}

/** The first that holds: a question, how the last turn went, what is asked for next, then how it rests. */
export function threadStatus(input: StatusInput): ThreadStatus {
  const { lane, alive, answered, streamedAt, queued, running, seenSeq, waitingOn, now } = input;
  const turn = lane?.turns.at(-1) ?? null;
  const end = lane?.ends.at(-1);
  // A worker whose shell exited stays in the list of workers.
  const over = alive === false || end?.how === "exited";
  const request = alive === false || end?.how === "killed" ? null : openRequest(input);
  if (request !== null) {
    const deadline = past(request.expires, now) ? null : request.expires;
    return { kind: "needs_you", since: request.at, request, deadline };
  }
  const started = startedUnrecorded(input);
  if (started !== null) {
    return { kind: "working", since: started, sinceKnown: true, turn: null, call: null };
  }
  if (turn !== null && end?.how !== "killed") {
    const { outcome, error, endSeq, lastSeq } = turn;
    // A person stopped it, and its process had to be ended for that: nothing failed.
    if (outcome === "failed" || (outcome === "cut" && !turn.cancelled)) {
      const since = turn.end ?? turn.last;
      const unseen = (endSeq ?? lastSeq) > seenSeq;
      // It stays until the next turn, which a thread that is over does not have.
      if (isLimit(error) && (unseen || !over)) {
        return { kind: "limited", since, turn, resetsAt: null };
      }
      if (unseen) return { kind: "failed", since, turn };
    }
  }
  if (turn?.outcome === "open") {
    // The turn goes on from an answer, which is no event.
    const answers = (lane?.requests ?? []).flatMap(({ seq, turn: of }) =>
      of === turn.id ? (answered.get(seq) ?? []) : [],
    );
    const heard = Math.min(now, Math.max(turn.last, streamedAt ?? 0, ...answers));
    if (alive === false || now - heard > SILENT_AFTER_MS) {
      return { kind: "silent", since: heard, turn };
    }
    if (waitingOn.length > 0) return { kind: "waiting", since: turn.start, turn, on: waitingOn };
    const call = turn.calls.findLast(({ end: done }) => done === null) ?? null;
    // The session heard of the turn before its first block was recorded.
    const begun = running?.turn === turn.id ? running.since : null;
    const since = Math.min(turn.start, begun ?? turn.start);
    return { kind: "working", since, sinceKnown: turn.startKnown || begun !== null, turn, call };
  }
  // A queue goes with its worker.
  if (queued !== null && alive !== false) return { kind: "queued", ...queued };
  if (turn?.outcome === "finished" && (turn.endSeq ?? turn.lastSeq) > seenSeq) {
    return { kind: "finished", since: turn.end ?? turn.last, turn };
  }
  if (end?.how === "killed") return { kind: "stopped", since: end.at, by: end.by };
  if (turn?.outcome === "interrupted" || (turn?.outcome === "cut" && turn.cancelled)) {
    return { kind: "stopped", since: turn.end ?? turn.last, by: null };
  }
  const since = turn?.end ?? turn?.last ?? lane?.last ?? now;
  // Of one that the loaded log says nothing of nobody can say when.
  if (over) return { kind: "ended", since: lane === null ? 0 : since };
  // What is loaded may begin after its first turn.
  if (turn === null && (lane === null || lane.spawn !== null)) return { kind: "new", since };
  return { kind: "idle", since };
}

/** What only the server can say, as long as it is heard. */
const RUNS: ReadonlySet<StatusKind> = new Set(["working", "waiting"]);

/** `kind` as it can be said while the server is away: what ran then may be over by now. */
export const heardKind = (kind: StatusKind, isAway: boolean): StatusKind =>
  isAway && RUNS.has(kind) ? "silent" : kind;

/**
 * `status` as it can be said while the server is away; `heardAt` is when it was heard last, 0 when this window
 * never did, and null while it is there. For words and marks alone: a thread keeps its place and what can be
 * done with it, or the list would jump at every loss.
 */
export function lastHeard(status: ThreadStatus, heardAt: number | null): ThreadStatus {
  if (heardAt === null || !RUNS.has(status.kind)) return status;
  const turn = "turn" in status ? status.turn : null;
  return { kind: "silent", since: Math.max(status.since, heardAt), turn };
}

export function mostUrgent(kinds: Iterable<StatusKind>): StatusKind {
  const present = new Set(kinds);
  return URGENCY.find((kind) => present.has(kind)) ?? "idle";
}

/** How soon to look again at a turn that only its streamed text keeps from being silent. */
const LOOK_AGAIN_MS = 60_000;

/** The next instant at which time alone changes a status: one timer for all threads. */
export function nextChange(statuses: Iterable<ThreadStatus>, now: number): number | null {
  let next = Number.POSITIVE_INFINITY;
  for (const status of statuses) {
    if (status.kind === "needs_you" && status.deadline !== null) {
      next = Math.min(next, status.deadline);
    } else if (status.kind === "working" || status.kind === "waiting") {
      const silent = (status.turn?.last ?? status.since) + SILENT_AFTER_MS + 1;
      next = Math.min(next, silent > now ? silent : now + LOOK_AGAIN_MS);
    }
  }
  return Number.isFinite(next) ? Math.max(next, now) : null;
}
