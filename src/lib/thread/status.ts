// What a thread is doing, one state each, from the log and the live session.
// Pure, and never from `Worker.state`: that is its shell's.

import {
  isWaiting,
  type Lane,
  type PermissionRequest,
  SILENT_AFTER_MS,
  type ToolCall,
  type Turn,
} from "#lib/recorder/recording";
import type { LiveSession } from "#lib/thread/live";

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
  /** Seqs of requests answered in this window, in either frame, whose answer the log does not hold yet. */
  readonly answered: ReadonlySet<number>;
  /** When text last streamed in: the fold does not hear deltas. */
  readonly streamedAt: number | null;
  readonly queued: { readonly count: number; readonly since: number } | null;
  readonly seenSeq: number;
  /** Children the open call waits on: empty until a cause is recorded. */
  readonly waitingOn: readonly string[];
  readonly now: number;
}

/** No event says that a provider's limit was reached, only its words do. */
const LIMIT_WORDS = /\b(?:usage limit|rate limit(?:ed)?|quota)\b/i;

/** The oldest question a person can answer now, from the log or from the server's own list. */
function openRequest({ lane, session, answered, now }: StatusInput): PermissionRequest | null {
  // What such a session reports was decided already: nobody can answer it.
  if (session?.capabilities.interactivePermissions === false) return null;
  const listed = session?.openPermissions;
  const open = (lane?.requests ?? []).filter(
    (request) =>
      isWaiting(request, Number.POSITIVE_INFINITY, now) &&
      !answered.has(request.seq) &&
      (listed === undefined ||
        listed.some(({ requestId, seq }) =>
          seq === null ? requestId === request.requestId : seq === request.seq,
        )),
  );
  for (const { seq, expiresAtMs = null, ...asked } of listed ?? []) {
    if (seq === null || answered.has(seq) || open.some((known) => known.seq === seq)) continue;
    if (expiresAtMs !== null && now >= expiresAtMs) continue;
    // Closed in the log after the list was made.
    if (lane?.requests.some((known) => known.seq === seq && known.endSeq !== null)) continue;
    open.push({
      seq,
      requestId: asked.requestId,
      at: asked.askedAtMs,
      worker: session?.workerId ?? lane?.id ?? "",
      turn: asked.turnId,
      subagent: null,
      call: null,
      tool: asked.tool,
      input: asked.input,
      reason: asked.message ?? null,
      outcome: "waiting",
      end: null,
      endSeq: null,
      outlived: false,
      expires: expiresAtMs,
      answeredAt: null,
    });
  }
  return open.toSorted((a, b) => a.seq - b.seq)[0] ?? null;
}

/** The first that holds: a question, how the last turn went, what is asked for next, then how it rests. */
export function threadStatus(input: StatusInput): ThreadStatus {
  const { lane, alive, streamedAt, queued, seenSeq, waitingOn, now } = input;
  const turn = lane?.turns.at(-1) ?? null;
  const end = lane?.ends.at(-1);
  const request = alive === false || end?.how === "killed" ? null : openRequest(input);
  if (request !== null) {
    return { kind: "needs_you", since: request.at, request, deadline: request.expires };
  }
  if (turn !== null && end?.how !== "killed") {
    const { outcome, error, endSeq, lastSeq } = turn;
    if (outcome === "failed" || outcome === "cut") {
      const since = turn.end ?? turn.last;
      if (LIMIT_WORDS.test(error ?? "")) return { kind: "limited", since, turn, resetsAt: null };
      if ((endSeq ?? lastSeq) > seenSeq) return { kind: "failed", since, turn };
    }
  }
  if (turn?.outcome === "open") {
    const heard = Math.max(turn.last, streamedAt ?? 0);
    if (alive === false || now - heard > SILENT_AFTER_MS) {
      return { kind: "silent", since: heard, turn };
    }
    if (waitingOn.length > 0) return { kind: "waiting", since: turn.start, turn, on: waitingOn };
    const call = turn.calls.findLast(({ end: done }) => done === null) ?? null;
    return { kind: "working", since: turn.start, sinceKnown: turn.startKnown, turn, call };
  }
  if (queued !== null) return { kind: "queued", ...queued };
  if (turn?.outcome === "finished" && (turn.endSeq ?? turn.lastSeq) > seenSeq) {
    return { kind: "finished", since: turn.end ?? turn.last, turn };
  }
  if (end?.how === "killed") return { kind: "stopped", since: end.at, by: end.by };
  if (turn?.outcome === "interrupted") {
    return { kind: "stopped", since: turn.end ?? turn.last, by: null };
  }
  const since = turn?.end ?? turn?.last ?? lane?.last ?? now;
  if (alive === false) return { kind: "ended", since };
  // What is loaded may begin after its first turn.
  if (turn === null && (lane === null || lane.spawn !== null)) return { kind: "new", since };
  return { kind: "idle", since };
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
