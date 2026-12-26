// What the rows of an agent chat came to. The log says how a turn and a question
// ended; a tool call and a message of this window have no ending of their own,
// so theirs follows from it here. What is known of a call is read by the one
// reader that the threads and the Recorder have, too (`callStates`).

import type { AgentTurnSettledPayload, ProviderId } from "#lib/agent-events";
import { type CallState, callStates, type HeardCall, heardCalls } from "#lib/recorder/evidence";
import { isStoppedRunning, isUnacknowledged } from "#lib/recorder/recording";
import type { AgentTranscriptItem } from "#store/agent-sessions";
import type { ToolStatus } from "./ToolCallDisplay.tsx";

export interface Endings {
  /** What each call says of itself, by the id of its row. */
  readonly calls: ReadonlyMap<string, ToolStatus>;
  /** The ids of the user bubbles whose failure is that a person stopped them. */
  readonly stopped: ReadonlySet<string>;
  /** The ids of those that an agent may have had, though no turn came of them. */
  readonly unknown: ReadonlySet<string>;
}

/** What a call says of itself; `ended` where nothing of its turn runs any more, by the word of `settle` where the log has one. */
function statusOf(
  { row: { result } }: HeardCall,
  state: CallState,
  ended: boolean,
  settle: AgentTurnSettledPayload | undefined,
): ToolStatus {
  switch (state) {
    case "ran":
      if (result?.isError !== true) return "complete";
      return isStoppedRunning(result.content) ? "stopped" : "error";
    case "began":
      if (!ended) return "executing";
      return settle?.cancelled ? "stopped" : "unknown";
    case "notRun":
      return "not_run";
    default:
      return state;
  }
}

/** What runs the chat, where it runs, and how far it is. */
interface Running {
  readonly provider: ProviderId | null;
  /** The folder that a path of a call is typed from; null when it is not known. */
  readonly root: string | null;
  /** The turn that runs now. */
  readonly turn: string | null;
  /** Whether the session is over. */
  readonly over: boolean;
}

export function endingsOf(
  items: readonly AgentTranscriptItem[],
  { provider, root, turn: running, over }: Running,
): Endings {
  const settles = new Map<string, AgentTurnSettledPayload>();
  const byRequest = new Map<string, AgentTurnSettledPayload>();
  for (const item of items) {
    if (item.kind !== "settled") continue;
    const { payload } = item;
    settles.set(payload.turnId, payload);
    if (payload.requestId != null) byRequest.set(payload.requestId, payload);
  }

  const calls = new Map<string, ToolStatus>();
  for (const [turnId, known] of heardCalls(items, root)) {
    const settle = settles.get(turnId);
    const ended = over || settle !== undefined || running !== turnId;
    for (const [index, state] of callStates(known, provider).entries()) {
      const call = known[index];
      if (call !== undefined) calls.set(call.row.id, statusOf(call, state, ended, settle));
    }
  }

  const stopped = new Set<string>();
  const unknown = new Set<string>();
  for (const item of items) {
    // One the backend refused is not in the log and has no ending there: whatever else was stopped, it failed.
    if (item.kind !== "user" || item.requestId === undefined) continue;
    const settle = byRequest.get(item.requestId);
    if (settle === undefined || (item.failure !== "turn" && item.failure !== "unsent")) continue;
    if (item.failure === "unsent" && isUnacknowledged(settle.error ?? null)) unknown.add(item.id);
    else if (settle.cancelled) stopped.add(item.id);
  }
  return { calls, stopped, unknown };
}
