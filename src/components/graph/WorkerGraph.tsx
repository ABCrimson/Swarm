import "./graph.css";

import type {
  AriaLabelConfig,
  Connection,
  Dimensions,
  EdgeChangeset,
  EdgeMouseHandler,
  EdgeTypes,
  NodeChange,
  NodeMouseHandler,
  NodeTypes,
  OnEdgesChange,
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
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { GraphContextMenu } from "#components/graph/GraphContextMenu";
import { fitViewPadding, GraphControls, showsMiniMap } from "#components/graph/GraphControls";
import { GraphLegend, legendClearance } from "#components/graph/GraphLegend";
import type { GraphEdgeKind, ProvenanceFlowEdge } from "#components/graph/ProvenanceEdge";
import { KIND_LABEL, KIND_STYLE, ProvenanceEdge } from "#components/graph/ProvenanceEdge";
import type { WorkerFlowNode } from "#components/graph/WorkerNode";
import { WorkerNode } from "#components/graph/WorkerNode";
import { stateLabels } from "#components/ui/Badge";
import { Button } from "#components/ui/Button";
import { EmptyState } from "#components/ui/EmptyState";
import { Spinner } from "#components/ui/Spinner";
import { useElkLayout } from "#hooks/useElkLayout";
import { useWaitingWorkers } from "#hooks/useWaitingWorkers";
import { escapeForDisplay } from "#lib/display-escape";
import type { WorkflowDefinition } from "#lib/workflow";
import { exportWorkflow } from "#lib/workflow";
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

// What a screen reader hears on focus. xyflow's defaults say Delete removes a
// node, which is false here (nodes and measured edges are not deletable), and
// name neither what Enter opens nor the L shortcut.
const ARIA_LABELS = {
  "node.a11yDescription.default":
    "Press Enter To Open The Worker's Details, Then Use The Arrow Keys To Move The Node. Press L To Start An Annotation, Then Enter On Another Worker To Draw It.",
  "edge.a11yDescription.default":
    "Press Enter To Open The Causality Trace Of A Measured Edge, Or To Select A Manual Annotation, Which Delete Removes.",
} satisfies Partial<AriaLabelConfig>;

const ORIGIN: XYPosition = { x: 0, y: 0 };
const NO_EDGE_IDS: ReadonlySet<string> = new Set();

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

/** State per worker id, for the minimap's fill (the nodes read their own). */
const selectStates = (s: {
  workers: ReadonlyMap<string, Worker>;
}): Record<string, WorkerState | undefined> =>
  Object.fromEntries(s.workers.values().map((w) => [w.id, w.state]));

/** The minimap block's fill per state: the `--node-color` of the node itself (graph.css), so a waiting worker is amber in both. */
const STATE_COLOR: Record<WorkerState, string> = {
  idle: "var(--color-border-3)",
  running: "var(--color-plasma)",
  paused: "var(--color-amber)",
  error: "var(--color-rose)",
};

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
    markerEnd: { type: MarkerType.ArrowClosed, color: KIND_STYLE[r.kind].stroke },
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
    markerEnd: { type: MarkerType.ArrowClosed, color: KIND_STYLE.manual.stroke },
    ariaLabel: "Manual Annotation",
    data: { kind: "manual" },
  };
}

function WorkerGraphInner({
  onSpawnRequest,
  onOpen,
}: {
  readonly onSpawnRequest?: (() => void) | undefined;
  readonly onOpen?: ((workerId: string) => void) | undefined;
}): React.ReactElement {
  // Graph-only projections with shallow equality: a PTY output chunk
  // (which replaces the worker object) leaves every record unchanged, so
  // the graph re-renders only when a worker is added, removed, renamed or
  // changes state/PID, or starts or stops waiting for an approval. Nodes read their own live fields (see WorkerNode).
  const names = useWorkerStore(useShallow(selectNames));
  const waiting = useWaitingWorkers();
  const nodeLabels = useWorkerStore(useShallow(selectNodeLabels(waiting)));
  const states = useWorkerStore(useShallow(selectStates));
  const workerIds = Object.keys(nodeLabels);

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
  const initialFitDone = useRef(false);

  // True once the user panned or zoomed: their view then stays put until they
  // ask for a fit (Fit View, Reset Layout).
  const userMoved = useRef(false);
  const fittedSize = useRef("");
  const savedViewport = useRef<Viewport | null>(null);

  const { fitView, getViewport, setViewport } = useReactFlow<WorkerFlowNode, ProvenanceFlowEdge>();
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);

  // Measured edges come from the provenance store, filtered to workers
  // still on the canvas (an edge whose endpoint departed drops from the
  // graph but stays in the store — still findable via CausalityPanel).
  const live = new Set(workerIds);
  const measuredEdges = toFlowEdges(selectVisibleEdges(provenanceEdges, live), names);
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
    const label = nodeLabels[id];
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

  const edges = [...measuredEdges, ...visibleManualEdges].map((edge) => ({
    ...edge,
    selected: selectedEdgeIds.has(edge.id),
  }));
  const overlayOpen = isLayouting || layoutError !== null;
  const presentKinds = new Set<GraphEdgeKind>(edges.flatMap((e) => (e.data ? [e.data.kind] : [])));
  const fitTop = legendClearance(presentKinds);
  const selectedManualIds = visibleManualEdges
    .filter((edge) => selectedEdgeIds.has(edge.id))
    .map((edge) => edge.id);

  // A hidden <Activity> (the List tab, another page) runs xyflow's effect
  // cleanups, which destroy its pan/zoom and reset its store, so the viewport
  // is saved as the graph hides and put back once xyflow has rebuilt itself.
  // The save is a layout effect: those run their cleanup before any passive one.
  useLayoutEffect(
    () => () => {
      savedViewport.current = getViewport();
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
  const isEmpty = workerIds.length === 0;
  useEffect(() => {
    if (isEmpty) {
      initialFitDone.current = false;
      userMoved.current = false;
      return undefined;
    }
    if (isLayouting || positions.size === 0 || initialFitDone.current) return undefined;
    const raf = requestAnimationFrame(() => {
      initialFitDone.current = true;
      void fitView({ duration: reducedMotion ? 0 : 300, padding: fitViewPadding(width, fitTop) });
    });
    return () => cancelAnimationFrame(raf);
  }, [isEmpty, isLayouting, positions, fitView, reducedMotion, width, fitTop]);

  // Refit when the pane changes size (the detail panel opens or closes, the
  // window resizes), unless the user has moved the view. The compared size
  // keeps a re-run without a new size from moving anything: showing a hidden
  // <Activity> runs every effect again, and a new edge kind grows the legend.
  useEffect(() => {
    const size = `${width}x${height}`;
    if (width === 0 || size === fittedSize.current) return;
    fittedSize.current = size;
    if (!initialFitDone.current || userMoved.current) return;
    void fitView({ duration: reducedMotion ? 0 : 300, padding: fitViewPadding(width, fitTop) });
  }, [width, height, fitView, reducedMotion, fitTop]);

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
    setManualEdges((current) => current.filter((edge) => !doomed.has(edge.id)));
    setSelectedEdgeIds((previous) => previous.difference(doomed));
  };

  const openDetail = (workerId: string): void => {
    if (onOpen !== undefined) {
      onOpen(workerId);
      return;
    }
    setSelectedId(workerId);
    setDetailOpen(true);
  };

  const openCausality = (edgeId: string): boolean => {
    const measured = measuredEdges.find((edge) => edge.id === edgeId);
    const lastSeq = measured?.data?.lastSeq;
    if (measured === undefined || lastSeq === undefined) return false;
    if (onOpen !== undefined) {
      onOpen(measured.target);
      return true;
    }
    setCausalityTarget({ startSeq: lastSeq });
    return true;
  };

  // A measured edge opens the causality inspector at its most recent
  // occurrence; a manual edge just selects (xyflow handles that).
  const handleEdgeClick: EdgeMouseHandler<ProvenanceFlowEdge> = (_event, edge) => {
    openCausality(edge.id);
  };

  const handleNodeClick: NodeMouseHandler<WorkerFlowNode> = (_event, node) => {
    setLinkSource(null);
    openDetail(node.id);
  };

  const handleNodeContextMenu: NodeMouseHandler<WorkerFlowNode> = (event, node) => {
    event.preventDefault();
    const { clientX: x, clientY: y, buttons } = event;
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

  return (
    <div className="worker-graph relative size-full">
      <p role="status" className="sr-only">
        {linkSource !== null
          ? `Linking From ${escapeForDisplay(names[linkSource] ?? linkSource)}: Focus Another Worker And Press Enter, Or Escape To Cancel`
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
        className={`absolute inset-0 z-20 items-center justify-center rounded-lg bg-void/50 backdrop-blur-[2px] transition-[opacity,display] transition-discrete duration-200 ease-out-cubic ${
          overlayOpen
            ? "flex opacity-100 starting:opacity-0"
            : "pointer-events-none hidden opacity-0"
        }`}
      >
        {layoutError ? (
          <div role="alert" className="flex max-w-80 flex-col items-center gap-3 p-6 text-center">
            <span className="font-body text-[0.875rem] font-semibold text-rose">{layoutError}</span>
            <Button variant="secondary" size="sm" onClick={runLayout}>
              Retry Layout
            </Button>
          </div>
        ) : (
          <div aria-hidden="true" className="flex flex-col items-center gap-2">
            <Spinner size="lg" decorative className="text-plasma" />
            <span className="font-body text-[0.75rem] text-fg-dim">Computing Layout</span>
          </div>
        )}
      </div>

      <ReactFlow<WorkerFlowNode, ProvenanceFlowEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        forceColorMode="dark"
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeClick={handleNodeClick}
        onNodeContextMenu={handleNodeContextMenu}
        onEdgeClick={handleEdgeClick}
        onKeyDown={handleKeyDown}
        // Only a gesture reaches this; a fit or a zoom button does not.
        onMoveStart={() => {
          userMoved.current = true;
        }}
        // Below xyflow's default 0.5, where a fit in the narrow pane beside the
        // detail panel already cuts a graph three nodes wide.
        minZoom={0.2}
        // Focus leaving the graph disarms a pending link. (On the flow
        // wrapper, not the outer div: Biome rejects handlers on static elements.)
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setLinkSource(null);
        }}
        // 13 flipped this default to true to ease reconnecting overlapping
        // edges; this app has no reconnect, so selection keeps 12's stacking.
        elevateEdgesOnSelect={false}
        deleteKeyCode={causalityTarget ? null : ["Backspace", "Delete"]}
        ariaLabelConfig={ARIA_LABELS}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={20} size={1} />

        <GraphLegend presentKinds={presentKinds} />

        {/* Empty-causality hint: workers exist but nothing measured has
            happened between them yet (e.g. three hand-spawned workers) —
            an honest, quiet canvas rather than a fabricated chain. Shown
            only once layout has settled, so it doesn't flash during the
            computing-layout overlay. */}
        {!isLayouting && !layoutError && edges.length === 0 && (
          <Panel
            position="bottom-center"
            title="Provenance Edges Are Session-Scoped In v1 — A Reload Shows Nodes Without Historical Edges By Design."
            className="rounded-[999px] border border-border bg-[oklch(0.12_0.03_220/0.75)] px-3.5 py-1.5 font-body text-[0.6875rem] text-fg-dim backdrop-blur-[8px]"
          >
            No Measured Causality Yet
          </Panel>
        )}

        {showsMiniMap(width) && (
          <MiniMap<WorkerFlowNode>
            position="bottom-left"
            width={160}
            height={110}
            nodeColor={(node) =>
              waiting.includes(node.id)
                ? "var(--color-amber)"
                : STATE_COLOR[states[node.id] ?? "idle"]
            }
          />
        )}
        <GraphControls
          fitTop={fitTop}
          onUserMove={() => {
            userMoved.current = true;
          }}
          onFitView={() => {
            userMoved.current = false;
          }}
          onResetLayout={resetLayout}
          onDeleteEdge={selectedManualIds.length > 0 ? deleteSelectedManualEdges : undefined}
          getWorkflow={getWorkflow}
          onImport={importWorkflow}
        />
      </ReactFlow>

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
 * Interactive Workers topology graph (measured causality): ELK layout,
 * node context menu, zoom controls, annotation edge drawing, workflow
 * export/import and a mini-map.
 *
 * Edges are MEASURED causal facts derived from stamped `swarm://events`
 * envelopes (see `#store/provenance`) — spawn/kill/command/message —
 * plus user-drawn `manual` annotations, kept visually and structurally
 * distinct. Workers with no measured causality render with zero edges
 * and a quiet "No Measured Causality Yet" hint; nothing is ever
 * fabricated. Motion honours the user's reduced-motion preference.
 * With no workers it renders the shared EmptyState, whose action is a
 * "Spawn Worker" button when `onSpawnRequest` is given.
 */
export function WorkerGraph({
  onSpawnRequest,
  onOpen,
}: {
  readonly onSpawnRequest?: (() => void) | undefined;
  /** Opens a worker, or the one that an edge leads to, in place of the Workers page's own panels. */
  readonly onOpen?: ((workerId: string) => void) | undefined;
}): React.ReactElement {
  return (
    <ReactFlowProvider>
      <WorkerGraphInner onSpawnRequest={onSpawnRequest} onOpen={onOpen} />
    </ReactFlowProvider>
  );
}
