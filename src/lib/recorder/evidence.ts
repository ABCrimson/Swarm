// What is known of a tool call: one reader for the log, for the live chat of
// this window and for the Recorder. A provider lists calls before it begins
// them, and which it runs side by side is its own affair, so a call is said to
// run only where that follows from what was recorded. Pure.

import type { PermissionDecision } from "#lib/agent-events";
import {
  CODEX_ASKS,
  type PermissionRequest,
  requestOutcome,
  type ToolCall,
} from "#lib/recorder/recording";

/**
 * What is known of the question that a call was held up by. `denied`: nobody allowed it.
 * `untold`: it is over, and nothing says how it was answered.
 */
export type QuestionState = "open" | "allowed" | "denied" | "untold";

/** A call of a turn, with all that tells what became of it. */
export interface KnownCall {
  readonly call: ToolCall;
  /** What came back, read only when it is asked for. */
  readonly result: () => unknown;
  /** Null where no question about it is known. */
  readonly asked: QuestionState | null;
}

/**
 * What became of a call. `ran` has a result, and `began` has none. `requested`: nobody knows whether
 * it began, with a result or without one. `held`: its question is open, and stands for it.
 */
export type CallState = "ran" | "notRun" | "began" | "requested" | "held";

/** The ends of a request that do not say what was answered. There the word of the window that answered stands. */
const UNSAID: ReadonlySet<PermissionRequest["outcome"]> = new Set([
  "waiting",
  "abandoned",
  "unanswered",
  "unclear",
]);

/** What `answer`, sent from this window, says of `request` where the log does not say how it ended; null where it adds nothing. */
export const answerFor = (
  { outcome, by }: PermissionRequest,
  answer: PermissionDecision | null,
): PermissionDecision | null => (by === null && UNSAID.has(outcome) ? answer : null);

/** What the log, and else the `answer` of this window, says of the question `request`; null where only the result of its call does. */
export function askedOf(
  request: PermissionRequest,
  answer: PermissionDecision | null,
): QuestionState | null {
  const { by, outcome } = request;
  const sent = answerFor(request, answer);
  if (outcome === "allowed" || sent === "allow") return "allowed";
  if (outcome === "denied" || outcome === "timedOut" || sent === "deny") return "denied";
  if (outcome === "waiting") return "open";
  if (outcome === "unclear") return null;
  return by === null || by === "provider" ? "untold" : "denied";
}

/** The tools of Claude Code that only read. It runs those side by side. */
const ONLY_READS: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "WebFetch", "WebSearch"]);

/** How Claude Code names a tool of an MCP server, which writes its own results. */
const OF_A_SERVER = "mcp__";

/** What the result of a call says of it. Its question decides only where the words of a failure do not. */
function resulted({ call, result, asked }: KnownCall): CallState {
  const outcome = requestOutcome(call.failed, result());
  if (outcome === "allowed") return "ran";
  // An older Claude Code writes the words of a refusal for a call that it stopped while it ran, too.
  if (asked === "allowed") return "ran";
  if (asked === "denied") return "notRun";
  if (outcome === "unclear") return "ran";
  // A server can write the words of a refusal after it did the work: without a question they prove nothing.
  return asked === null && call.name.startsWith(OF_A_SERVER) ? "requested" : "notRun";
}

/**
 * What became of each of `calls`, which are those of one turn in their order. One without a result
 * has begun only if `provider` reports calls as they start, as Codex does, if it is the first that has
 * none, or if it and all before it that have none only read and wait for no answer.
 */
export function callStates(calls: readonly KnownCall[], provider: string | null): CallState[] {
  let first = true;
  let onlyReads = true;
  return calls.map((known) => {
    const { call, asked } = known;
    if (call.end !== null) return resulted(known);
    onlyReads &&= ONLY_READS.has(call.name) && (asked === null || asked === "allowed");
    const begun = provider === "codex" || CODEX_ASKS.has(call.name) || first || onlyReads;
    first = false;
    if (asked === "open") return "held";
    if (asked === "denied") return "notRun";
    return begun && asked !== "untold" ? "began" : "requested";
  });
}
