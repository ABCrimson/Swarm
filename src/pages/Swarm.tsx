import { WorkerGraph } from "#components/graph/WorkerGraph";
import { PageHeader } from "#components/layout/PageHeader";
import type { ThreadAct } from "#components/shell/ThreadMenu";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import type { Threads } from "#hooks/useThreads";
import { useViewDoors } from "#hooks/useViewDoors";
import { pluralize } from "#lib/format";
import { appLog } from "#lib/recorder/feed";
import { needing, type ThreadRow } from "#lib/thread/threads";
import { needs } from "#lib/thread/words";
import { useWorkerStore } from "#store/workers";

/** The threads that run now, and who started whom. */
export function Swarm({
  threads,
  onAct,
}: {
  readonly threads: Threads;
  readonly onAct: (thread: ThreadRow, act: ThreadAct) => void;
}): React.ReactElement {
  const doors = useViewDoors();
  const { recording, earlier } = useRecorderFeed(appLog).state;
  const { status, error, retry, rows, order } = threads;
  // What the canvas holds, not every thread that the log knows.
  const running = useWorkerStore(({ workers }) => workers.size);
  // Counted as the list counts them: one that failed or met a limit needs you, too.
  const needy = needing(rows, order).filter(({ unheard }) => !unheard);
  const waiting = useWorkerStore(({ workers }) => needy.filter(({ id }) => workers.has(id)).length);
  const listed = useWorkerStore((s) => s.listed);
  const count = pluralize("Thread", running);
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        title="Swarm"
        {...(listed && running > 0 && { subtitle: `${count}${needs(waiting)}` })}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        <WorkerGraph
          onSpawnRequest={doors?.newThread}
          threads={{
            status,
            error,
            retry,
            rows,
            whole: recording !== null && earlier === null,
            onAct,
            onOpen: (id) => doors?.openThread(id),
            onStep: (id, seq) => doors?.openStep(id, seq),
          }}
        />
      </div>
    </div>
  );
}
