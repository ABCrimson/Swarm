import { useSetAtom } from "jotai";
import { useEffect } from "react";
import { onEvent } from "#lib/event-bus";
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
 * On mount it subscribes to the worker events, then loads the workers
 * the backend is already running (`list_workers`), so a reload, a new
 * swarmd tab or a relaunch of the webview shows them instead of an
 * empty list. A worker killed while that list was in flight is not
 * brought back, a state or worktree change that lands meanwhile is
 * applied over the list's older row, and a worker live events already
 * added is kept as is.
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
    let hydrating = true;
    const killedWhileHydrating = new Set<string>();
    const editsWhileHydrating = new Map<
      string,
      Partial<Pick<Worker, "state" | "worktreePath" | "branch" | "repoRoot" | "baseCommit">>
    >();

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
      onEvent("worker_output", ({ payload }) => appendOutput(payload.workerId, payload.data)),
      onEvent("worker_state", ({ payload: { workerId, state } }) => {
        if (hydrating) {
          editsWhileHydrating.set(workerId, { ...editsWhileHydrating.get(workerId), state });
        }
        updateState(workerId, state);
      }),
      onEvent("worktree_created", ({ payload }) => {
        const { workerId, worktreePath, branch, repoRoot, baseCommit } = payload;
        if (hydrating) {
          editsWhileHydrating.set(workerId, {
            ...editsWhileHydrating.get(workerId),
            worktreePath,
            branch,
            repoRoot,
            baseCommit,
          });
        }
        setWorktreeInfo(workerId, worktreePath, branch, { repoRoot, baseCommit });
      }),
      onEvent("worker_killed", ({ payload: { workerId } }) => {
        if (hydrating) killedWhileHydrating.add(workerId);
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
      }),
    ];

    let unmounted = false;
    listWorkers()
      .then((workers) => {
        if (unmounted) return;
        addMissingWorkers(
          workers
            .filter((w) => !killedWhileHydrating.has(w.id))
            .map((w) => ({ ...w, ...editsWhileHydrating.get(w.id) })),
        );
        useWorkerStore.setState({ listed: true });
      })
      .catch((err: unknown) => console.error("useWorkerEvents: could not load workers", err))
      .finally(() => {
        hydrating = false;
      });

    return () => {
      unmounted = true;
      for (const off of offs) off();
    };
  }, [setSelectedWorkerId]);
}
