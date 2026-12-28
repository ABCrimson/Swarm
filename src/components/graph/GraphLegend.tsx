import { Panel } from "@xyflow/react";
import type { GraphEdgeKind } from "#components/graph/ProvenanceEdge";
import { KIND_LABEL, KIND_STYLE } from "#components/graph/ProvenanceEdge";

/** Measured kinds in legend order; the manual annotation kind is listed separately. */
const MEASURED_KINDS = ["spawn", "kill", "command", "message"] as const satisfies readonly Exclude<
  GraphEdgeKind,
  "manual"
>[];

interface GraphLegendProps {
  /** The edge kinds actually present on the current canvas. */
  readonly presentKinds: ReadonlySet<GraphEdgeKind>;
  /** Beside the threads it is a line of the bar over the canvas, and says since when messages and commands are known: only this window hears them, the log knows who started whom. */
  readonly besideThreads?: boolean;
}

/** The classic page's header over a person's own notes: they are no measured facts. */
const ANNOTATION_GROUP_LABEL = "Annotation";
const HEARD_SINCE = "Messages And Commands Since This Window Opened";

/**
 * The room (px) a fit keeps free at the top of the classic page's pane so that no
 * node ends up under the legend: 16 px below its bottom edge, and never less than
 * 88 px. It is computed from the kinds, not measured, so a fit needs no rendered legend.
 */
export function legendClearance(presentKinds: ReadonlySet<GraphEdgeKind>): number {
  const measured = MEASURED_KINDS.filter((kind) => presentKinds.has(kind)).length;
  const hasNote = presentKinds.has("manual");
  // Under a rule of 11 px stands a note's own line with its header.
  return Math.max(88, 43 + 22 * measured + (hasNote ? 55 : 0));
}

/** One row: a piece of the line, long enough for one whole turn of its dash, and what it says. */
function LegendRow({ kind }: { readonly kind: GraphEdgeKind }): React.ReactElement {
  const { stroke, dash } = KIND_STYLE[kind];
  return (
    <div className="flex items-center gap-2">
      <svg width={32} height={8} viewBox="0 0 32 8" aria-hidden="true">
        <line
          x1={0}
          y1={4}
          x2={32}
          y2={4}
          className="[stroke:var(--legend-stroke)]"
          style={{ "--legend-stroke": stroke }}
          strokeWidth={1.5}
          strokeDasharray={dash}
        />
      </svg>
      <span>{KIND_LABEL[kind]}</span>
    </div>
  );
}

/**
 * What the lines on screen say: one row for each kind that is drawn, from
 * `ProvenanceEdge`'s own `KIND_STYLE`, and nothing while there is no line.
 * A person's own notes stand under a rule, so that nobody takes one for a
 * measured fact.
 */
export function GraphLegend({
  presentKinds,
  besideThreads = false,
}: GraphLegendProps): React.ReactElement | null {
  const measuredKinds = MEASURED_KINDS.filter((kind) => presentKinds.has(kind));
  const showManual = presentKinds.has("manual");
  if (measuredKinds.length === 0 && !showManual) return null;

  const rows = (
    <>
      {measuredKinds.map((kind) => (
        <LegendRow key={kind} kind={kind} />
      ))}

      {showManual && (
        <>
          {measuredKinds.length > 0 && <hr />}
          {!besideThreads && <span className="text-fg-muted">{ANNOTATION_GROUP_LABEL}</span>}
          <LegendRow kind="manual" />
        </>
      )}
      {besideThreads && <p className="text-fg-muted">{HEARD_SINCE}</p>}
    </>
  );
  const named = { role: "note", "aria-label": "Edge Legend", className: "graph-legend" };
  return besideThreads ? (
    <div {...named}>{rows}</div>
  ) : (
    <Panel position="top-left" {...named}>
      {rows}
    </Panel>
  );
}
