import { useEffect } from "react";
import { toast } from "sonner";
import { attachSessions } from "#lib/agent-attach";
import { onAttached, onEvent } from "#lib/event-bus";
import { failureLine } from "#lib/lost-reply";
import { agentCancel } from "#lib/tauri";
import { type AgentTranscriptEvent, useAgentSessionStore } from "#store/agent-sessions";

/** Every transcript event type; the `satisfies` keeps the list exhaustive. */
const TRANSCRIPT_TYPES = Object.keys({
  agent_turn_requested: true,
  agent_turn_dispatched: true,
  agent_turn_delta: true,
  agent_block: true,
  agent_tool_call: true,
  agent_tool_result: true,
  agent_permission_request: true,
  agent_permission_resolved: true,
  agent_turn_settled: true,
} as const satisfies Record<AgentTranscriptEvent["type"], true>) as AgentTranscriptEvent["type"][];

/** Sends the Cancel that was pressed before the worker's running turn had an id, if one was. */
function sendRequestedCancel(workerId: string): void {
  const turnId = useAgentSessionStore.getState().takeCancelRequest(workerId);
  if (turnId === null) return;
  agentCancel(workerId, turnId).catch((err: unknown) => {
    toast.error(failureLine("Cancel", err));
  });
}

/**
 * Bridges the `agent_*` event family onto `useAgentSessionStore`, the
 * way `#hooks/useWorkerEvents` bridges `worker_*` onto the worker store:
 *
 * - each time the stream attaches, `breakStreams`, because streamed text is
 *   sent once and to those who listen, and the server's session list → `hydrate`
 *   (`#lib/agent-attach`), after the subscriptions, so no event falls between
 *   the two;
 * - `agent_session_started` → `setSession`, `agent_session_exited` →
 *   `endSession` (the chat stays readable), `worker_killed` →
 *   `removeSession`, `agent_model_changed` → `changeModel`;
 * - every transcript event (messages and their starts, deltas, blocks, tool
 *   calls and results, permission requests and their endings, turn receipts) →
 *   `applyEvent`, so each
 *   session's chat is kept whether or not its `AgentChat` is mounted. Each
 *   one then sends a Cancel that was waiting for its turn's id, here and not
 *   in `AgentChat`, so a tab switch does not lose the Cancel;
 * - the first transcript event past the list from a session nobody has
 *   announced here → the list again, once per worker and attachment: a list
 *   read while that session was being attached left it out, though its start is
 *   older than the list and is not sent to this client.
 *
 * Payloads arrive already validated by `#lib/event-bus`. Call exactly
 * once, at the app root (`App.tsx`); every listener is removed on unmount.
 */
export function useAgentSessionEvents(): void {
  useEffect(() => {
    const { setSession, endSession, removeSession, changeModel, applyEvent, breakStreams } =
      useAgentSessionStore.getState();
    const stop = new AbortController();
    /** The workers the list was read again for since the stream attached. */
    const sought = new Set<string>();
    const seek = (workerId: string, seq: number): void => {
      const { listed, listSeq, sessions, ended, killed } = useAgentSessionStore.getState();
      const known = sessions.has(workerId) || ended.has(workerId) || killed.has(workerId);
      if (!listed || seq <= listSeq || known || sought.has(workerId)) return;
      sought.add(workerId);
      void attachSessions(stop.signal);
    };

    const offs = [
      onEvent("agent_session_started", ({ seq, payload }) =>
        setSession(payload.workerId, payload, seq),
      ),
      onEvent("agent_session_exited", ({ seq, payload }) => endSession(payload.workerId, seq)),
      onEvent("worker_killed", ({ seq, payload }) => removeSession(payload.workerId, seq)),
      onEvent("agent_model_changed", ({ seq, payload }) => changeModel(payload, seq)),
      ...TRANSCRIPT_TYPES.map((type) =>
        onEvent(type, (e) => {
          const { seq, ts, causeSeq, payload } = e;
          applyEvent({ type, seq, ts, causeSeq, payload } as AgentTranscriptEvent);
          sendRequestedCancel(e.payload.workerId);
          seek(e.payload.workerId, e.seq);
        }),
      ),
      onAttached(() => {
        sought.clear();
        breakStreams();
        void attachSessions(stop.signal);
      }),
    ];

    return () => {
      stop.abort();
      for (const off of offs) off();
    };
  }, []);
}
