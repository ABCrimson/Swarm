import "./graph.css";

import type {
  AriaLabelConfig,
  Connection,
  Dimensions,
  EdgeChangeset,
  EdgeMarker,
  EdgeMouseHandler,
  EdgeTypes,
  NodeChange,
  NodeMouseHandler,
  NodeTypes,
  OnEdgesChange,
  OnEdgesDelete,
  OnNodesChange,
  Viewport,
  XYPosition,
} from "@xyflow/react";
import {
  Background,
  MarkerType,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewportStore,
} from "@xyflow/react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { GraphContextMenu } from "#components/graph/GraphContextMenu";
import {
  fitViewPadding,
  GraphControls,
  roomBeside,
  showsMiniMap,
} from "#components/graph/GraphControls";
import { GraphLegend, legendClearance } from "#components/graph/GraphLegend";
import type { GraphEdgeKind, ProvenanceFlowEdge, Standing } from "#components/graph/ProvenanceEdge";
import { KIND_LABEL, ProvenanceEdge, strokeOf } from "#components/graph/ProvenanceEdge";
import type { WorkerFlowNode } from "#components/graph/WorkerNode";
import {
  branchOf,
  gonePast,
  NodeThreadsContext,
  stateWords,
  toldKind,
  WorkerNode,
} from "#components/graph/WorkerNode";
import { type MenuAct, type ThreadAct, ThreadMenu } from "#components/shell/ThreadMenu";
import { stateLabels } from "#components/ui/Badge";
import { Button } from "#components/ui/Button";
import { EmptyState } from "#components/ui/EmptyState";
import { Spinner } from "#components/ui/Spinner";
import { NODE_HEIGHT, NODE_WIDTH, useElkLayout } from "#hooks/useElkLayout";
import type { Threads } from "#hooks/useThreads";
import { useWaitingWorkers } from "#hooks/useWaitingWorkers";
import { escapeForDisplay } from "#lib/display-escape";
import { type Box, fits, isInside, nodeBeside, viewOf } from "#lib/graph-view";
import { waysOf } from "#lib/graph-ways";
import { rename } from "#lib/thread/actions";
import { type StatusKind, URGENCY } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";
import type { WorkflowDefinition } from "#lib/workflow";
import { exportWorkflow } from "#lib/workflow";
import { useLostAt } from "#store/link";
import type { ProvenanceEdgeRecord } from "#store/provenance";
import { selectVisibleEdges, useProvenanceStore } from "#store/provenance";
import type { Worker, WorkerState } from "#store/types";
import {
  causalityInspectorAtom,
  detailPanelOpenAtom,
  reducedMotionAtom,
  selectedWorkerIdAtom,
} from "#store/ui";
import { useWorkerStore } from "#store/workers";

const nodeTypes = { worker: WorkerNode } satisfies NodeTypes;
const edgeTypes = { provenance: ProvenanceEdge } satisfies EdgeTypes;

/** What the shell knows of its threads, and the ways to them. */
export interface GraphThreads extends Pick<Threads, "rows" | "status" | "error" | "retry"> {
  /** Whether the log is read back to its first event. Only then is a link that is not there no link. */
  readonly whole: boolean;
  readonly onAct: (thread: ThreadRow, act: ThreadAct) => void;
  readonly onOpen: (id: string) => void;
  /** Opens a thread at the event that a line stands for. */
  readonly onStep: (id: string, seq: number) => void;
}

// What a screen reader hears on focus. xyflow's defaults say Delete removes a
// node, which is false here (nodes and measured edges are not deletable), and
// name neither what Enter opens nor the L shortcut.
const ARIA_LABELS = {
  "node.a11yDescription.default":
    "Press Enter To Open The Worker's Details, Then Use The Arrow Keys To Move The Node. Press L To Start An Annotation, Then Enter On Another Worker To Draw It.",
  "edge.a11yDescription.default":
    "Press Enter To Open The Causality Trace Of A Measured Edge, Or To Select A Manual Annotation, Which Delete Removes.",
} satisfies Partial<AriaLabelConfig>;

const THREAD_ARIA_LABELS = {
  "node.a11yDescription.default":
    "Press Enter To Open The Thread, Or An Arrow Key To Go To Another One. Press L To Start A Note, Then Enter On Another Thread To Draw It.",
  "edge.a11yDescription.default":
    "Press Enter To Open The Thread That A Line Leads To, Where It Happened. A Note Is Selected, And Delete Removes It.",
} satisfies Partial<AriaLabelConfig>;

const ORIGIN: XYPosition = { x: 0, y: 0 };
const NO_EDGE_IDS: ReadonlySet<string> = new Set();

/** The menu of a thread, at its node. */
interface ThreadMenuState {
  readonly id: string;
  readonly source: HTMLElement;
  /** The button that asked for it is still down. */
  readonly held: boolean;
  readonly request: number;
}

interface ContextMenuState {
  readonly x: number;
  readonly y: number;
  readonly workerId: string;
  /** A button was still down when the menu was requested (see GraphContextMenu). */
  readonly openOnRelease: boolean;
  /**
   * Counts the right-clicks since the menu was last unmounted, so each one
   * mounts a fresh menu (its key), even at the same point of the same node.
   */
  readonly request: number;
}

/**
 * The per-node UI state xyflow reports through `onNodesChange` in
 * controlled mode — everything about a node that is not derived from the
 * stores or the layout. `position` is set only by a user drag, so it
 * overrides the layout until the next Reset Layout.
 */
export interface NodeUiState {
  readonly position?: XYPosition | undefined;
  readonly measured?: Dimensions;
  readonly selected?: boolean;
  readonly dragging?: boolean;
}

/**
 * Folds xyflow node changes into per-node UI state. Worker nodes are not
 * deletable and the graph never adds nodes through xyflow, so only
 * position (drag), dimensions (measurement) and selection changes matter.
 */
export function reduceNodeUi(
  previous: ReadonlyMap<string, NodeUiState>,
  changes: Iterable<NodeChange<WorkerFlowNode>>,
): ReadonlyMap<string, NodeUiState> {
  const next = new Map(previous);
  for (const change of changes) {
    switch (change.type) {
      case "position": {
        const current = next.get(change.id);
        next.set(change.id, {
          ...current,
          position: change.position ?? current?.position,
          dragging: change.dragging ?? false,
        });
        break;
      }
      case "dimensions":
        if (change.dimensions) {
          next.set(change.id, { ...next.get(change.id), measured: change.dimensions });
        }
        break;
      case "select":
        next.set(change.id, { ...next.get(change.id), selected: change.selected });
        break;
      case "remove":
        next.delete(change.id);
        break;
      default:
        break;
    }
  }
  return next;
}

/** The edges left once the changeset's `remove` changes are applied; other change types are not ours to fold. */
export function withoutRemovedEdges(
  edges: readonly ProvenanceFlowEdge[],
  changes: EdgeChangeset<ProvenanceFlowEdge>,
): readonly ProvenanceFlowEdge[] {
  const removed = new Set(changes.getByType("remove").map((change) => change.id));
  return removed.size === 0 ? edges : edges.filter((edge) => !removed.has(edge.id));
}

/** Accessible name of a worker node's (focusable) xyflow wrapper. */
function nodeAriaLabel(worker: Worker, waiting: boolean): string {
  const name = escapeForDisplay(worker.name ?? worker.id.slice(0, 8));
  const pid = worker.pid != null ? `, PID ${worker.pid}` : "";
  return `Worker ${name}, Status: ${stateLabels[worker.state]}${pid}${waiting ? ", Needs Approval" : ""}`;
}

/** Name per worker id, raw: the workflow export saves it, so each display use escapes it. */
const selectNames = (s: { workers: ReadonlyMap<string, Worker> }): Record<string, string> =>
  Object.fromEntries(s.workers.values().map((w) => [w.id, w.name ?? w.id.slice(0, 8)]));

/** Node accessible name per worker id (changes with state, PID and a waiting approval). */
const selectNodeLabels =
  (waiting: readonly string[]) =>
  (s: { workers: ReadonlyMap<string, Worker> }): Record<string, string> =>
    Object.fromEntries(
      s.workers.values().map((w) => [w.id, nodeAriaLabel(w, waiting.includes(w.id))]),
    );

/** Accessible name of a thread's node: what stands in it, said at once. */
function threadAriaLabel(
  row: ThreadRow,
  rows: GraphThreads["rows"],
  live: ReadonlySet<string>,
  hearing: Parameters<typeof stateWords>[1],
): string {
  const branch = branchOf(row);
  const last =
    gonePast(row, rows, (id) => live.has(id)) ?? (branch === null ? null : `On ${branch}`);
  return [escapeForDisplay(row.title), stateWords(row, hearing), last ?? []].flat().join(", ");
}

/** State per worker id, for the minimap (the nodes read their own). */
const selectStates = (s: {
  workers: ReadonlyMap<string, Worker>;
}): Record<string, WorkerState | undefined> =>
  Object.fromEntries(s.workers.values().map((w) => [w.id, w.state]));

/** The minimap block's ink per state: the classic node's own border has the same (graph.css). */
const STATE_COLOR: Record<WorkerState, string> = {
  idle: "var(--color-border-control)",
  running: "var(--color-fg-bright)",
  paused: "var(--color-amber)",
  error: "var(--color-rose)",
};

/** The ink of a thread's block: what waits is amber, what failed rose, what works bright, all else quiet. */
function inkOfThread(kind: StatusKind | null): string {
  switch (kind) {
    case "needs_you":
    case "limited":
      return "var(--color-amber)";
    case "failed":
      return "var(--color-rose)";
    case "working":
      return "var(--color-fg-bright)";
    default:
      return "var(--color-border-control)";
  }
}

/** An arrow of one size, whatever the width of its line. */
const markerOf = (kind: GraphEdgeKind, standing?: Standing): EdgeMarker => ({
  type: MarkerType.ArrowClosed,
  color: strokeOf(kind, standing),
  width: 22,
  height: 22,
  markerUnits: "userSpaceOnUse",
});

/**
 * Converts visible provenance-store edge records into xyflow edges.
 * Each record already collapsed repeated same-kind occurrences (see
 * `#store/provenance`'s `ingestEvent`) — `count`/`lastSeq` ride along in
 * `data` for `ProvenanceEdge`'s ×N label and `CausalityPanel`'s walk
 * starting point. Measured edges are facts: not deletable, with an
 * arrowhead for direction and an accessible name built from worker names.
 */
export function toFlowEdges(
  records: readonly ProvenanceEdgeRecord[],
  names: Readonly<Record<string, string>>,
): ProvenanceFlowEdge[] {
  return records.map((r) => ({
    id: `prov-${r.from}-${r.to}-${r.kind}`,
    source: r.from,
    target: r.to,
    type: "provenance",
    deletable: false,
    markerEnd: markerOf(r.kind),
    ariaLabel: `${KIND_LABEL[r.kind]}: ${escapeForDisplay(names[r.from] ?? r.from)} To ${escapeForDisplay(names[r.to] ?? r.to)}${
      r.count > 1 ? ` (×${r.count})` : ""
    }`,
    data: { kind: r.kind, count: r.count, lastSeq: r.lastSeq },
  }));
}

/** A user-drawn annotation edge. */
function manualEdge(id: string, source: string, target: string): ProvenanceFlowEdge {
  return {
    id,
    source,
    target,
    type: "provenance",
    markerEnd: markerOf("manual"),
    ariaLabel: KIND_LABEL.manual,
    data: { kind: "manual" },
  };
}

/** The lines that led to `id`: who started it, who started that one, up to a thread that a person started. */
export function lineTo(edges: readonly ProvenanceFlowEdge[], id: string): ReadonlySet<string> {
  const line = new Set<string>();
  let at = id;
  for (;;) {
    const up = edges.find(({ target, data }) => target === at && data?.kind === "spawn");
    if (up === undefined || line.has(up.id)) return line;
    line.add(up.id);
    at = up.source;
  }
}

/** A line for each thread whose start this window did not see and the log knows. No event stands for it. */
function recordedStarts(
  rows: GraphThreads["rows"],
  measured: readonly ProvenanceEdgeRecord[],
  live: ReadonlySet<string>,
): ProvenanceEdgeRecord[] {
  const seen = new Set(measured.flatMap(({ kind, to }) => (kind === "spawn" ? [to] : [])));
  return [...rows.values()].flatMap(({ id, parent }) =>
    parent !== null && live.has(id) && live.has(parent) && !seen.has(id)
      ? [{ from: parent, to: id, kind: "spawn" as const, count: 1, lastSeq: 0, lastTs: 0 }]
      : [],
  );
}

/** Why no line is drawn. It claims no more than was read. */
function noLinks(threads: GraphThreads | undefined): string {
  if (threads === undefined) return "No Measured Causality Yet";
  if (threads.status !== "ready") return "Links Are Not Known Until The Log Is Read";
  return threads.whole
    ? "No Links Recorded. A Line Is Drawn Only Where The Log Names A Cause"
    : "No Links In What Was Read";
}

interface WorkerGraphProps {
  readonly onSpawnRequest?: (() => void) | undefined;
  /** What the shell knows of its threads. Without it the graph is the classic page's. */
  readonly threads?: GraphThreads | undefined;
}

/** What stands in the place of the canvas while it has no thread. */
function NoThreads({
  threads,
  listed,
  onSpawnRequest,
}: {
  readonly threads: GraphThreads;
  readonly listed: boolean;
  readonly onSpawnRequest: (() => void) | undefined;
}): React.ReactElement {
  const failed = !listed && threads.status === "failed";
  return (
    <div className="page-body">
      {listed ? (
        <EmptyState
          title="No Threads Are Running"
          action={
            onSpawnRequest && (
              <Button size="sm" onClick={onSpawnRequest}>
                New Thread
              </Button>
            )
          }
        />
      ) : (
        <EmptyState
          title="What Runs Is Not Known Yet"
          {...(failed && {
            body: `The Log Could Not Be Read${threads.error === null ? "" : `: ${escapeForDisplay(threads.error)}`}`,
            action: (
              <Button size="sm" onClick={threads.retry}>
                Try Again
              </Button>
            ),
          })}
        />
      )}
    </div>
  );
}

function WorkerGraphInner({ onSpawnRequest, threads }: WorkerGraphProps): React.ReactElement {
  // Graph-only projections with shallow equality: a PTY output chunk
  // (which replaces the worker object) leaves every record unchanged, so
  // the graph re-renders only when a worker is added, removed, renamed or
  // changes state/PID, or starts or stops waiting for an approval. Nodes read their own live fields (see WorkerNode).
  const workerNames = useWorkerStore(useShallow(selectNames));
  const waiting = useWaitingWorkers();
  const workerLabels = useWorkerStore(useShallow(selectNodeLabels(waiting)));
  const states = useWorkerStore(useShallow(selectStates));
  const listed = useWorkerStore((s) => s.listed);
  const isRead = threads?.status === "ready";
  const hearing = { isAway: useLostAt() !== null, isRead };
  const workerIds = Object.keys(workerLabels);
  const rowOf = (id: string): ThreadRow | undefined => threads?.rows.get(id);
  const names = Object.fromEntries(
    Object.entries(workerNames).map(([id, name]) => [id, rowOf(id)?.title ?? name]),
  );
  const flowId = useId();
  const rootRef = useRef<HTMLDivElement>(null);

  const provenanceEdges = useProvenanceStore((s) => s.edges);
  const setSelectedId = useSetAtom(selectedWorkerIdAtom);
  const setDetailOpen = useSetAtom(detailPanelOpenAtom);
  // d3-zoom viewport transitions are JS-driven, so CSS prefers-reduced-motion
  // cannot stop them; the animated duration is zeroed here instead.
  const reducedMotion = useAtomValue(reducedMotionAtom);
  // Read, not just set: while the causality inspector is open, graph
  // shortcuts (xyflow's delete keys) must not act on the canvas behind it.
  const [causalityTarget, setCausalityTarget] = useAtom(causalityInspectorAtom);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [nodeUi, setNodeUi] = useState<ReadonlyMap<string, NodeUiState>>(new Map());
  const [selectedEdgeIds, setSelectedEdgeIds] = useState(NO_EDGE_IDS);
  // User-drawn annotation edges (kind "manual") — the only edges that are
  // state. Measured edges are recomputed every render from the provenance
  // store, so a repeat occurrence's count never waits on a relayout.
  const [manualEdges, setManualEdges] = useState<readonly ProvenanceFlowEdge[]>([]);
  // L arms a focused node as annotation source; Enter/Space on another node draws the edge; Escape cancels.
  const [armedSource, setLinkSource] = useState<string | null>(null);
  const [threadMenu, setThreadMenu] = useState<ThreadMenuState | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [pointed, setPointed] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const initialFitDone = useRef(false);

  // True once the user panned or zoomed: their view then stays put until they
  // ask for a fit (Fit View, Reset Layout).
  const userMoved = useRef(false);
  const fittedSize = useRef("");
  const fittedLayout = useRef<ReadonlyMap<string, XYPosition> | null>(null);
  const savedViewport = useRef<Viewport | null>(null);

  // A link is armed for as long as the focus is in the graph, whose buttons stand outside of the flow
  // beside the threads. What is taken away with the focus on it says nothing: then whatever has the
  // focus next does.
  useEffect(() => {
    if (armedSource === null) return undefined;
    const root = rootRef.current;
    const onFocus = ({ type, target, relatedTarget }: FocusEvent): void => {
      const to = type === "focusin" ? target : relatedTarget;
      if (!(to instanceof Node && root?.contains(to))) setLinkSource(null);
    };
    root?.addEventListener("focusout", onFocus);
    document.addEventListener("focusin", onFocus);
    return () => {
      root?.removeEventListener("focusout", onFocus);
      document.removeEventListener("focusin", onFocus);
    };
  }, [armedSource]);

  const { fitView, getViewport, setViewport } = useReactFlow<WorkerFlowNode, ProvenanceFlowEdge>();
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);

  // Measured edges come from the provenance store, filtered to workers
  // still on the canvas (an edge whose endpoint departed drops from the
  // graph but stays in the store — still findable via CausalityPanel).
  const live = new Set(workerIds);
  const measured = selectVisibleEdges(provenanceEdges, live);
  const starts = threads === undefined ? [] : recordedStarts(threads.rows, measured, live);
  const measuredEdges = toFlowEdges([...measured, ...starts], names);
  // The same rule for annotations: xyflow draws nothing for an edge with a
  // missing end, so the legend, the hint and the export must not count it.
  const visibleManualEdges = manualEdges.filter(
    (edge) => live.has(edge.source) && live.has(edge.target),
  );
  // An armed source that departed is no longer armed.
  const linkSource = armedSource !== null && live.has(armedSource) ? armedSource : null;

  // Layout: only measured edges feed ELK's crossing minimization; manual
  // annotations never did.
  const layoutNodes = workerIds.map((id) => ({ id }));
  const {
    positions,
    isLayouting,
    error: layoutError,
    runLayout,
  } = useElkLayout(layoutNodes, measuredEdges);

  // Rendered nodes are derived, never copied into state: exactly one per
  // live worker (a departed worker's node disappears with it), positioned
  // by a user drag if there was one, else by the latest layout.
  const nodes: WorkerFlowNode[] = workerIds.map((id, index) => {
    const ui = nodeUi.get(id);
    const row = rowOf(id);
    const label =
      threads === undefined || row === undefined
        ? workerLabels[id]
        : threadAriaLabel(row, threads.rows, live, hearing);
    return {
      id,
      type: "worker",
      position: ui?.position ?? positions.get(id) ?? ORIGIN,
      data: { workerId: id, index },
      ...(label !== undefined && { ariaLabel: label }),
      ...(linkSource === id && { className: "worker-graph__node--link-source" }),
      domAttributes: { "aria-keyshortcuts": "L" },
      deletable: false,
      selected: ui?.selected ?? false,
      dragging: ui?.dragging ?? false,
      ...(ui?.measured && { measured: ui.measured }),
    };
  });

  // The thread under the pointer, or with the focus, or the last one that was opened. Where a line led to
  // it that line stands out, and the others step back.
  const chosen = pointed ?? focused ?? nodes.find(({ selected }) => selected)?.id ?? null;
  const line = chosen === null ? NO_EDGE_IDS : lineTo(measuredEdges, chosen);
  const boxOf = new Map(
    nodes.map(({ id, position }): [string, Box] => [
      id,
      {
        ...position,
        width: NODE_WIDTH,
        height: nodeUi.get(id)?.measured?.height ?? NODE_HEIGHT,
      },
    ]),
  );
  const boxes = [...boxOf.values()];
  const allEdges = [...measuredEdges, ...visibleManualEdges];
  const ways = waysOf(
    allEdges.map(({ id, source, target, data }) => ({
      id,
      source,
      target,
      count: data?.count ?? 1,
    })),
    boxOf,
  );
  const edges = allEdges.map((edge): ProvenanceFlowEdge => {
    const selected = selectedEdgeIds.has(edge.id);
    const way: Standing = line.has(edge.id) ? "line" : "back";
    const standing = line.size === 0 ? undefined : way;
    return {
      ...edge,
      selected,
      ...(edge.data && {
        data: { ...edge.data, standing, way: ways.get(edge.id) },
        markerEnd: markerOf(edge.data.kind, selected ? "line" : standing),
      }),
      zIndex: standing === "line" ? 1 : 0,
    };
  });
  const overlayOpen = isLayouting || layoutError !== null;
  const presentKinds = new Set<GraphEdgeKind>(edges.flatMap((e) => (e.data ? [e.data.kind] : [])));
  const fitTop = legendClearance(presentKinds);
  const selectedManualIds = visibleManualEdges
    .filter((edge) => selectedEdgeIds.has(edge.id))
    .map((edge) => edge.id);

  // Beside the threads the map is there while a part of a thread is out of sight.
  const hasMiniMap = useViewportStore(
    (pane) =>
      showsMiniMap(pane.width) &&
      (threads === undefined || boxes.some((box) => !isInside(box, pane))),
  );

  /**
   * Beside the threads no word gets too small to read: what has no room is
   * reached by moving, and the view begins at the most urgent thread.
   */
  const fitThreads = (duration: number): void => {
    const urgency = (id: string): number => {
      const row = rowOf(id);
      const kind = row === undefined ? null : toldKind(row, hearing);
      return kind === null ? URGENCY.length : URGENCY.indexOf(kind);
    };
    const ids = nodes.map(({ id }) => id);
    const least = Math.min(...ids.map(urgency));
    const first = boxes[ids.findIndex((id) => urgency(id) === least)];
    if (first === undefined) return;
    const pane = { width, height };
    const isWhole = fits(boxes, { ...pane, pad: roomBeside(false) });
    const pad = roomBeside(!isWhole && showsMiniMap(width));
    void setViewport(viewOf(boxes, first, { ...pane, pad }), { duration });
  };
  const fitNow = useEffectEvent((): void => {
    const duration = reducedMotion ? 0 : 300;
    if (threads !== undefined) fitThreads(duration);
    else void fitView({ duration, padding: fitViewPadding(width, fitTop) });
  });

  // A hidden <Activity> (the List tab, another page) runs xyflow's effect
  // cleanups, which destroy its pan/zoom and reset its store, so the viewport
  // is saved as the graph hides and put back once xyflow has rebuilt itself.
  // The save is a layout effect: those run their cleanup before any passive one.
  // Nor is a link left armed there, for whoever comes back to it.
  useLayoutEffect(
    () => () => {
      savedViewport.current = getViewport();
      setLinkSource(null);
    },
    [getViewport],
  );
  useEffect(() => {
    if (savedViewport.current) void setViewport(savedViewport.current);
  }, [setViewport]);

  // Fit the view once per non-empty graph, after its first layout lands (with
  // no worker left xyflow unmounts, so the next graph starts at the default
  // viewport). The guard is consumed inside the rAF: while occluded, Chromium
  // suppresses rAF and a topology change cancels the pending fit — leaving
  // the guard unset lets the next layout completion schedule it again instead
  // of losing it forever.
  const isUnknown = threads !== undefined && !listed;
  const isEmpty = isUnknown || workerIds.length === 0;
  // A pane that has no size yet is fitted by the effect after this one, once it has.
  const hasPane = threads === undefined || width > 0;
  useEffect(() => {
    if (isEmpty) {
      initialFitDone.current = false;
      userMoved.current = false;
      return undefined;
    }
    if (!hasPane || isLayouting || positions.size === 0 || initialFitDone.current) return undefined;
    const raf = requestAnimationFrame(() => {
      initialFitDone.current = true;
      fitNow();
    });
    return () => cancelAnimationFrame(raf);
  }, [isEmpty, hasPane, isLayouting, positions]);

  // Refit when the pane changes size (the detail panel opens or closes, the
  // window resizes), and beside the threads when the log is read and says who
  // waits, or a new layout puts the nodes elsewhere, unless the user has moved
  // the view. What is compared keeps a re-run in which nothing changed from
  // moving anything: showing a hidden <Activity> runs every effect again.
  const layout = threads === undefined ? null : positions;
  useEffect(() => {
    const size = `${width}x${height}${isRead ? " read" : ""}`;
    if (width === 0 || (size === fittedSize.current && layout === fittedLayout.current)) return;
    fittedSize.current = size;
    fittedLayout.current = layout;
    if (!initialFitDone.current || userMoved.current) return;
    fitNow();
  }, [width, height, isRead, layout]);

  const onNodesChange: OnNodesChange<WorkerFlowNode> = (changes) => {
    setNodeUi((previous) => reduceNodeUi(previous, changes));
  };

  // Selection is tracked for every edge; only manual edges are removable
  // (measured edges are `deletable: false`, so xyflow never removes them).
  const onEdgesChange: OnEdgesChange<ProvenanceFlowEdge> = (changes) => {
    setSelectedEdgeIds((previous) => {
      let next = previous;
      for (const change of changes) {
        if (change.type === "select" && change.selected) next = next.union(new Set([change.id]));
        else if (change.type === "select" || change.type === "remove") {
          next = next.difference(new Set([change.id]));
        }
      }
      return next;
    });
    setManualEdges((current) => withoutRemovedEdges(current, changes));
  };

  // Drawing between handles adds a MANUAL annotation edge — kept visually
  // and structurally distinct from measured edges (own kind, own legend
  // group) so an annotation is never mistaken for a measured fact.
  const onConnect = (connection: Connection): void => {
    const { source, target } = connection;
    setManualEdges((current) => [
      ...current,
      manualEdge(`manual-${source}-${target}-${Date.now()}`, source, target),
    ]);
  };

  const deleteSelectedManualEdges = (): void => {
    const doomed = new Set(selectedManualIds);
    // The button goes with the last of them, and the focus is where the note began.
    const from = manualEdges.find(({ id }) => doomed.has(id))?.source;
    if (from !== undefined) focusNode(from);
    setManualEdges((current) => current.filter((edge) => !doomed.has(edge.id)));
    setSelectedEdgeIds((previous) => previous.difference(doomed));
  };

  /** What a key deletes goes with the focus on it: the thread at which it began has it then. */
  const onEdgesDelete: OnEdgesDelete<ProvenanceFlowEdge> = (gone) => {
    const on = document.activeElement?.closest(".react-flow__edge")?.getAttribute("data-id");
    const from = gone.find(({ id }) => id === on)?.source;
    if (from !== undefined) focusNode(from);
  };

  const openDetail = (workerId: string): void => {
    if (threads !== undefined) {
      threads.onOpen(workerId);
      return;
    }
    setSelectedId(workerId);
    setDetailOpen(true);
  };

  const openCausality = (edgeId: string): boolean => {
    const edge = measuredEdges.find(({ id }) => id === edgeId);
    const lastSeq = edge?.data?.lastSeq;
    if (edge === undefined || lastSeq === undefined) return false;
    if (threads === undefined) setCausalityTarget({ startSeq: lastSeq });
    // No event that this window holds stands for a start that only the log knows.
    else if (lastSeq === 0) threads.onOpen(edge.target);
    else threads.onStep(edge.target, lastSeq);
    return true;
  };

  const act = (row: ThreadRow, key: MenuAct): void => {
    if (key === "rename") setRenaming(row.id);
    else threads?.onAct(row, key);
  };
  const onRenamed = (row: ThreadRow, typed: string | null, stay: boolean): void => {
    if (stay) focusNode(row.id);
    setRenaming(null);
    if (typed !== null) rename(row, typed);
  };
  const focusNode = (id: string): void => {
    rootRef.current
      ?.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`)
      ?.focus({ preventScroll: true });
  };

  // A measured edge opens the causality inspector at its most recent
  // occurrence, or beside the threads the thread it leads to at that event;
  // a manual edge just selects (xyflow handles that).
  const handleEdgeClick: EdgeMouseHandler<ProvenanceFlowEdge> = (_event, edge) => {
    openCausality(edge.id);
  };

  const handleNodeClick: NodeMouseHandler<WorkerFlowNode> = ({ target }, node) => {
    // A press in the field of a title is no press on its node.
    if (target instanceof Element && target.closest("input") !== null) return;
    setLinkSource(null);
    openDetail(node.id);
  };

  const handleNodeContextMenu: NodeMouseHandler<WorkerFlowNode> = (event, node) => {
    const { clientX: x, clientY: y, buttons, currentTarget, target } = event;
    if (threads !== undefined) {
      const isField = target instanceof Element && target.closest("input") !== null;
      if (isField || rowOf(node.id) === undefined || !(currentTarget instanceof HTMLElement))
        return;
      event.preventDefault();
      setThreadMenu((current) => ({
        id: node.id,
        source: currentTarget,
        held: buttons !== 0,
        request: (current?.request ?? 0) + 1,
      }));
      return;
    }
    event.preventDefault();
    setContextMenu((current) => ({
      x,
      y,
      workerId: node.id,
      openOnRelease: buttons !== 0,
      request: (current?.request ?? 0) + 1,
    }));
  };

  // Keyboard activation for the focusable node and edge wrappers xyflow
  // renders (Enter/Space only select them natively): a node opens its
  // detail panel, a measured edge its causality trace. L arms a focused
  // node as an annotation source, and Enter/Space on another node then
  // draws the manual edge: xyflow's connection handles are not focusable,
  // so this is the keyboard route to onConnect.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!(event.target instanceof Element)) return;
    const element = event.target.closest<HTMLElement | SVGElement>(
      ".react-flow__node, .react-flow__edge",
    );
    const id = element?.getAttribute("data-id");
    if (!element || element !== event.target || !id) return;
    const isNode = element.classList.contains("react-flow__node");
    // The Enter that kept a title is still down, and would open the thread.
    if (event.repeat && event.key === "Enter") {
      event.preventDefault();
      return;
    }
    if (
      isNode &&
      event.key.toLowerCase() === "l" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault();
      setLinkSource(id);
      return;
    }
    if (event.key === "Escape") {
      setLinkSource(null);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    if (isNode) {
      event.preventDefault();
      if (linkSource === null) {
        openDetail(id);
        return;
      }
      if (linkSource !== id) {
        onConnect({ source: linkSource, target: id, sourceHandle: null, targetHandle: null });
      }
      setLinkSource(null);
    } else if (openCausality(id)) {
      event.preventDefault();
    }
  };

  // Before xyflow's own keys, which move a node that is selected: beside the
  // threads an arrow alone leads to the next node, and with Shift it moves one.
  const handleKeyDownFirst = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const { target, key, shiftKey, ctrlKey, metaKey, altKey } = event;
    if (threads === undefined || shiftKey || ctrlKey || metaKey || altKey) return;
    if (!(target instanceof HTMLElement && target.classList.contains("react-flow__node"))) return;
    const next = nodeBeside(nodes, target.getAttribute("data-id") ?? "", key);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    if (next !== null) focusNode(next);
  };

  const resetLayout = (): void => {
    userMoved.current = false;
    setNodeUi(
      (previous) =>
        new Map(previous.entries().map(([id, ui]) => [id, { ...ui, position: undefined }])),
    );
    runLayout();
  };

  const getWorkflow = (): WorkflowDefinition =>
    exportWorkflow(
      nodes.map((node) => ({
        id: node.id,
        type: node.type,
        position: node.position,
        data: { label: names[node.id] ?? node.id, index: node.data.index },
      })),
      visibleManualEdges,
    );

  // Imports apply to what is live: saved positions for workers still
  // running, and annotation edges whose two ends are both on the canvas.
  // Nothing is fabricated for a worker that is not running.
  const importWorkflow = (workflow: WorkflowDefinition): string => {
    const placed = workflow.nodes.filter((node) => live.has(node.id));
    const annotations = workflow.edges.filter(
      (edge) => live.has(edge.source) && live.has(edge.target),
    );
    setNodeUi((previous) => {
      const next = new Map(previous);
      for (const node of placed)
        next.set(node.id, { ...next.get(node.id), position: node.position });
      return next;
    });
    // An id already on the canvas, or repeated within the file, is added once.
    const known = new Set(manualEdges.map((edge) => edge.id));
    const added = annotations.filter((edge) => {
      if (known.has(edge.id)) return false;
      known.add(edge.id);
      return true;
    });
    setManualEdges((current) => [
      ...current,
      ...added.map((edge) => manualEdge(edge.id, edge.source, edge.target)),
    ]);
    return `Placed ${placed.length} Of ${workflow.nodes.length} Nodes, Added ${added.length} ${
      added.length === 1 ? "Annotation" : "Annotations"
    }`;
  };

  if (threads !== undefined && isEmpty) {
    return <NoThreads threads={threads} listed={listed} onSpawnRequest={onSpawnRequest} />;
  }
  if (isEmpty) {
    return (
      <EmptyState
        title="No Workers Running"
        body="Spawn A Worker To See The Topology"
        action={
          onSpawnRequest && (
            <Button variant="primary" size="sm" onClick={onSpawnRequest}>
              Spawn Worker
            </Button>
          )
        }
      />
    );
  }

  const menuRow = threadMenu === null ? undefined : rowOf(threadMenu.id);
  const failed = (id: string): boolean => {
    const row = rowOf(id);
    return row === undefined ? states[id] === "error" : toldKind(row, hearing) === "failed";
  };
  const inkOf = (id: string): string => {
    const row = rowOf(id);
    if (row !== undefined) return inkOfThread(toldKind(row, hearing));
    return waiting.includes(id) ? "var(--color-amber)" : STATE_COLOR[states[id] ?? "idle"];
  };

  // No line, and why: once the layout has settled, so that it does not flash under its veil.
  const why = !isLayouting && !layoutError && edges.length === 0 ? noLinks(threads) : null;
  const legend = <GraphLegend presentKinds={presentKinds} besideThreads={threads !== undefined} />;
  const controls = (
    <GraphControls
      fitTop={fitTop}
      onUserMove={() => {
        userMoved.current = true;
      }}
      onFitView={() => {
        userMoved.current = false;
      }}
      onFit={threads === undefined ? undefined : fitThreads}
      onResetLayout={resetLayout}
      onDeleteEdge={selectedManualIds.length > 0 ? deleteSelectedManualEdges : undefined}
      getWorkflow={getWorkflow}
      onImport={importWorkflow}
    />
  );

  return (
    <div ref={rootRef} className="worker-graph relative size-full">
      <p role="status" className="sr-only">
        {linkSource !== null
          ? `Linking From ${escapeForDisplay(names[linkSource] ?? linkSource)}: Focus Another ${threads === undefined ? "Worker" : "Thread"} And Press Enter, Or Escape To Cancel`
          : isLayouting
            ? "Computing Layout"
            : ""}
      </p>
      {/* The layout overlay stays mounted so CSS can fade it both ways:
          `starting:` fades it in when it leaves `display: none`, and
          `transition-discrete` holds `display` until the fade-out ends.
          Closed, it is inert (and out of the accessibility tree once
          hidden); the status line above carries the announcement. */}
      <div
        data-open={overlayOpen}
        inert={!overlayOpen}
        className={`absolute inset-0 z-20 items-center justify-center bg-void/50 transition-[opacity,display] transition-discrete duration-200 ease-out-cubic ${
          overlayOpen
            ? "flex opacity-100 starting:opacity-0"
            : "pointer-events-none hidden opacity-0"
        }`}
      >
        {layoutError ? (
          <div role="alert" className="flex max-w-80 flex-col items-center gap-3 p-6 text-center">
            <span className="text-[13px]/5 font-medium text-rose">{layoutError}</span>
            <Button variant="secondary" size="sm" onClick={runLayout}>
              Retry Layout
            </Button>
          </div>
        ) : (
          <div aria-hidden="true" className="flex flex-col items-center gap-2">
            <Spinner size="md" decorative className="text-fg" />
            <span className="text-[12px]/4 text-fg-muted">Computing Layout</span>
          </div>
        )}
      </div>

      {/* Beside the threads nothing but the overview map lies over them. */}
      {threads !== undefined && (
        <div className="page-bar graph-bar">
          {why === null ? legend : <p className="graph-why">{why}</p>}
          {controls}
        </div>
      )}

      <NodeThreadsContext
        value={threads === undefined ? null : { rows: threads.rows, isRead, renaming, onRenamed }}
      >
        <ReactFlow<WorkerFlowNode, ProvenanceFlowEdge>
          // Two graphs can stand in one document: its markers and descriptions are found by this.
          id={flowId}
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          // Beside the threads the theme of the page holds, which xyflow reads from <html>.
          {...(threads === undefined && { forceColorMode: "dark" })}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onEdgesDelete={onEdgesDelete}
          onConnect={onConnect}
          onNodeClick={handleNodeClick}
          onNodeContextMenu={handleNodeContextMenu}
          onNodeMouseEnter={(_event, node) => setPointed(node.id)}
          onNodeMouseLeave={() => setPointed(null)}
          onFocus={({ target }) =>
            setFocused(target.closest(".react-flow__node")?.getAttribute("data-id") ?? null)
          }
          onKeyDownCapture={handleKeyDownFirst}
          onEdgeClick={handleEdgeClick}
          onKeyDown={handleKeyDown}
          // Only a gesture reaches this; a fit or a zoom button does not.
          onMoveStart={() => {
            userMoved.current = true;
          }}
          // Below xyflow's default 0.5, where a fit in the narrow pane beside the
          // detail panel already cuts a graph three nodes wide.
          minZoom={0.2}
          onBlur={() => setFocused(null)}
          // 13 flipped this default to true to ease reconnecting overlapping
          // edges; this app has no reconnect, so selection keeps 12's stacking.
          elevateEdgesOnSelect={false}
          deleteKeyCode={causalityTarget ? null : ["Backspace", "Delete"]}
          ariaLabelConfig={threads === undefined ? ARIA_LABELS : THREAD_ARIA_LABELS}
          proOptions={{ hideAttribution: true }}
        >
          {threads === undefined && <Background gap={20} size={1} />}

          {threads === undefined && legend}

          {threads === undefined && why !== null && (
            <Panel
              position="bottom-center"
              title="Provenance Edges Are Session-Scoped In v1 — A Reload Shows Nodes Without Historical Edges By Design."
              className="graph-hint"
            >
              {why}
            </Panel>
          )}

          {hasMiniMap && (
            <MiniMap<WorkerFlowNode>
              position="bottom-left"
              width={160}
              height={110}
              // One that failed is an outline: it is told from one that waits without its hue.
              nodeColor={(node) => (failed(node.id) ? "transparent" : inkOf(node.id))}
              nodeStrokeColor={(node) => inkOf(node.id)}
              nodeStrokeWidth={12}
            />
          )}
          {threads === undefined && controls}
        </ReactFlow>
      </NodeThreadsContext>

      {threads !== undefined && threadMenu !== null && menuRow !== undefined && (
        <ThreadMenu
          key={threadMenu.request}
          thread={menuRow}
          rows={threads.rows}
          source={threadMenu.source}
          held={threadMenu.held}
          onRow={false}
          onAct={act}
          onClose={() => setThreadMenu((current) => (current === threadMenu ? null : current))}
        />
      )}

      {contextMenu && (
        <GraphContextMenu
          // Every right-click mounts a fresh menu, which takes focus as it
          // opens; the replaced one's late `onClose` then no longer matches
          // and is ignored. A gesture cancelled before its release calls
          // `onClose` too, so an unopened menu is not left mounted.
          key={contextMenu.request}
          x={contextMenu.x}
          y={contextMenu.y}
          workerId={contextMenu.workerId}
          openOnRelease={contextMenu.openOnRelease}
          onInspect={() => openDetail(contextMenu.workerId)}
          onClose={() => setContextMenu((current) => (current === contextMenu ? null : current))}
        />
      )}
    </div>
  );
}

/**
 * Who started whom, among the threads that run now or, on the classic page,
 * its workers: ELK layout, zoom, a menu on each node, notes, export and import
 * of the layout, and an overview map.
 *
 * Its lines are measured facts: what this window heard on `swarm://events`
 * (`#store/provenance`), and beside the threads also who started whom as the
 * log has it. A person's own notes are drawn apart from them. Where there is no
 * line it says why, and draws none of its own.
 */
export function WorkerGraph(props: WorkerGraphProps): React.ReactElement {
  return (
    <ReactFlowProvider>
      <WorkerGraphInner {...props} />
    </ReactFlowProvider>
  );
}
