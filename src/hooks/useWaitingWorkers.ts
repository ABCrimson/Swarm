import { useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import { getPendingToolApprovals, subscribeToolApprovals } from "#lib/tool-approvals";
import { useAgentSessionStore } from "#store/agent-sessions";

/**
 * The ids of the workers that wait for the user's approval: a provider session
 * blocked on a permission request, or a webview chat whose tool call is
 * unanswered. A call from an unknown worker names nobody, so it is left out.
 *
 * It reads each transcript's `waitingApprovals`, never its rows, because the
 * selector runs on every streamed token.
 */
export function useWaitingWorkers(): readonly string[] {
  const sessions = useAgentSessionStore(
    useShallow((s) =>
      [...s.transcripts].flatMap(([id, transcript]) =>
        transcript.waitingApprovals > 0 ? [id] : [],
      ),
    ),
  );
  const calls = useSyncExternalStore(subscribeToolApprovals, getPendingToolApprovals);
  return [...new Set([...sessions, ...calls.flatMap(({ workerId }) => workerId ?? [])])];
}
