import { useSetAtom } from "jotai";
import { useAgentSessionStore } from "#store/agent-sessions";
import { killRequestAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";

/**
 * Asks before a worker is killed: the returned function opens
 * `KillWorkerDialog`, which calls `run` (the caller's own kill, so its
 * optimistic state still shows) once the user confirms.
 *
 * Only a worker with nothing left to lose is killed at once: its shell has
 * exited (state `error`) and it has no agent session. The state alone is not
 * enough, because a worker's terminal and its agent session are independent
 * and an errored worker can still have an agent at work.
 */
export function useRequestKill(): (workerId: string, run: () => void) => void {
  const setKillRequest = useSetAtom(killRequestAtom);
  return (workerId, run) => {
    const shellExited = useWorkerStore.getState().workers.get(workerId)?.state === "error";
    if (shellExited && !useAgentSessionStore.getState().sessions.has(workerId)) run();
    else setKillRequest({ workerId, run });
  };
}
