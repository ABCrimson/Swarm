import { WorkerGraph } from "#components/graph/WorkerGraph";
import { PageHeader } from "#components/layout/PageHeader";
import type { ThreadAct } from "#components/shell/ThreadMenu";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import type { Threads } from "#hooks/useThreads";
import { useViewDoors } from "#hooks/useViewDoors";
import { pluralize } from "#lib/format";
import { appLog } from "#lib/recorder/feed";
import type { ThreadRow } from "#lib/thread/threads";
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
  const { status, error, retry, rows } = threads;
  // What the canvas holds, not every thread that the log knows.
  const running = useWorkerStore(({ workers }) => workers.size);
  const waiting = useWorkerStore(
    ({ workers }) =>
      workers
        .keys()
        .filter((id) => asks(rows.get(id)))
        .toArray().length,
  );
  const listed = useWorkerStore((s) => s.listed);
  const count = pluralize("Thread", running);
  const need = waiting === 0 ? "" : `, ${waiting} ${waiting === 1 ? "Needs" : "Need"} You`;
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Swarm" {...(listed && running > 0 && { subtitle: `${count}${need}` })} />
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

const asks = (row: ThreadRow | undefined): boolean =>
  row !== undefined && !row.unheard && row.status.kind === "needs_you";
