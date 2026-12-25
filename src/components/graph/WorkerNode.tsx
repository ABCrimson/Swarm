import type { Node, NodeProps } from "@xyflow/react";
import { Handle, Position } from "@xyflow/react";
import type { CSSProperties } from "react";
import { Badge, stateLabels } from "#components/ui/Badge";
import { Pill } from "#components/ui/Pill";
import { useWaitingWorkers } from "#hooks/useWaitingWorkers";
import { escapeForDisplay } from "#lib/display-escape";
import { workerColor } from "#lib/theme";
import { useProvenanceStore } from "#store/provenance";
import { useWorkerStore } from "#store/workers";

/** Node data: which worker, and its colour slot. Everything live is read from the stores. */
interface WorkerNodeData extends Record<string, unknown> {
  readonly workerId: string;
  readonly index: number;
}

/** The graph's one node type. */
export type WorkerFlowNode = Node<WorkerNodeData, "worker">;

/** The handle's fill is the worker's colour, handed to the class as a custom property. */
const HANDLE_CLASS = "size-2 border-none bg-(--handle-color)";
const handleStyle = (color: string): CSSProperties => ({ "--handle-color": color });

/**
 * One worker in the Workers topology graph (measured causality): name,
 * state badge (Needs Approval instead while the worker waits for one), PID and — once it has written any — a "Wrote N Files"
 * badge counted from `file_written` events.
 *
 * The node subscribes to its own worker's name/state/PID and file count
 * with primitive selectors, so a PTY output chunk (which replaces the
 * worker object) re-renders nothing, here or in the graph. (A state or PID
 * change does re-render the graph, whose node labels name both.) Keyboard
 * focus and the accessible name live on xyflow's node wrapper (see
 * `WorkerGraph`'s `ariaLabel`); this content is presentational. The border
 * and glow take the state's colour in CSS (`graph.css`), amber while the
 * worker waits for an approval, which also turns the
 * glow's pulse and the hover scale off under reduced motion; the worker's own
 * colour marks its two handles.
 */
export function WorkerNode({ data }: NodeProps<WorkerFlowNode>): React.ReactElement | null {
  const { workerId, index } = data;
  const name = useWorkerStore((s) => s.workers.get(workerId)?.name);
  const state = useWorkerStore((s) => s.workers.get(workerId)?.state);
  const pid = useWorkerStore((s) => s.workers.get(workerId)?.pid);
  const fileWriteCount = useProvenanceStore((s) => s.fileWriteCounts.get(workerId) ?? 0);

  const waiting = useWaitingWorkers().includes(workerId);

  // The worker left the store; the graph drops this node on its next render.
  if (state === undefined) return null;

  const color = workerColor(index);

  return (
    <div className="worker-node" data-state={state} data-waiting={waiting || undefined}>
      <Handle
        type="target"
        position={Position.Top}
        className={HANDLE_CLASS}
        style={handleStyle(color)}
      />

      <div className="flex items-center justify-between gap-2">
        <span className="max-w-[140px] truncate font-display text-[0.8125rem] font-semibold text-fg-bright">
          {escapeForDisplay(name ?? workerId.slice(0, 8))}
        </span>
        {waiting ? (
          <Pill tone="warning">Needs Approval</Pill>
        ) : (
          <Badge state={state}>{stateLabels[state]}</Badge>
        )}
      </div>

      {pid != null && <span className="font-mono text-[0.6875rem] text-fg-dim">PID {pid}</span>}

      {fileWriteCount > 0 && (
        <Pill tone="info" size="sm" className="self-start">
          Wrote {fileWriteCount} {fileWriteCount === 1 ? "File" : "Files"}
        </Pill>
      )}

      {state === "running" && <div aria-hidden="true" className="worker-node__glow" />}

      <Handle
        type="source"
        position={Position.Bottom}
        className={HANDLE_CLASS}
        style={handleStyle(color)}
      />
    </div>
  );
}
