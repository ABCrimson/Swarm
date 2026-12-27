import { useSetAtom } from "jotai";
import { useEffect } from "react";
import { onAttached, onEvent } from "#lib/event-bus";
import { listWorkers, sessionRemoveWorker } from "#lib/tauri";
import { useSessionStore } from "#store/sessions";
import type { Worker } from "#store/types";
import { selectedWorkerIdAtom } from "#store/ui";
import { useWorkerAgentStore } from "#store/worker-agents";
import { useWorkerStore } from "#store/workers";

/**
 * Keeps the worker store in step with the backend. Call once, at the
 * app root.
 *
 * It subscribes to the worker events, and each time the stream attaches
 * (`onAttached`: once connected, and after every daemon replay) it asks
 * for the workers the backend is running (`list_workers`). The backend
 * registers a worker before it says so, so one is in that list or its
 * event is still to come: a reload, a new swarmd tab or a relaunch of the
 * webview shows them all. The list adds the workers the store lacks, with
 * any state or worktree change heard of them, but none that was killed; a
 * worker the store holds is kept as is. One that the store held when the
 * list was asked for and the list lacks has ended without a
 * `worker_killed` (its daemon crashed), and goes as if it had one.
 *
 * - `worker_spawned`   → `addWorker`
 * - `worker_output`    → `appendOutput`
 * - `worker_state`     → `updateState`
 * - `worktree_created` → `setWorktreeInfo`
 * - `worker_killed`    → `cancelChatTurn` (which denies the turn's pending
 *   tool calls), `removeWorker`, plus everything else keyed on the
 *   worker (explicit kill and self-exit both end here): its agent
 *   metadata, the worker selection, and its id in every session's
 *   `workerIds`
 */
export function useWorkerEvents(): void {
  const setSelectedWorkerId = useSetAtom(selectedWorkerIdAtom);

  useEffect(() => {
    const {
      addWorker,
      appendOutput,
      updateState,
      removeWorker,
      setWorktreeInfo,
      addMissingWorkers,
    } = useWorkerStore.getState();
    const gone = new Set<string>();
    const edits = new Map<
      string,
      Partial<Pick<Worker, "state" | "worktreePath" | "branch" | "repoRoot" | "baseCommit">>
    >();

    const forget = (workerId: string): void => {
      gone.add(workerId);
      // Its chat is gone with it: abort the turn so a call parked on approval is denied.
      // Imported on demand so the chat engine stays out of the startup chunk.
      import("#lib/ai-chat")
        .then((m) => m.cancelChatTurn(workerId))
        .catch((err: unknown) =>
          console.error("useWorkerEvents: could not load the chat engine", err),
        );
      removeWorker(workerId);
      useWorkerAgentStore.getState().removeAgentMetadata(workerId);
      setSelectedWorkerId((selected) => (selected === workerId ? null : selected));
      // Without pruning, a session's `workerIds` only ever grows.
      // Best effort: the resulting `session_worker_removed` event
      // (handled by `useSessionEvents`) updates the session store; a
      // failed call leaves the dead id in that session's `workerIds`
      // (nothing retries it), so the failure is logged.
      for (const session of useSessionStore.getState().sessions.values()) {
        if (session.workerIds.includes(workerId)) {
          sessionRemoveWorker(session.id, workerId).catch((err: unknown) =>
            console.error(
              "useWorkerEvents: could not prune worker from session",
              session.id,
              workerId,
              err,
            ),
          );
        }
      }
    };

    let unmounted = false;
    const offs = [
      onEvent("worker_spawned", ({ ts, payload }) => {
        addWorker({
          id: payload.workerId,
          name: payload.name,
          ...(payload.pid == null ? {} : { pid: payload.pid }),
          ...(payload.windowsBuild == null ? {} : { windowsBuild: payload.windowsBuild }),
          state: "running",
          // The spawn time, not the delivery time: a replayed or
          // backfilled event can arrive long after the spawn.
          startedAt: new Date(ts).toISOString(),
        });
      }),
      onEvent("worker_output", ({ seq, payload }) =>
        appendOutput(payload.workerId, payload.data, seq),
      ),
      onEvent("worker_state", ({ payload: { workerId, state } }) => {
        edits.set(workerId, { ...edits.get(workerId), state });
        updateState(workerId, state);
      }),
      onEvent("worktree_created", ({ payload }) => {
        const { workerId, worktreePath, branch, repoRoot, baseCommit } = payload;
        const from = { repoRoot, baseCommit };
        edits.set(workerId, { ...edits.get(workerId), worktreePath, branch, ...from });
        setWorktreeInfo(workerId, worktreePath, branch, from);
      }),
      onEvent("worker_killed", ({ payload }) => forget(payload.workerId)),
      onAttached(() => {
        const held = [...useWorkerStore.getState().workers.keys()];
        listWorkers()
          .then((workers) => {
            if (unmounted) return;
            addMissingWorkers(
              workers.filter((w) => !gone.has(w.id)).map((w) => ({ ...w, ...edits.get(w.id) })),
            );
            useWorkerStore.setState({ listed: true });
            for (const id of held) {
              if (!gone.has(id) && workers.every((w) => w.id !== id)) forget(id);
            }
          })
          .catch((err: unknown) => console.error("useWorkerEvents: could not load workers", err));
      }),
    ];

    return () => {
      unmounted = true;
      for (const off of offs) off();
    };
  }, [setSelectedWorkerId]);
}
