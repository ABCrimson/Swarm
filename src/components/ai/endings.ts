// What the rows of an agent chat came to. The log says how a turn and a question
// ended; a tool call and a message of this window have no ending of their own,
// so theirs follows from it here.

import type { AgentTurnSettledPayload } from "#lib/agent-events";
import type { AgentTranscriptItem, PermissionItem } from "#store/agent-sessions";

type CallItem = Extract<AgentTranscriptItem, { kind: "tool_call" }>;

/**
 * What became of a call that neither runs nor has a result to go by.
 * `not_run`: it needed an answer that never allowed it; `stopped`: a person
 * stopped its turn; `unknown`: its turn or its session is over, and the log
 * does not say what it came to.
 */
type CallEnding = "not_run" | "stopped" | "unknown";

export interface Endings {
  /** By the id of the tool call's row. One that is not here runs, or its result says it all. */
  readonly calls: ReadonlyMap<string, CallEnding>;
  /** The ids of the user bubbles whose failure is that a person stopped them. */
  readonly stopped: ReadonlySet<string>;
  /** The turn ids of the stopped settles that ended a message before it was sent. */
  readonly neverSent: ReadonlySet<string>;
}

/** How the backend's own words for a message that a kill, a stop or a close overtook end. */
const OVERTAKEN = /Before (?:This Message|It) Was Sent$/;

/** Whether a question ended without anybody allowing what it asked. One the provider withdrew may have been settled elsewhere. */
function neverAllowed({ by, state }: PermissionItem): boolean {
  if (by === "user") return state === "deny";
  return by !== undefined && by !== "provider";
}

/** Whether `ask` is about `call`: Codex names it; a Claude Code question has the same tool and input. */
function isAbout({ payload: ask }: PermissionItem, { payload: call }: CallItem): boolean {
  const { input } = ask;
  if (typeof input === "object" && input !== null && "itemId" in input) {
    return input.itemId === call.toolUseId;
  }
  return ask.tool === call.name && JSON.stringify(input) === JSON.stringify(call.input);
}

/** The question that held up each of the `calls` of one turn, by the call's row; the later one where the first was withdrawn. */
function heldBy(
  calls: readonly CallItem[],
  asks: readonly PermissionItem[],
): ReadonlyMap<string, PermissionItem> {
  const held = new Map<string, PermissionItem>();
  for (const ask of asks) {
    const call = calls.find((row) => {
      const before = held.get(row.id);
      return (before === undefined || before.by === "provider") && isAbout(ask, row);
    });
    if (call !== undefined) held.set(call.id, ask);
  }
  return held;
}

/** `running` is the turn that runs now, `over` whether the session is. */
export function endingsOf(
  items: readonly AgentTranscriptItem[],
  running: string | null,
  over: boolean,
): Endings {
  const settles = new Map<string, AgentTurnSettledPayload>();
  const byRequest = new Map<string, AgentTurnSettledPayload>();
  const neverSent = new Set<string>();
  for (const item of items) {
    if (item.kind !== "settled") continue;
    const { payload } = item;
    settles.set(payload.turnId, payload);
    if (payload.requestId != null) byRequest.set(payload.requestId, payload);
    if (payload.cancelled && OVERTAKEN.test(payload.error ?? "")) neverSent.add(payload.turnId);
  }

  const calls = new Map<string, CallEnding>();
  const asks = Map.groupBy(
    items.filter((item) => item.kind === "permission"),
    ({ payload }) => payload.turnId,
  );
  const turns = Map.groupBy(
    items.filter((item) => item.kind === "tool_call"),
    ({ payload }) => payload.turnId,
  );
  for (const [turnId, rows] of turns) {
    // A good result says it all, and comparing the inputs of a long turn costs time.
    const open = rows.filter(({ result }) => result === null || result.isError);
    if (open.length === 0) continue;
    const held = heldBy(rows, asks.get(turnId) ?? []);
    const settle = settles.get(turnId);
    const ended = over || settle !== undefined || running !== turnId;
    for (const row of open) {
      const ask = held.get(row.id);
      if (ask !== undefined && neverAllowed(ask)) calls.set(row.id, "not_run");
      else if (row.result === null && ended) {
        calls.set(row.id, settle?.cancelled ? "stopped" : "unknown");
      }
    }
  }

  const stopped = new Set<string>();
  for (const item of items) {
    // One the backend refused is not in the log and has no ending there: whatever else was stopped, it failed.
    if (item.kind !== "user" || item.requestId === undefined) continue;
    const settle = byRequest.get(item.requestId);
    if (!settle?.cancelled || (item.failure !== "turn" && item.failure !== "unsent")) continue;
    stopped.add(item.id);
    // The store says `unsent` of a recorded message whose turn nothing named before its settle.
    if (item.failure === "unsent") neverSent.add(settle.turnId);
  }
  return { calls, stopped, neverSent };
}
