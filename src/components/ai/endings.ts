// What the rows of an agent chat came to. The log says how a turn and a question
// ended; a tool call and a message of this window have no ending of their own,
// so theirs follows from it here.

import { create } from "zustand";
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

/**
 * The `requestId` the server gave each message this window sent, by the id of
 * its bubble. The store drops its own link once the message has ended, which is
 * when its bubble needs it. Two ids a message, kept until the window closes.
 */
export const useSentRequests = create<{ readonly requests: ReadonlyMap<string, string> }>()(() => ({
  requests: new Map(),
}));

export function rememberRequest(bubbleId: string, requestId: string): void {
  useSentRequests.setState(({ requests }) => ({
    requests: new Map(requests).set(bubbleId, requestId),
  }));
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

/** `running` is the turn that runs now, `over` whether the session is, `requests` {@link useSentRequests}'s. */
export function endingsOf(
  items: readonly AgentTranscriptItem[],
  running: string | null,
  over: boolean,
  requests: ReadonlyMap<string, string>,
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
  const claimed = new Set(requests.values());
  for (const [i, item] of items.entries()) {
    if (item.kind !== "user" || (item.failure !== "turn" && item.failure !== "unsent")) continue;
    const requestId = requests.get(item.id);
    // Without the reply to its send, only what every ending that can be its own agrees on is known.
    const own =
      requestId === undefined
        ? items
            .slice(i + 1)
            .filter((later) => later.kind === "settled")
            .map(({ payload }) => payload)
            .filter((settle) => settle.status === "error" && !claimed.has(settle.requestId ?? ""))
        : [byRequest.get(requestId)].filter((settle) => settle !== undefined);
    if (own.length === 0 || own.some(({ cancelled }) => !cancelled)) continue;
    stopped.add(item.id);
    const [only] = own;
    if (item.failure === "unsent" && own.length === 1 && only) neverSent.add(only.turnId);
  }
  return { calls, stopped, neverSent };
}
