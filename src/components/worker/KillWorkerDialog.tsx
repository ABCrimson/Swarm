import { useAtom } from "jotai";
import { useEffect } from "react";
import { ConfirmDialog } from "#components/ui/ConfirmDialog";
import { escapeForDisplay } from "#lib/display-escape";
import { useAgentSessionStore } from "#store/agent-sessions";
import { killRequestAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";

/**
 * The one question before a worker is killed, whoever asked: the detail
 * panel, the graph's context menu or the command palette, through
 * `useRequestKill`. The app root renders it, so it outlives a menu or a
 * palette that closes as it asks.
 *
 * Confirming runs the request's own `run` after the dialog has closed. A
 * worker that leaves by itself takes the question with it.
 */
export function KillWorkerDialog(): React.ReactElement | null {
  const [request, setRequest] = useAtom(killRequestAtom);
  const workerId = request?.workerId;
  const present = useWorkerStore((s) => workerId !== undefined && s.workers.has(workerId));
  const name = useWorkerStore((s) => (workerId ? s.workers.get(workerId)?.name : undefined));
  const worktreePath = useWorkerStore((s) =>
    workerId ? s.workers.get(workerId)?.worktreePath : undefined,
  );
  const hasSession = useAgentSessionStore(
    (s) => workerId !== undefined && s.sessions.has(workerId),
  );

  useEffect(() => {
    if (workerId === undefined) return undefined;
    return useWorkerStore.subscribe((state) => {
      if (!state.workers.has(workerId)) setRequest(null);
    });
  }, [workerId, setRequest]);

  if (!request || !present) return null;

  return (
    <ConfirmDialog
      title={`Kill ${escapeForDisplay(name ?? request.workerId.slice(0, 8))}?`}
      confirmLabel="Kill Worker"
      onClose={(confirmed) => {
        setRequest(null);
        if (confirmed) request.run();
      }}
    >
      {hasSession ? "Its Terminal And Agent Session End." : "Its Terminal Ends."}
      {worktreePath != null && " Uncommitted Changes In Its Worktree Are Kept."}
    </ConfirmDialog>
  );
}
