import { WorkerGraph } from "#components/graph/WorkerGraph";
import { PageHeader } from "#components/layout/PageHeader";
import type { ThreadAct } from "#components/shell/ThreadMenu";
import { Button } from "#components/ui/Button";
import { EmptyState } from "#components/ui/EmptyState";
import type { Threads } from "#hooks/useThreads";
import { useViewDoors } from "#hooks/useViewDoors";
import type { ThreadRow } from "#lib/thread/threads";
import { useWorkerStore } from "#store/workers";

/** The threads that run now, and who started whom. */
export function Swarm(_: {
  readonly threads: Threads;
  readonly onAct: (thread: ThreadRow, act: ThreadAct) => void;
}): React.ReactElement {
  const doors = useViewDoors();
  const isEmpty = useWorkerStore(({ workers }) => workers.size === 0);
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Swarm" />
      {isEmpty ? (
        <div className="page-body">
          <EmptyState
            title="No Threads Are Running"
            action={
              doors !== null && (
                <Button size="sm" onClick={doors.newThread}>
                  New Thread
                </Button>
              )
            }
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1">
          <WorkerGraph onOpen={doors?.openThread} />
        </div>
      )}
    </div>
  );
}
