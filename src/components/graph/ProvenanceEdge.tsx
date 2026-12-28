import type { Edge, EdgeProps } from "@xyflow/react";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, Position } from "@xyflow/react";
import type { Way } from "#lib/graph-view";
import type { ProvenanceEdgeKind } from "#store/provenance";

/** Every kind `ProvenanceEdge` can render — the four measured kinds plus `"manual"`, a person's own note, kept apart from measured facts (see `WorkerGraph`'s `onConnect`). */
export type GraphEdgeKind = ProvenanceEdgeKind | "manual";

/** Where a line stands while one thread is chosen: on the way that led to it, or behind that. */
export type Standing = "line" | "back";

/** Data payload every `ProvenanceEdge` instance reads from xyflow's `edge.data`. */
interface ProvenanceEdgeData extends Record<string, unknown> {
  readonly kind: GraphEdgeKind;
  /** Repeat-occurrence count for a measured edge (collapsed same-kind A->B occurrences); absent for a note. */
  readonly count?: number;
  /** Seq of the most recent event behind this measured edge; 0 for a start that only the log knows, absent for a note. */
  readonly lastSeq?: number;
  /** Absent while no thread is chosen. */
  readonly standing?: Standing | undefined;
  /** Beside the threads, where it leaves one card and meets the other; else the handles say it. */
  readonly way?: Way | undefined;
}

/** The graph's one edge type. */
export type ProvenanceFlowEdge = Edge<ProvenanceEdgeData, "provenance">;

/**
 * Ink and dash per kind, for the lines and the legend. A kind is told by the
 * rhythm of its dash: long and short, long, short, long and two short.
 */
export const KIND_STYLE: Readonly<
  Record<GraphEdgeKind, { readonly stroke: string; readonly dash?: string }>
> = {
  spawn: { stroke: "var(--color-fg)" },
  kill: { stroke: "var(--color-rose)", dash: "6 4 2 4" },
  command: { stroke: "var(--color-fg)", dash: "10 4" },
  message: { stroke: "var(--color-fg)", dash: "2 4" },
  manual: { stroke: "var(--color-fg-muted)", dash: "10 3 2 3 2 3" },
};

/** How far beside the middle of a card a kind begins and ends, so that no two lines of two threads lie on each other. */
export const SHIFT: Readonly<Record<GraphEdgeKind, number>> = {
  spawn: 0,
  command: -28,
  message: 28,
  kill: -56,
  manual: 56,
};

/** What a line says, from the thread that it leaves to the one that it leads to (legend rows, accessible names). */
export const KIND_LABEL: Readonly<Record<GraphEdgeKind, string>> = {
  spawn: "Started",
  kill: "Stopped",
  command: "Sent A Command",
  message: "Sent A Message",
  manual: "Note",
};

/** The ink of a line and of its arrow. */
export function strokeOf(kind: GraphEdgeKind, standing: Standing | undefined): string {
  if (standing === "line") return "var(--color-fg-bright)";
  return standing === "back" ? "var(--color-border-control)" : KIND_STYLE[kind].stroke;
}

const THINNEST = 1.5;
const THICKEST = 4;
/** On the way to the chosen thread. */
const CHOSEN = 2.5;

/** 1.5 px for what happened once, and thicker by the logarithm of the count, up to 4 px. */
const widthOf = (count: number): number =>
  Math.min(THINNEST + Math.log2(Math.max(count, 1)) * 0.8, THICKEST);

/** How far above two cards the handles of a line's bow stand: it stays in the gap between two ranks. */
const BOW = 40;

/** The path along `way`, and where its count stands. */
function pathOf({ by, from, to }: Way): [path: string, x: number, y: number] {
  if (by === "rank") {
    const isDown = from.y <= to.y;
    const [path, x, y] = getBezierPath({
      sourceX: from.x,
      sourceY: from.y,
      targetX: to.x,
      targetY: to.y,
      sourcePosition: isDown ? Position.Bottom : Position.Top,
      targetPosition: isDown ? Position.Top : Position.Bottom,
    });
    return [path, x, y];
  }
  const [x, y] = [(from.x + to.x) / 2, (from.y + to.y) / 2];
  if (by === "side") return [`M${from.x},${from.y} L${to.x},${to.y}`, x, y];
  const top = Math.min(from.y, to.y) - BOW;
  const bow = `M${from.x},${from.y} C${from.x},${top} ${to.x},${top} ${to.x},${to.y}`;
  // The middle of the curve: an eighth of both ends and three of both handles.
  return [bow, x, y / 4 + (top * 3) / 4];
}

/**
 * One line of the graph. Four kinds are measured from the event log and never
 * made up; the fifth, `manual`, is a person's own note. What happened more
 * than once between two threads is one line with its count.
 *
 * A measured line is drawn from its start to its end when it appears and when
 * it happens again (the path is keyed on `lastSeq`), then rests; `graph.css`
 * has that under `prefers-reduced-motion: no-preference`.
 */
export function ProvenanceEdge({
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
  selected,
  data,
}: EdgeProps<ProvenanceFlowEdge>): React.ReactElement {
  const kind = data?.kind ?? "manual";
  const standing = data?.standing;
  const [edgePath, labelX, labelY] = data?.way
    ? pathOf(data.way)
    : getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const count = data?.count ?? 1;
  const isStrong = selected === true || standing === "line";
  const width = widthOf(count);

  return (
    <>
      <BaseEdge
        key={data?.lastSeq}
        path={edgePath}
        {...(markerEnd !== undefined && { markerEnd })}
        className="provenance-edge__path"
        data-measured={kind !== "manual"}
        data-standing={standing}
        style={{
          ...style,
          "--edge-stroke": strokeOf(kind, isStrong ? "line" : standing),
          "--edge-width": `${isStrong ? Math.max(CHOSEN, width) : width}px`,
          "--edge-dash": KIND_STYLE[kind].dash,
        }}
      />
      {count > 1 && (
        <EdgeLabelRenderer>
          <div
            aria-hidden="true"
            className="provenance-edge__count"
            style={{ "--label-x": `${labelX}px`, "--label-y": `${labelY}px` }}
          >
            ×{count}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
