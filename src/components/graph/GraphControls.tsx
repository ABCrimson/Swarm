import { open, save } from "@tauri-apps/plugin-dialog";
import { readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import type { FitViewOptions } from "@xyflow/react";
import { useReactFlow, useViewportStore } from "@xyflow/react";
import { useAtomValue } from "jotai";
import { useEffect, useEffectEvent } from "react";
import { toast } from "sonner";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { hasCapability, isTauri } from "#lib/tauri";
import type { WorkflowDefinition } from "#lib/workflow";
import { parseWorkflow } from "#lib/workflow";
import { causalityInspectorAtom, reducedMotionAtom } from "#store/ui";

/** True when the graph pane is wide enough to spare a corner for the minimap. */
export function showsMiniMap(width: number): boolean {
  return width >= 640;
}

/**
 * The room (px) that xyflow's fit leaves around the nodes in a pane of `width`
 * px, so that no node ends up under an overlay of the classic page: the edge
 * legend above (`top`, from `legendClearance`), the button column on the right,
 * and the minimap (or, without it, the sentence about links that are not there)
 * below.
 */
export function fitViewPadding(width: number, top: number) {
  return {
    top: `${top}px`,
    right: "72px",
    bottom: showsMiniMap(width) ? "136px" : "56px",
    left: "24px",
  } satisfies FitViewOptions["padding"];
}

/** The room beside the threads, where the overview map alone lies over the canvas: legend and buttons have a bar of their own. */
export const roomBeside = (hasMiniMap: boolean) => ({
  top: 24,
  right: 32,
  bottom: hasMiniMap ? 136 : 24,
  left: 32,
});

interface GraphControlsProps {
  /** The room (px) Fit View keeps free above the nodes for the edge legend. */
  readonly fitTop: number;
  /** The user zoomed: the view is theirs, so nothing may refit it on its own. */
  readonly onUserMove: () => void;
  /** The user asked for a fit, which hands the view back to automatic refits. */
  readonly onFitView: () => void;
  /**
   * Fits the view in place of xyflow's own fit, which makes the nodes as small as it takes. Given
   * beside the threads, where the buttons are a row of the bar over the canvas.
   */
  readonly onFit?: ((duration: number) => void) | undefined;
  readonly onResetLayout: () => void;
  /** Present while a manual edge is selected. */
  readonly onDeleteEdge?: (() => void) | undefined;
  /** Snapshot of the graph to write out (layout + manual annotations). */
  readonly getWorkflow: () => WorkflowDefinition;
  /** Applies a validated workflow; returns a Title Case summary for the toast. */
  readonly onImport: (workflow: WorkflowDefinition) => string;
}

function ControlButton({
  onClick,
  label,
  children,
}: {
  readonly onClick: () => void;
  readonly label: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  return (
    <button type="button" className="graph-control" onClick={onClick} aria-label={label}>
      {children}
    </button>
  );
}

/** True when a key event comes from a text field (shortcuts must not steal typing). */
function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
  );
}

/**
 * The toolbar of the graph: zoom, fit view, reset
 * layout, delete the selected annotation edge, and export/import of the
 * layout and annotations as a workflow file.
 *
 * Keyboard shortcuts: `+`/`=` zoom in, `-` zoom out, `0` fit view, active
 * only while focus is inside the graph, never with Ctrl/Cmd/Alt (browser
 * zoom), and ignored while typing or while the causality inspector is open.
 * Export/Import use the Tauri dialog and fs plugins, so they only appear when the
 * transport offers workspace browsing and the Tauri bridge is present (not on the
 * `swarmd`-served browser page).
 */
export function GraphControls({
  fitTop,
  onUserMove,
  onFitView,
  onFit,
  onResetLayout,
  onDeleteEdge,
  getWorkflow,
  onImport,
}: GraphControlsProps): React.ReactElement {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const width = useViewportStore((s) => s.width);
  const causalityOpen = useAtomValue(causalityInspectorAtom) !== null;
  const reducedMotion = useAtomValue(reducedMotionAtom);
  const filesAvailable = hasCapability("workspaceBrowsing") && isTauri();

  const handleZoomIn = (): void => {
    onUserMove();
    void zoomIn({ duration: reducedMotion ? 0 : 200 });
  };
  const handleZoomOut = (): void => {
    onUserMove();
    void zoomOut({ duration: reducedMotion ? 0 : 200 });
  };
  const handleFitView = (): void => {
    onFitView();
    const duration = reducedMotion ? 0 : 300;
    if (onFit !== undefined) onFit(duration);
    else void fitView({ duration, padding: fitViewPadding(width, fitTop) });
  };

  const handleExport = async (): Promise<void> => {
    try {
      const filePath = await save({
        title: "Export Workflow",
        defaultPath: `workflow-${Date.now()}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!filePath) return;
      await writeTextFile(filePath, JSON.stringify(getWorkflow(), null, 2));
      toast.success("Workflow Exported", { description: escapePathForDisplay(filePath) });
    } catch (err) {
      toast.error("Export Failed", { description: escapeForDisplay(errorMessage(err)) });
    }
  };

  const handleImport = async (): Promise<void> => {
    try {
      const filePath = await open({
        title: "Import Workflow",
        multiple: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!filePath) return;
      const workflow = parseWorkflow(await readTextFile(filePath));
      toast.success("Workflow Imported", { description: onImport(workflow) });
    } catch (err) {
      toast.error("Import Failed", { description: escapeForDisplay(errorMessage(err)) });
    }
  };

  // Registered once; the Effect Event always sees the latest inspector
  // state and viewport actions. The listener is document-level, so it is
  // gated on focus inside `.worker-graph` and on the causality inspector
  // (whose own keys must not zoom the canvas behind it).
  const onShortcut = useEffectEvent((e: KeyboardEvent): void => {
    if (causalityOpen || isTypingTarget(e.target)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!(e.target instanceof Element) || !e.target.closest(".worker-graph")) return;
    if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      handleZoomIn();
    } else if (e.key === "-") {
      e.preventDefault();
      handleZoomOut();
    } else if (e.key === "0") {
      e.preventDefault();
      handleFitView();
    }
  });

  useEffect(() => {
    const listener = (e: KeyboardEvent): void => onShortcut(e);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, []);

  return (
    <div
      role="toolbar"
      aria-label="Graph Controls"
      aria-orientation={onFit === undefined ? "vertical" : "horizontal"}
      className="graph-controls"
    >
      {onDeleteEdge && (
        <ControlButton onClick={onDeleteEdge} label="Delete Selected Edge">
          <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M4 4l8 8M12 4l-8 8"
              className="stroke-rose"
              strokeWidth={1.5}
              strokeLinecap="round"
            />
          </svg>
        </ControlButton>
      )}

      <ControlButton onClick={handleZoomIn} label="Zoom In (+)">
        <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
        </svg>
      </ControlButton>

      <ControlButton onClick={handleZoomOut} label="Zoom Out (-)">
        <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M3 8h10" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
        </svg>
      </ControlButton>

      <ControlButton onClick={handleFitView} label="Fit View (0)">
        <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M2 6V3a1 1 0 011-1h3M10 2h3a1 1 0 011 1v3M14 10v3a1 1 0 01-1 1h-3M6 14H3a1 1 0 01-1-1v-3"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </ControlButton>

      <ControlButton onClick={onResetLayout} label="Reset Layout">
        <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M2 8a6 6 0 0111.46-2.46M14 8a6 6 0 01-11.46 2.46"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
          />
          <path
            d="M14 2v4h-4M2 14v-4h4"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </ControlButton>

      {filesAvailable && (
        <>
          <ControlButton onClick={() => void handleExport()} label="Export Workflow">
            <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M8 2v8M5 7l3 3 3-3M3 12v1a1 1 0 001 1h8a1 1 0 001-1v-1"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </ControlButton>

          <ControlButton onClick={() => void handleImport()} label="Import Workflow">
            <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M8 10V2M5 5l3-3 3 3M3 12v1a1 1 0 001 1h8a1 1 0 001-1v-1"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </ControlButton>
        </>
      )}
    </div>
  );
}
