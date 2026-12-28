import type { Node, NodeProps } from "@xyflow/react";
import { Handle, Position } from "@xyflow/react";
import { createContext, use } from "react";
import { OWN_BRANCH, TitleField } from "#components/shell/RailRow";
import { StatusMark, WORDS } from "#components/thread/StatusMark";
import { Badge, stateLabels } from "#components/ui/Badge";
import { Pill } from "#components/ui/Pill";
import { useWaitingWorkers } from "#hooks/useWaitingWorkers";
import { escapeForDisplay } from "#lib/display-escape";
import { askedFor, askedInShort } from "#lib/thread/ask";
import { heardKind, type StatusKind } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";
import { useLostAt } from "#store/link";
import { useProvenanceStore } from "#store/provenance";
import { useWorkerStore } from "#store/workers";

/** Node data: which worker, and its place in the list. Everything live is read from the stores. */
interface WorkerNodeData extends Record<string, unknown> {
  readonly workerId: string;
  readonly index: number;
}

/** The graph's one node type. */
export type WorkerFlowNode = Node<WorkerNodeData, "worker">;

/** What the nodes know of the threads. It comes by a context, so a row that changes draws its own node and no other. */
interface NodeThreads {
  readonly rows: ReadonlyMap<string, ThreadRow>;
  /** Whether the log is read. */
  readonly isRead: boolean;
  /** The thread whose title is being changed. */
  readonly renaming: string | null;
  /** `typed` is null when nothing changes; `stay`: a key ended it, and the focus goes back to the node. */
  readonly onRenamed: (row: ThreadRow, typed: string | null, stay: boolean) => void;
}

/** Null on the classic page, whose nodes are workers. */
export const NodeThreadsContext = createContext<NodeThreads | null>(null);

/** What stands between a thread's state and its words. */
interface Hearing {
  /** The server is away. */
  readonly isAway: boolean;
  readonly isRead: boolean;
}

/** Only the log knows its state, and it is not read yet. */
const isUnread = ({ lastSeq }: ThreadRow, { isRead }: Hearing): boolean => !isRead && lastSeq === 0;

/** The state of `row` as it can be said now; null where a part of the log that was not read may have changed it. */
export const toldKind = (row: ThreadRow, hearing: Hearing): StatusKind | null =>
  row.unheard || isUnread(row, hearing) ? null : heardKind(row.status.kind, hearing.isAway);

/** Its state in words, or what it asks. */
export function stateWords(row: ThreadRow, hearing: Hearing): string {
  const kind = toldKind(row, hearing);
  if (kind === null) return isUnread(row, hearing) ? "Not Read Yet" : "Not Read";
  if (row.status.kind !== "needs_you") return WORDS[kind];
  const short = askedInShort(row.status.request);
  return `Asks ${askedFor(row.status.request)}${short === null ? "" : `: ${escapeForDisplay(short)}`}`;
}

export const branchOf = ({ branch }: ThreadRow): string | null =>
  branch === null ? null : escapeForDisplay(branch.replace(OWN_BRANCH, ""));

/** Who started `row`, where that thread runs no more and no line can say it. */
export function gonePast(
  { parent }: ThreadRow,
  rows: ReadonlyMap<string, ThreadRow>,
  isLive: (id: string) => boolean,
): string | null {
  if (parent === null || isLive(parent)) return null;
  const title = rows.get(parent)?.title;
  return title === undefined
    ? "Started By A Thread That Ended"
    : `Started By ${escapeForDisplay(title)}, Which Ended`;
}

/** The states that rest have no mark (StatusMark), and the title begins the line. */
const RESTS: ReadonlySet<StatusKind> = new Set(["new", "idle", "ended"]);

/** One thread: its mark and its title, its state or what it asks, and its branch or who started it. */
function ThreadLines({
  row,
  isRead,
  startedBy,
  onRenamed,
}: {
  readonly row: ThreadRow;
  readonly isRead: boolean;
  readonly startedBy: string | null;
  /** Its title is being changed: a field stands in its place. */
  readonly onRenamed: ((typed: string | null, stay: boolean) => void) | null;
}): React.ReactElement {
  const hearing = { isAway: useLostAt() !== null, isRead };
  const kind = toldKind(row, hearing);
  const title = escapeForDisplay(row.title);
  const branch = branchOf(row);
  return (
    <>
      {onRenamed === null ? (
        <p className="worker-node__title">
          {kind !== null && !RESTS.has(kind) && <StatusMark kind={kind} />}
          <span dir="auto" title={title}>
            {title}
          </span>
        </p>
      ) : (
        // xyflow's own classes: a press in the field neither drags the node nor moves the view.
        <div className="nodrag nopan">
          <TitleField title={row.title} onDone={onRenamed} />
        </div>
      )}
      {/* What it asks may take two lines: that is what a person came for. */}
      <p className="worker-node__state" data-asks={kind === "needs_you" ? "" : undefined}>
        {stateWords(row, hearing)}
      </p>
      {startedBy !== null ? (
        <p className="worker-node__state" title={startedBy}>
          {startedBy}
        </p>
      ) : (
        branch !== null && (
          <p className="worker-node__branch" dir="auto" title={branch}>
            {branch}
          </p>
        )
      )}
    </>
  );
}

/** One worker of the classic page: its name, its state, its PID and how many files it wrote. */
function WorkerLines({ workerId }: { readonly workerId: string }): React.ReactElement | null {
  const name = useWorkerStore((s) => s.workers.get(workerId)?.name);
  const state = useWorkerStore((s) => s.workers.get(workerId)?.state);
  const pid = useWorkerStore((s) => s.workers.get(workerId)?.pid);
  const fileWriteCount = useProvenanceStore((s) => s.fileWriteCounts.get(workerId) ?? 0);
  const waiting = useWaitingWorkers().includes(workerId);
  if (state === undefined) return null;
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="max-w-[120px] truncate text-[13px]/5 font-medium text-fg-bright">
          {escapeForDisplay(name ?? workerId.slice(0, 8))}
        </span>
        {waiting ? (
          <Pill tone="warning">Needs Approval</Pill>
        ) : (
          <Badge state={state}>{stateLabels[state]}</Badge>
        )}
      </div>

      {pid != null && <span className="font-mono text-[12px]/4 text-fg-muted">PID {pid}</span>}

      {fileWriteCount > 0 && (
        <Pill tone="info" size="sm" className="self-start">
          Wrote {fileWriteCount} {fileWriteCount === 1 ? "File" : "Files"}
        </Pill>
      )}
    </>
  );
}

/**
 * One node of the graph: a thread beside the threads, a worker on the
 * classic page. A thread that has no row yet has its worker's name and state.
 *
 * It reads its own fields with primitive selectors, so a PTY output chunk
 * (which replaces the worker object) draws nothing, here or in the graph.
 * Keyboard focus and the accessible name are on xyflow's node wrapper (see
 * `WorkerGraph`'s `ariaLabel`). On the classic page the border has the colour
 * of the state (`graph.css`), which the pill says in words.
 */
export function WorkerNode({ data }: NodeProps<WorkerFlowNode>): React.ReactElement | null {
  const { workerId } = data;
  const threads = use(NodeThreadsContext);
  const name = useWorkerStore((s) => s.workers.get(workerId)?.name);
  const state = useWorkerStore((s) => s.workers.get(workerId)?.state);
  const waiting = useWaitingWorkers().includes(workerId);
  const row = threads?.rows.get(workerId);
  const startedBy = useWorkerStore(({ workers }) =>
    threads === null || row === undefined
      ? null
      : gonePast(row, threads.rows, (id) => workers.has(id)),
  );

  // The worker left the store; the graph drops this node on its next render.
  if (state === undefined) return null;

  return (
    <div
      className="worker-node"
      {...(threads === null
        ? { "data-state": state, "data-waiting": waiting || undefined }
        : { "data-thread": "" })}
    >
      <Handle type="target" position={Position.Top} />
      {threads === null ? (
        <WorkerLines workerId={workerId} />
      ) : row === undefined ? (
        <>
          <p className="worker-node__title">
            <span dir="auto">{escapeForDisplay(name ?? workerId.slice(0, 8))}</span>
          </p>
          <p className="worker-node__state">{stateLabels[state]}</p>
        </>
      ) : (
        <ThreadLines
          row={row}
          isRead={threads.isRead}
          startedBy={startedBy}
          onRenamed={
            threads.renaming === workerId
              ? (typed, stay) => threads.onRenamed(row, typed, stay)
              : null
          }
        />
      )}
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}
