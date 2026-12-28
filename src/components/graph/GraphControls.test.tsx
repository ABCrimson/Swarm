// ── GraphControls ───────────────────────────────────
//
// Zoom-key gating: GraphControls' document-level +/-/0 listener must stay
// quiet while the causality inspector is open (its keys still bubble to
// document), or typing "0" there would fit-view the canvas behind it. It
// also acts only while focus is inside the graph and never with
// Ctrl/Cmd/Alt, which are the browser's page-zoom shortcuts.
//
// Workflow files: Export/Import need the Tauri dialog + fs plugins, so
// they only render in the desktop app; the dialog awaits sit inside the
// try, and an imported file is validated before it reaches the graph.
//
// `useReactFlow` is mocked (d3-zoom's animated viewport never settles
// deterministically under jsdom), so zoom assertions are on the calls.

import { open, save } from "@tauri-apps/plugin-dialog";
import { readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReactFlowProvider } from "@xyflow/react";
import { createStore, Provider } from "jotai";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fitViewPadding, GraphControls, showsMiniMap } from "#components/graph/GraphControls";
import type { WorkflowDefinition } from "#lib/workflow";
import { causalityInspectorAtom } from "#store/ui";

const { zoomIn, zoomOut, fitView } = vi.hoisted(() => ({
  zoomIn: vi.fn(),
  zoomOut: vi.fn(),
  fitView: vi.fn(),
}));

vi.mock(import("@xyflow/react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useReactFlow: (() => ({ zoomIn, zoomOut, fitView })) as never,
}));

/** `true` makes the active transport report no workspace browsing (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
}));

const WORKFLOW: WorkflowDefinition = {
  id: "wf-1",
  name: "Saved",
  nodes: [{ id: "w-a", type: "worker", position: { x: 1, y: 2 }, data: {} }],
  edges: [],
};

function renderControls(onImport = vi.fn(() => "Placed 1 Of 1 Nodes, Added 0 Annotations")) {
  const store = createStore();
  const onUserMove = vi.fn();
  const onFitView = vi.fn();
  render(
    <Provider store={store}>
      <ReactFlowProvider>
        <div className="worker-graph">
          <GraphControls
            fitTop={88}
            onUserMove={onUserMove}
            onFitView={onFitView}
            onResetLayout={vi.fn()}
            getWorkflow={() => WORKFLOW}
            onImport={onImport}
          />
        </div>
      </ReactFlowProvider>
    </Provider>,
  );
  return { store, onImport, onUserMove, onFitView };
}

describe("fitViewPadding", () => {
  it("reserves the bottom for the minimap exactly where the minimap shows", () => {
    expect(showsMiniMap(640)).toBe(true);
    expect(fitViewPadding(640, 88).bottom).toBe("136px");
    expect(showsMiniMap(639)).toBe(false);
    expect(fitViewPadding(639, 88).bottom).toBe("56px");
  });
});

describe("GraphControls — zoom-key gating", () => {
  it("responds to +/-/0 when the causality inspector is closed", async () => {
    const user = userEvent.setup();
    renderControls();
    screen.getByRole("button", { name: "Fit View (0)" }).focus();

    await user.keyboard("+-0");

    expect(zoomIn).toHaveBeenCalledTimes(1);
    expect(zoomOut).toHaveBeenCalledTimes(1);
    expect(fitView).toHaveBeenCalledTimes(1);
    // No ReactFlow measures a pane here, so the store's width is still 0.
    expect(fitView).toHaveBeenCalledWith({ duration: 300, padding: fitViewPadding(0, 88) });
  });

  it("reports a zoom as the user's move and a fit as giving the view back", async () => {
    const user = userEvent.setup();
    const { onUserMove, onFitView } = renderControls();

    await user.click(screen.getByRole("button", { name: "Zoom In (+)" }));
    await user.click(screen.getByRole("button", { name: "Zoom Out (-)" }));
    expect(onUserMove).toHaveBeenCalledTimes(2);
    expect(onFitView).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Fit View (0)" }));
    expect(onUserMove).toHaveBeenCalledTimes(2);
    expect(onFitView).toHaveBeenCalledTimes(1);
  });

  it("ignores +/-/0 entirely while the causality inspector is open", async () => {
    const user = userEvent.setup();
    const { store } = renderControls();
    act(() => store.set(causalityInspectorAtom, { startSeq: 1 }));
    screen.getByRole("button", { name: "Fit View (0)" }).focus();

    await user.keyboard("+-0");

    expect(zoomIn).not.toHaveBeenCalled();
    expect(zoomOut).not.toHaveBeenCalled();
    expect(fitView).not.toHaveBeenCalled();
  });

  it("resumes responding to zoom keys once the inspector closes (no re-subscription needed)", async () => {
    const user = userEvent.setup();
    const { store } = renderControls();
    act(() => store.set(causalityInspectorAtom, { startSeq: 1 }));
    act(() => store.set(causalityInspectorAtom, null));
    screen.getByRole("button", { name: "Fit View (0)" }).focus();

    await user.keyboard("+");

    expect(zoomIn).toHaveBeenCalledTimes(1);
  });
});

describe("GraphControls — zoom-key scope", () => {
  it("ignores zoom keys pressed while focus is outside the graph", async () => {
    const user = userEvent.setup();
    renderControls();
    expect(document.body).toHaveFocus();

    await user.keyboard("+-0");

    expect(zoomIn).not.toHaveBeenCalled();
    expect(zoomOut).not.toHaveBeenCalled();
    expect(fitView).not.toHaveBeenCalled();
  });

  it("leaves Ctrl/Cmd/Alt chords to the browser (page zoom)", async () => {
    const user = userEvent.setup();
    renderControls();
    screen.getByRole("button", { name: "Fit View (0)" }).focus();

    await user.keyboard("{Control>}={/Control}{Meta>}-{/Meta}{Alt>}0{/Alt}");

    expect(zoomIn).not.toHaveBeenCalled();
    expect(zoomOut).not.toHaveBeenCalled();
    expect(fitView).not.toHaveBeenCalled();
  });
});

describe("GraphControls — workflow files", () => {
  afterEach(() => {
    web.on = false;
  });

  it("hides Export/Import when the transport cannot browse files, even with a Tauri bridge", () => {
    web.on = true;
    vi.stubGlobal("isTauri", true);
    renderControls();

    expect(screen.queryByRole("button", { name: "Export Workflow" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import Workflow" })).not.toBeInTheDocument();
  });

  it("hides Export/Import outside the desktop app (no Tauri dialog/fs plugins)", () => {
    renderControls();

    expect(screen.queryByRole("button", { name: "Export Workflow" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import Workflow" })).not.toBeInTheDocument();
  });

  describe("in the desktop app", () => {
    beforeEach(() => {
      vi.stubGlobal("isTauri", true);
    });

    it("validates the file and hands a valid workflow to onImport", async () => {
      const user = userEvent.setup();
      vi.mocked(open).mockResolvedValueOnce("/tmp/wf.json");
      vi.mocked(readTextFile).mockResolvedValueOnce(JSON.stringify(WORKFLOW));
      const { onImport } = renderControls();

      await user.click(screen.getByRole("button", { name: "Import Workflow" }));

      await waitFor(() => expect(onImport).toHaveBeenCalledWith(WORKFLOW));
      expect(toast.success).toHaveBeenCalledWith("Workflow Imported", {
        description: "Placed 1 Of 1 Nodes, Added 0 Annotations",
      });
    });

    // The save dialog's path is filesystem-controlled, so the toast shows it
    // escaped as a path: a backslash before `n` is doubled, a bidi control spelled out.
    it("names the exported file's path escaped as a path", async () => {
      const user = userEvent.setup();
      const path = `C:\\new\\wf${String.fromCodePoint(0x202e)}nosj.json`;
      vi.mocked(save).mockResolvedValueOnce(path);
      renderControls();

      await user.click(screen.getByRole("button", { name: "Export Workflow" }));

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Workflow Exported", {
          description: String.raw`C:\new\wf<U+202E>nosj.json`,
        }),
      );
      expect(writeTextFile).toHaveBeenCalledWith(path, JSON.stringify(WORKFLOW, null, 2));
    });

    it("rejects a file that is not a workflow without touching the graph", async () => {
      const user = userEvent.setup();
      vi.mocked(open).mockResolvedValueOnce("/tmp/wf.json");
      vi.mocked(readTextFile).mockResolvedValueOnce(JSON.stringify({ name: "No Nodes" }));
      const { onImport } = renderControls();

      await user.click(screen.getByRole("button", { name: "Import Workflow" }));

      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Import Failed");
      expect(onImport).not.toHaveBeenCalled();
    });

    it("reports a failing file dialog as a toast instead of an unhandled rejection", async () => {
      const user = userEvent.setup();
      vi.mocked(open).mockRejectedValueOnce(new Error("dialog\u202E unavailable"));
      renderControls();

      await user.click(screen.getByRole("button", { name: "Import Workflow" }));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Import Failed", {
          description: String.raw`dialog\u202E unavailable`,
        }),
      );
    });
  });
});
