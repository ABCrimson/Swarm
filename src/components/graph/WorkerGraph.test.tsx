// ── WorkerGraph — measured edges replace fabricated ones ─────────────
//
// The empty-state acceptance test: three hand-spawned workers with no
// measured causality must render as three nodes with ZERO edges and the
// quiet "No Measured Causality Yet" hint — never a fabricated "Spawn Order"
// chain. This file also proves the manual-acceptance parity case: worker
// A's AI spawning B + running a command yields exactly A->B spawn + A->B
// command, no chain edges.
//
// The interaction suite below covers the node context menu (its actions
// reach the backend), the derived node list (a departed worker's node
// goes with it), xyflow's delete keys (never a live worker), workflow
// import, and render isolation from PTY output.

// The node context menu is a native popover (see the shim's header).
import "#test/top-layer-shim";

import { open, save } from "@tauri-apps/plugin-dialog";
import { readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactFlowInstance } from "@xyflow/react";
import { EdgeChangeset, MarkerType, NodeChangeset } from "@xyflow/react";
import { getDefaultStore } from "jotai";
import { Activity, Profiler } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fitViewPadding } from "#components/graph/GraphControls";
import type { ProvenanceFlowEdge } from "#components/graph/ProvenanceEdge";
import {
  type GraphThreads,
  lineTo,
  reduceNodeUi,
  toFlowEdges,
  WorkerGraph,
  withoutRemovedEdges,
} from "#components/graph/WorkerGraph";
import type { WorkerFlowNode } from "#components/graph/WorkerNode";
import { KillWorkerDialog } from "#components/worker/KillWorkerDialog";
import type { DomainEvent } from "#lib/event-bus";
import type { PermissionRequest } from "#lib/recorder/recording";
import type { ThreadRow } from "#lib/thread/threads";
import { publishToolApprovals } from "#lib/tool-approvals";
import { useLink } from "#store/link";
import { useProvenanceStore } from "#store/provenance";
import { useThreadFacts } from "#store/thread-facts";
import type { Worker } from "#store/types";
import { detailPanelOpenAtom, selectedWorkerIdAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";
import { MockElkWorker as MockWorker } from "#test/elk-worker-fake";
import { threadRow } from "#test/thread-row";

// The worker lifecycle IPC the context menu must reach (via useWorker).
const ipc = vi.hoisted(() => ({
  pauseWorker: vi.fn(async (_id: string) => {}),
  resumeWorker: vi.fn(async (_id: string) => {}),
  killWorker: vi.fn(async (_id: string) => {}),
}));
// Keeps the flow instance WorkerGraph itself uses, so a test can drive xyflow's
// own delete path (jsdom paints no edge to click).
const flow = vi.hoisted(() => ({
  current: undefined as ReactFlowInstance | undefined,
  /** Stands in for xyflow's fitView, which has no measured node to fit here. */
  fitView: vi.fn(async () => true),
}));
vi.mock(import("@xyflow/react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useReactFlow: ((...args: Parameters<typeof actual.useReactFlow>) => {
      const instance = actual.useReactFlow(...args);
      flow.current = instance;
      return { ...instance, fitView: flow.fitView };
    }) as never,
  };
});
vi.mock(import("#lib/tauri"), async (importOriginal) => ({ ...(await importOriginal()), ...ipc }));

/**
 * jsdom has no `ResizeObserver` and no layout, so this no-op stands in:
 * XYFlow never considers a node "measured" and never paints an edge
 * `<path>` at all — so this file asserts on OUR OWN render-time computations
 * (the legend's kind rows, the empty-causality hint, the provenance store's
 * edge count, the edges posted to the ELK layout worker) rather than XYFlow's
 * internal `.react-flow__edge` DOM output, which would be vacuously zero here
 * regardless of what WorkerGraph computed.
 */
class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function createWorker(overrides?: Partial<Worker>): Worker {
  return {
    id: crypto.randomUUID(),
    state: "running",
    name: "Worker",
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

function ev(
  overrides: Partial<DomainEvent> & Pick<DomainEvent, "seq" | "type" | "payload">,
): DomainEvent {
  return { ts: overrides.seq * 1000, ...overrides };
}

function resetStores(): void {
  act(() => {
    for (const [id] of useWorkerStore.getState().workers) {
      useWorkerStore.getState().removeWorker(id);
    }
    useWorkerStore.setState({ listed: false });
    useProvenanceStore.getState().reset();
    getDefaultStore().set(selectedWorkerIdAtom, null);
  });
}

/**
 * The ELK layout overlay. It stays mounted (CSS fades it out through
 * `transition-discrete`), so "gone" means closed: `data-open="false"`
 * and inert.
 */
function layoutOverlay(): HTMLElement {
  const overlay = document.querySelector<HTMLElement>(".worker-graph > [data-open]");
  if (!overlay) throw new Error("No Layout Overlay");
  return overlay;
}

/** Asserts the layout overlay is closed and the status line no longer announces a layout. */
function expectLayoutOverlayClosed(): void {
  expect(layoutOverlay()).toHaveAttribute("data-open", "false");
  expect(layoutOverlay()).toHaveAttribute("inert");
  expect(screen.getByRole("status")).not.toHaveTextContent("Computing Layout");
}

/** Waits for the ELK layout overlay to close (the mocked worker has responded and state committed). */
async function waitForLayoutSettled(): Promise<void> {
  await waitFor(expectLayoutOverlayClosed);
}

describe("WorkerGraph — measured edges", () => {
  beforeEach(() => {
    MockWorker.reset(true);
    vi.stubGlobal("Worker", MockWorker);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    resetStores();
  });

  it("three hand-spawned workers with no measured causality render as three nodes, ZERO edges, and the quiet empty-causality hint — never a fabricated chain", async () => {
    act(() => {
      useWorkerStore.getState().addWorker(createWorker({ name: "Alpha" }));
      useWorkerStore.getState().addWorker(createWorker({ name: "Beta" }));
      useWorkerStore.getState().addWorker(createWorker({ name: "Gamma" }));
    });
    // provenance store is empty -- nothing measured has happened.

    render(<WorkerGraph />);
    await waitForLayoutSettled();

    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Beta")).toBeInTheDocument();
    expect(screen.getByText("Gamma")).toBeInTheDocument();

    expect(screen.getByText("No Measured Causality Yet")).toBeInTheDocument();

    // The legend must be entirely absent too -- a row for a kind with
    // zero edges would describe a line style nothing on screen uses.
    for (const label of ["Started", "Stopped", "Sent A Command", "Sent A Message", "Note"]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });

  it("manual-acceptance parity: worker A's AI spawning B + running a command yields exactly A->B spawn + A->B command, no chain edges", async () => {
    const workerA = createWorker({ id: "w-a", name: "Worker A" });
    const workerB = createWorker({ id: "w-b", name: "Worker B" });
    act(() => {
      useWorkerStore.getState().addWorker(workerA);
      useWorkerStore.getState().addWorker(workerB);
      // A's turn spawns B, stamped originWorker: A -- the causer differs
      // from the payload's own subject (B), which IS the edge.
      useProvenanceStore.getState().ingestEvent(
        ev({
          seq: 10,
          type: "worker_spawned",
          originWorker: "w-a",
          causeSeq: 1,
          payload: { workerId: "w-b", name: "Worker B", pid: 1 },
        }),
      );
      // The same turn then runs a command in B's PTY.
      useProvenanceStore.getState().ingestEvent(
        ev({
          seq: 11,
          type: "worker_input",
          originWorker: "w-a",
          causeSeq: 1,
          payload: { workerId: "w-b", bytes: 11, source: "tool", preview: "pnpm build\n" },
        }),
      );
    });

    render(<WorkerGraph />);
    await waitForLayoutSettled();

    // Exactly these two kinds render (the legend gates on presence).
    expect(screen.getByText("Started")).toBeInTheDocument();
    expect(screen.getByText("Sent A Command")).toBeInTheDocument();
    expect(screen.queryByText("Stopped")).not.toBeInTheDocument();
    expect(screen.queryByText("Sent A Message")).not.toBeInTheDocument();
    expect(screen.queryByText("Note")).not.toBeInTheDocument();
    expect(screen.queryByText("No Measured Causality Yet")).not.toBeInTheDocument();

    // The edges WorkerGraph computed reach ELK as its layout input: exactly
    // the two A->B records, in direction -- no duplicate, no chain.
    const layoutCalls = MockWorker.instances
      .flatMap((w) => w.postMessage.mock.calls)
      .filter(([msg]) => msg.cmd === "layout");
    expect(layoutCalls.at(-1)?.[0]).toMatchObject({
      graph: {
        edges: [
          { id: "prov-w-a-w-b-spawn", sources: ["w-a"], targets: ["w-b"] },
          { id: "prov-w-a-w-b-command", sources: ["w-a"], targets: ["w-b"] },
        ],
      },
    });
  });

  it("drops an edge whose endpoint left the worker store (endpoint-drop), without deleting it from the provenance store", async () => {
    const workerA = createWorker({ id: "w-a", name: "Worker A" });
    act(() => {
      useWorkerStore.getState().addWorker(workerA);
      // w-b was spawned and later killed; the worker store no longer has
      // it, but the store's own edge record is never deleted (still
      // findable via the inspector).
      useProvenanceStore.getState().ingestEvent(
        ev({
          seq: 5,
          type: "worker_spawned",
          originWorker: "w-a",
          payload: { workerId: "w-b", name: "Departed", pid: 1 },
        }),
      );
    });

    render(<WorkerGraph />);
    await waitForLayoutSettled();

    // The departed worker's edge draws no legend row (nothing visible
    // renders it)...
    expect(screen.queryByText("Started")).not.toBeInTheDocument();
    expect(screen.getByText("No Measured Causality Yet")).toBeInTheDocument();
    // ...but the record itself is never deleted from the store, only
    // filtered out of what's shown -- still findable via the inspector.
    expect(useProvenanceStore.getState().edges.size).toBe(1);
  });

  it("a file_written ingest with NO topology change updates the rendered 'Wrote N Files' badge live, without waiting on a relayout", async () => {
    const workerA = createWorker({ id: "w-a", name: "Worker A" });
    act(() => {
      useWorkerStore.getState().addWorker(workerA);
    });

    render(<WorkerGraph />);
    await waitForLayoutSettled();

    // No file has been written yet -- no badge.
    expect(screen.queryByText(/Wrote \d+ Files?/)).not.toBeInTheDocument();

    // Ingest a file_written event for the SAME worker set (no worker
    // added/removed, no edge added/removed) -- the topology fingerprint
    // useElkLayout keys off (node ids + edge source->target pairs) is
    // unchanged, so this must never trigger a relayout, yet the badge
    // must still update: it's read fresh from the provenance store every
    // render by the node itself (WorkerNode's own store subscription), not
    // baked into the ELK-round-tripped node data.
    act(() => {
      useProvenanceStore.getState().ingestEvent(
        ev({
          seq: 20,
          type: "file_written",
          originWorker: "w-a",
          payload: { path: "/repo/out.txt", bytes: 7 },
        }),
      );
    });

    expect(await screen.findByText("Wrote 1 File")).toBeInTheDocument();
    // The layout overlay never reappeared -- proves no relayout fired.
    expectLayoutOverlayClosed();
  });

  it("keeps the layout overlay mounted: open and interactive while a layout runs, for the CSS fade", () => {
    MockWorker.reset(false); // the layout engine never answers
    act(() => {
      useWorkerStore.getState().addWorker(createWorker({ id: "w-a", name: "A" }));
    });

    render(<WorkerGraph />);

    expect(layoutOverlay()).toHaveAttribute("data-open", "true");
    expect(layoutOverlay()).not.toHaveAttribute("inert");
    expect(screen.getByRole("status")).toHaveTextContent("Computing Layout");
  });
});

/** The xyflow node wrapper for a worker id (focusable, carries the accessible name). */
function nodeFor(id: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
  if (!node) throw new Error(`no node rendered for ${id}`);
  return node;
}

describe("WorkerGraph — interactions", () => {
  beforeEach(() => {
    MockWorker.reset(true);
    vi.stubGlobal("Worker", MockWorker);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    resetStores();
  });

  async function renderWith(...workers: Worker[]): Promise<void> {
    act(() => {
      for (const worker of workers) useWorkerStore.getState().addWorker(worker);
    });
    render(<WorkerGraph />);
    await waitForLayoutSettled();
  }

  it("context-menu Kill asks, then reaches the kill IPC and drops the node only once the backend confirms", async () => {
    const user = userEvent.setup();
    const { promise, resolve } = Promise.withResolvers<void>();
    ipc.killWorker.mockReturnValueOnce(promise);
    render(<KillWorkerDialog />);
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );

    fireEvent.contextMenu(nodeFor("w-a"));
    await user.click(screen.getByRole("menuitem", { name: "Kill" }));

    expect(ipc.killWorker).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "Kill Worker" }));

    await waitFor(() => expect(ipc.killWorker).toHaveBeenCalledWith("w-a"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(useWorkerStore.getState().workers.has("w-a")).toBe(true); // still in flight
    await act(async () => resolve());
    expect(useWorkerStore.getState().workers.has("w-a")).toBe(false);
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
  });

  it("context-menu Pause reaches the pause IPC; Resume is unavailable for a running worker", async () => {
    const user = userEvent.setup();
    await renderWith(createWorker({ id: "w-a", name: "Alpha", state: "running" }));

    fireEvent.contextMenu(nodeFor("w-a"));
    expect(screen.getByRole("menuitem", { name: "Resume" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.click(screen.getByRole("menuitem", { name: "Pause" }));

    expect(ipc.pauseWorker).toHaveBeenCalledWith("w-a");
    await waitFor(() => expect(useWorkerStore.getState().workers.get("w-a")?.state).toBe("paused"));
  });

  it("the menu is labelled by its worker, takes focus, and closes on Escape", async () => {
    const user = userEvent.setup();
    await renderWith(createWorker({ id: "w-a", name: "Alpha" }));

    fireEvent.contextMenu(nodeFor("w-a"));

    expect(screen.getByRole("menu", { name: "Alpha" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Pause" })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(screen.getByRole("menuitem", { name: "Kill" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("right-clicking a second node retargets the open menu instead of closing it", async () => {
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );

    fireEvent.contextMenu(nodeFor("w-a"));
    fireEvent.pointerDown(nodeFor("w-b"));
    fireEvent.contextMenu(nodeFor("w-b"));

    expect(screen.getByRole("menu", { name: "Beta" })).toBeInTheDocument();
    expect(screen.getAllByRole("menu")).toHaveLength(1);
  });

  it("removing the last worker removes its node and shows the empty state (no ghost node)", async () => {
    await renderWith(createWorker({ id: "w-a", name: "Alpha" }));

    act(() => useWorkerStore.getState().removeWorker("w-a"));

    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
    expect(await screen.findByText(/No Workers Running/)).toBeInTheDocument();
  });

  it("the empty state offers Spawn Worker only when a spawn handler is given", async () => {
    const user = userEvent.setup();
    const onSpawnRequest = vi.fn();
    const { unmount } = render(<WorkerGraph />);
    expect(screen.getByText("No Workers Running", { exact: true })).toBeInTheDocument();
    expect(
      screen.getByText("Spawn A Worker To See The Topology", { exact: true }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    unmount();

    render(<WorkerGraph onSpawnRequest={onSpawnRequest} />);
    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));
    expect(onSpawnRequest).toHaveBeenCalledTimes(1);
  });

  it("Backspace/Delete never remove a selected live worker's node", async () => {
    const user = userEvent.setup();
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );

    // fireEvent: user-event's mousedown reaches d3-drag with no view under jsdom.
    fireEvent.click(nodeFor("w-a"));
    expect(nodeFor("w-a")).toHaveClass("selected");
    await user.keyboard("{Backspace}{Delete}");
    // Nodes are derived from the worker store, so a delete reaches only nodeUi: a remove change would drop the selection.
    expect(nodeFor("w-a")).toHaveClass("selected");
  });

  it("escapes a bidi override in a node wrapper's accessible name and visible name", async () => {
    await renderWith(createWorker({ id: "w-rlo", name: "Al\u202Epha", pid: 7 }));

    expect(nodeFor("w-rlo")).toHaveAttribute(
      "aria-label",
      String.raw`Worker Al\u202Epha, Status: Running, PID 7`,
    );
    expect(nodeFor("w-rlo")).toHaveTextContent(String.raw`Al\u202Epha`);
  });

  it("marks a node whose worker waits for an approval, in its pill and its accessible name", async () => {
    await renderWith(createWorker({ id: "w-a", name: "Alpha" }));
    const card = nodeFor("w-a").querySelector(".worker-node");
    expect(card).not.toHaveAttribute("data-waiting");

    act(() =>
      publishToolApprovals([
        { id: "r1", tool: "run_command", input: {}, sessionAllowed: true, workerId: "w-a" },
      ]),
    );
    expect(card).toHaveAttribute("data-waiting", "true");
    expect(card).toHaveTextContent("Needs Approval");
    expect(card).not.toHaveTextContent("Running");
    expect(nodeFor("w-a")).toHaveAttribute(
      "aria-label",
      "Worker Alpha, Status: Running, Needs Approval",
    );

    act(() => publishToolApprovals([]));
    expect(card).not.toHaveAttribute("data-waiting");
    expect(card).toHaveTextContent("Running");
  });

  it("gives each node wrapper an accessible name and opens the detail panel on Enter", async () => {
    const user = userEvent.setup();
    await renderWith(createWorker({ id: "w-a", name: "Alpha", pid: 42 }));

    const node = nodeFor("w-a");
    // (jsdom never measures nodes, so xyflow keeps the wrapper visibility:
    // hidden and computes no accessible name; assert the attribute.)
    expect(node).toHaveAttribute("aria-label", "Worker Alpha, Status: Running, PID 42");
    // The wrapper is the one tab stop: nothing inside the node is focusable.
    expect(node.querySelectorAll("[tabindex]")).toHaveLength(0);
    node.focus();
    await user.keyboard("{Enter}");
    // Selection landed in the ui atoms — the Workers page renders the panel.
    expect(getDefaultStore().get(selectedWorkerIdAtom)).toBe("w-a");
    expect(getDefaultStore().get(detailPanelOpenAtom)).toBe(true);
  });

  it("describes what the keys do on a node, and never claims Delete removes it", async () => {
    await renderWith(createWorker({ id: "w-a", name: "Alpha" }));

    const description = document.getElementById(
      nodeFor("w-a").getAttribute("aria-describedby") ?? "",
    );

    expect(description).toHaveTextContent("Press Enter To Open The Worker's Details");
    expect(description).toHaveTextContent("Press L To Start An Annotation");
    expect(description).not.toHaveTextContent(/delete|remove/i);
  });

  it("draws a manual annotation edge from the keyboard: L arms a source, Enter on another node connects", async () => {
    const user = userEvent.setup();
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );

    nodeFor("w-a").focus();
    await user.keyboard("l");
    expect(
      screen.getByText(
        "Linking From Alpha: Focus Another Worker And Press Enter, Or Escape To Cancel",
      ),
    ).toBeInTheDocument();
    nodeFor("w-b").focus();
    await user.keyboard("{Enter}");

    expect(await screen.findByText("Note")).toBeInTheDocument();
    expect(screen.queryByText(/Linking From/)).not.toBeInTheDocument();
    // Connecting selected nothing: Enter drew the edge instead of opening w-b.
    expect(getDefaultStore().get(selectedWorkerIdAtom)).not.toBe("w-b");
  });

  it("deleting a manual edge through xyflow drops it and leaves the worker nodes", async () => {
    // jsdom never measures nodes, so no `.react-flow__edge` paints and a Delete
    // keypress has nothing to select: drive xyflow's own deleteElements, which
    // builds the EdgeChangeset (type "remove") and hands it to onEdgesChange.
    const user = userEvent.setup();
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );
    nodeFor("w-a").focus();
    await user.keyboard("l");
    nodeFor("w-b").focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Note")).toBeInTheDocument();
    const instance = flow.current;
    const manual = instance?.getEdges().find((edge) => edge.id.startsWith("manual-"));
    if (!(instance && manual)) throw new Error("No Manual Edge In The Flow Store");

    const { deletedEdges } = await act(() =>
      instance.deleteElements({ edges: [{ id: manual.id }] }),
    );

    expect(deletedEdges.map((edge) => edge.id)).toEqual([manual.id]);
    await waitFor(() => expect(screen.queryByText("Note")).not.toBeInTheDocument());
    expect(instance.getEdges().filter((edge) => edge.id.startsWith("manual-"))).toHaveLength(0);
    expect(nodeFor("w-a")).toBeInTheDocument();
    expect(nodeFor("w-b")).toBeInTheDocument();
  });

  it("an annotation whose worker left counts as absent: no legend row, and the empty hint is back", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("isTauri", true);
    vi.mocked(save).mockResolvedValueOnce("/out/wf.json");
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );
    nodeFor("w-a").focus();
    await user.keyboard("l");
    nodeFor("w-b").focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Note")).toBeInTheDocument();

    act(() => useWorkerStore.getState().removeWorker("w-b"));
    await waitForLayoutSettled();

    expect(screen.queryByText("Note")).not.toBeInTheDocument();
    expect(screen.getByText("No Measured Causality Yet")).toBeInTheDocument();
    // The export holds no edge to a node missing from the file.
    await user.click(screen.getByRole("button", { name: "Export Workflow" }));
    await waitFor(() => expect(writeTextFile).toHaveBeenCalled());
    expect(JSON.parse(vi.mocked(writeTextFile).mock.calls[0]?.[1] as string).edges).toEqual([]);
  });

  it("disarms a link whose source worker left: Enter on another node opens its details", async () => {
    const user = userEvent.setup();
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );
    nodeFor("w-a").focus();
    await user.keyboard("l");
    expect(screen.getByText(/Linking From Alpha/)).toBeInTheDocument();

    act(() => useWorkerStore.getState().removeWorker("w-a"));

    expect(screen.queryByText(/Linking From/)).not.toBeInTheDocument();
    nodeFor("w-b").focus();
    await user.keyboard("{Enter}");
    expect(getDefaultStore().get(selectedWorkerIdAtom)).toBe("w-b");
  });

  it("cancels an armed link on Escape and draws nothing", async () => {
    const user = userEvent.setup();
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );

    nodeFor("w-a").focus();
    await user.keyboard("l{Escape}");
    expect(screen.queryByText(/Linking From/)).not.toBeInTheDocument();
    nodeFor("w-b").focus();
    await user.keyboard("{Enter}");

    expect(screen.queryByText("Note")).not.toBeInTheDocument();
    expect(getDefaultStore().get(selectedWorkerIdAtom)).toBe("w-b");
  });

  it("disarms an armed link when focus leaves the graph", async () => {
    const user = userEvent.setup();
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );
    const outside = document.body.appendChild(document.createElement("button"));

    nodeFor("w-a").focus();
    await user.keyboard("l");
    expect(screen.getByText(/Linking From Alpha/)).toBeInTheDocument();
    fireEvent.blur(nodeFor("w-a"), { relatedTarget: outside });
    expect(screen.queryByText(/Linking From/)).not.toBeInTheDocument();
    nodeFor("w-b").focus();
    await user.keyboard("{Enter}");

    expect(screen.queryByText("Note")).not.toBeInTheDocument();
    expect(getDefaultStore().get(selectedWorkerIdAtom)).toBe("w-b");
    expect(getDefaultStore().get(detailPanelOpenAtom)).toBe(true);
    outside.remove();
  });

  it("keeps the pan and zoom while hidden in an <Activity> (the List tab, another page)", async () => {
    act(() => useWorkerStore.getState().addWorker(createWorker({ id: "w-a", name: "Alpha" })));
    const graph = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <WorkerGraph />
      </Activity>
    );
    const { rerender } = render(graph("visible"));
    await waitForLayoutSettled();
    const transform = () =>
      document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform;
    await act(async () => {
      await flow.current?.setViewport({ x: 120, y: 80, zoom: 0.6 });
    });
    const panned = transform();
    expect(panned).toContain("scale(0.6)");

    rerender(graph("hidden"));
    rerender(graph("visible"));
    await waitForLayoutSettled();

    expect(transform()).toBe(panned);
  });

  // The zoom buttons' side of this rule is proven in the browser suite: with no
  // layout, d3-zoom's animated zoom interpolates to NaN.
  describe("refit on a width change", () => {
    /** Gives every element this layout width; xyflow reads the pane's from `offsetWidth`. */
    function layOut(width: number): void {
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(width);
    }

    function resizePane(width: number): void {
      layOut(width);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
    }

    async function renderFitted(): Promise<void> {
      layOut(1000);
      await renderWith(createWorker({ id: "w-a", name: "Alpha" }));
      await waitFor(() => expect(flow.fitView).toHaveBeenCalledTimes(1));
      flow.fitView.mockClear();
    }

    it("fits the graph into the new width", async () => {
      await renderFitted();

      resizePane(520);

      expect(flow.fitView).toHaveBeenCalledTimes(1);
      expect(flow.fitView).toHaveBeenCalledWith({
        duration: 300,
        padding: fitViewPadding(520, 88),
      });
    });

    it("leaves a view the user moved with the wheel alone", async () => {
      await renderFitted();
      const pane = document.querySelector(".react-flow__renderer");
      if (pane === null) throw new Error("No Pane");

      fireEvent.wheel(pane, { deltaY: -100 });
      resizePane(520);

      expect(flow.fitView).not.toHaveBeenCalled();
    });
  });

  it("a PTY output chunk re-renders nothing in the graph", async () => {
    const commits = vi.fn();
    act(() => useWorkerStore.getState().addWorker(createWorker({ id: "w-a", name: "Alpha" })));
    render(
      <Profiler id="graph" onRender={commits}>
        <WorkerGraph />
      </Profiler>,
    );
    await waitForLayoutSettled();
    commits.mockClear();

    act(() => {
      for (let i = 0; i < 5; i++) useWorkerStore.getState().appendOutput("w-a", `chunk ${i}\n`);
    });

    expect(commits).not.toHaveBeenCalled();
  });

  it("exports a worker's real name, not its escaped display form", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("isTauri", true);
    vi.mocked(save).mockResolvedValueOnce("/out/wf.json");
    await renderWith(createWorker({ id: "w-rlo", name: "a\u202Eb" }));

    await user.click(screen.getByRole("button", { name: "Export Workflow" }));

    await waitFor(() => expect(writeTextFile).toHaveBeenCalled());
    const workflow = JSON.parse(vi.mocked(writeTextFile).mock.calls[0]?.[1] as string);
    expect(workflow.nodes[0].data.label).toBe("a\u202Eb");
  });

  it("imports a workflow onto live workers only: positions and annotations, nothing fabricated", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("isTauri", true);
    vi.mocked(open).mockResolvedValueOnce("/tmp/wf.json");
    vi.mocked(readTextFile).mockResolvedValueOnce(
      JSON.stringify({
        id: "wf",
        name: "Saved",
        nodes: [
          { id: "w-a", type: "worker", position: { x: 5, y: 5 }, data: {} },
          { id: "w-gone", type: "worker", position: { x: 9, y: 9 }, data: {} },
        ],
        edges: [
          { id: "m-1", source: "w-a", target: "w-b" },
          { id: "m-2", source: "w-a", target: "w-gone" },
        ],
      }),
    );
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );

    await user.click(screen.getByRole("button", { name: "Import Workflow" }));

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Workflow Imported", {
        description: "Placed 1 Of 2 Nodes, Added 1 Annotation",
      }),
    );
    expect(screen.queryByText("w-gone")).not.toBeInTheDocument();
    // The imported annotation renders as the manual kind, in its own legend group.
    expect(screen.getByText("Annotation")).toBeInTheDocument();
    expect(screen.getByText("Note")).toBeInTheDocument();
  });

  it("counts only the annotations an import really added: a repeated id once, a second import none", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("isTauri", true);
    vi.mocked(open).mockResolvedValue("/tmp/wf.json");
    vi.mocked(readTextFile).mockResolvedValue(
      JSON.stringify({
        id: "wf",
        name: "Saved",
        nodes: [],
        edges: [
          { id: "m-1", source: "w-a", target: "w-b" },
          { id: "m-1", source: "w-a", target: "w-b" },
        ],
      }),
    );
    await renderWith(
      createWorker({ id: "w-a", name: "Alpha" }),
      createWorker({ id: "w-b", name: "Beta" }),
    );
    const importButton = screen.getByRole("button", { name: "Import Workflow" });

    await user.click(importButton);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await user.click(importButton);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));

    expect(vi.mocked(toast.success).mock.calls.map(([, options]) => options?.description)).toEqual([
      "Placed 0 Of 0 Nodes, Added 1 Annotation",
      "Placed 0 Of 0 Nodes, Added 0 Annotations",
    ]);
  });
});

describe("WorkerGraph — beside the threads", () => {
  beforeEach(() => {
    MockWorker.reset(true);
    vi.stubGlobal("Worker", MockWorker);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    useWorkerStore.setState({ listed: true });
  });

  afterEach(() => {
    resetStores();
    useThreadFacts.setState({ facts: new Map() });
    useLink.setState({ link: { kind: "here" }, up: true });
  });

  const asking: PermissionRequest = {
    seq: 5,
    requestId: "r",
    at: 0,
    worker: "w-b",
    turn: "t",
    subagent: null,
    call: null,
    callSeq: null,
    tool: "Bash",
    input: { command: "pnpm build" },
    reason: null,
    outcome: "waiting",
    end: null,
    endSeq: null,
    outlived: false,
    expires: null,
    answeredAt: null,
    by: null,
    note: null,
  };

  const known = (rows: readonly ThreadRow[], over: Partial<GraphThreads> = {}): GraphThreads => ({
    status: "ready",
    error: null,
    retry: vi.fn(),
    whole: true,
    rows: new Map(rows.map((row) => [row.id, row])),
    onAct: vi.fn(),
    onOpen: vi.fn(),
    onStep: vi.fn(),
    ...over,
  });

  async function renderThreads(threads: GraphThreads, ids: readonly string[]): Promise<void> {
    act(() => {
      for (const id of ids) useWorkerStore.getState().addWorker(createWorker({ id, name: id }));
    });
    render(<WorkerGraph threads={threads} />);
    await waitForLayoutSettled();
  }

  const nameOf = (id: string): string | null => nodeFor(id).getAttribute("aria-label");

  it("opens a thread on a press and on Enter, and no panel of the classic page", async () => {
    const user = userEvent.setup();
    const threads = known([threadRow("w-a", "Dock")]);
    getDefaultStore().set(detailPanelOpenAtom, false);
    await renderThreads(threads, ["w-a"]);
    nodeFor("w-a").focus();
    await user.keyboard("{Enter}");
    expect(threads.onOpen).toHaveBeenCalledExactlyOnceWith("w-a");
    fireEvent.click(nodeFor("w-a"));
    expect(threads.onOpen).toHaveBeenCalledTimes(2);
    expect(getDefaultStore().get(detailPanelOpenAtom)).toBe(false);
  });

  it("names a node by its title, its state or what it asks, and its branch or who started it", async () => {
    const rows = [
      threadRow("w-a", "Dock", {
        status: { kind: "working", since: 1, sinceKnown: true, turn: null, call: null },
        branch: "swarm/dock",
      }),
      threadRow("w-b", "Harbor", {
        status: { kind: "needs_you", since: 1, request: asking, deadline: null },
      }),
      threadRow("w-c", "Reviewer", { parent: "w-gone", unheard: true }),
      threadRow("w-d", "Pier", { parent: "w-never" }),
      threadRow("w-gone", "Quay", { open: false }),
    ];
    await renderThreads(known(rows), ["w-a", "w-b", "w-c", "w-d", "w-e"]);
    expect(nameOf("w-a")).toBe("Dock, Working, On dock");
    expect(nameOf("w-b")).toBe("Harbor, Asks To Run A Command: pnpm build");
    expect(nameOf("w-c")).toBe("Reviewer, Not Read, Started By Quay, Which Ended");
    expect(nameOf("w-d")).toBe("Pier, Idle, Started By A Thread That Ended");
    // A worker without a row yet has its own name and its state's word.
    expect(nodeFor("w-e")).toHaveTextContent("w-eRunning");
  });

  it("does not call a thread ended that runs beside the one it started", async () => {
    const rows = [threadRow("w-a", "Dock"), threadRow("w-b", "Harbor", { parent: "w-a" })];
    await renderThreads(known(rows), ["w-a", "w-b"]);
    expect(nameOf("w-b")).toBe("Harbor, Idle");
    expect(nodeFor("w-b")).not.toHaveTextContent("Started By");
  });

  it("does not say that a thread works while nobody hears the server", async () => {
    const status = { kind: "working", since: 1, sinceKnown: true, turn: null, call: null } as const;
    act(() => useLink.setState({ link: { kind: "away", heardAt: 5, refused: false }, up: false }));
    await renderThreads(known([threadRow("w-a", "Dock", { status })]), ["w-a"]);
    expect(nameOf("w-a")).toBe("Dock, Silent");
  });

  it("goes from node to node with the arrow keys, and leaves an arrow with Shift to xyflow", async () => {
    const user = userEvent.setup();
    await renderThreads(known([threadRow("w-a", "Dock"), threadRow("w-b", "Harbor")]), [
      "w-a",
      "w-b",
    ]);
    nodeFor("w-a").focus();
    await user.keyboard("{ArrowDown}");
    expect(nodeFor("w-b")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(nodeFor("w-b")).toHaveFocus();
    await user.keyboard("{Shift>}{ArrowUp}{/Shift}");
    expect(nodeFor("w-b")).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(nodeFor("w-a")).toHaveFocus();
  });

  it("hangs the thread's own menu on its node, and hands what it does not do itself to the shell", async () => {
    const user = userEvent.setup();
    const row = threadRow("w-a", "Dock");
    const threads = known([row]);
    await renderThreads(threads, ["w-a", "w-b"]);
    fireEvent.contextMenu(nodeFor("w-b"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.contextMenu(nodeFor("w-a"));
    await user.click(
      within(screen.getByRole("menu", { name: "Dock" })).getByText("Thread Details"),
    );
    expect(threads.onAct).toHaveBeenCalledExactlyOnceWith(row, "details");

    fireEvent.contextMenu(nodeFor("w-a"));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const field = screen.getByLabelText("Title");
    fireEvent.click(field);
    expect(threads.onOpen).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "Pier" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(useThreadFacts.getState().facts.get("w-a")?.title).toBe("Pier");
    expect(nodeFor("w-a")).toHaveFocus();
  });

  it("offers a new thread where none runs, and the reading again where nothing is known", async () => {
    const user = userEvent.setup();
    const onSpawnRequest = vi.fn();
    const { rerender } = render(
      <WorkerGraph threads={known([])} onSpawnRequest={onSpawnRequest} />,
    );
    expect(screen.getByText("No Threads Are Running")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "New Thread" }));
    expect(onSpawnRequest).toHaveBeenCalledOnce();

    act(() => useWorkerStore.setState({ listed: false }));
    const failed = known([], { status: "failed", error: "disk I/O error", whole: false });
    rerender(<WorkerGraph threads={failed} />);
    expect(screen.getByText("What Runs Is Not Known Yet")).toBeInTheDocument();
    expect(screen.getByText("The Log Could Not Be Read: disk I/O error")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try Again" }));
    expect(failed.retry).toHaveBeenCalledOnce();
  });

  it("gives the layout the starts that only the log knows, once for each thread", async () => {
    act(() =>
      useProvenanceStore.getState().ingestEvent(
        ev({
          seq: 9,
          type: "worker_spawned",
          originWorker: "w-a",
          payload: { workerId: "w-b" },
        }),
      ),
    );
    const rows = [
      threadRow("w-a", "Dock"),
      threadRow("w-b", "Harbor", { parent: "w-a" }),
      threadRow("w-c", "Reviewer", { parent: "w-b" }),
    ];
    await renderThreads(known(rows), ["w-a", "w-b", "w-c"]);
    const layouts = MockWorker.instances
      .flatMap((w) => w.postMessage.mock.calls)
      .filter(([msg]) => msg.cmd === "layout");
    expect(layouts.at(-1)?.[0]).toMatchObject({
      graph: { edges: [{ id: "prov-w-a-w-b-spawn" }, { id: "prov-w-b-w-c-spawn" }] },
    });
    expect(screen.getByText("Messages And Commands Since This Window Opened")).toBeInTheDocument();
  });
});

describe("toFlowEdges", () => {
  it("builds non-deletable measured edges with an arrowhead and a worker-named accessible label", () => {
    const [edge] = toFlowEdges(
      [{ from: "w-a", to: "w-b", kind: "spawn", count: 3, lastSeq: 9 } as never],
      { "w-a": "Alpha", "w-b": "Beta" },
    );

    expect(edge).toMatchObject({
      id: "prov-w-a-w-b-spawn",
      deletable: false,
      markerEnd: { type: MarkerType.ArrowClosed },
      ariaLabel: "Started: Alpha To Beta (×3)",
      data: { kind: "spawn", count: 3, lastSeq: 9 },
    });
  });
});

describe("lineTo", () => {
  const edge = (from: string, to: string, kind: "spawn" | "message" = "spawn") =>
    toFlowEdges([{ from, to, kind, count: 1, lastSeq: 1, lastTs: 0 }], {})[0] as ProvenanceFlowEdge;
  const edges = [edge("a", "b"), edge("b", "c"), edge("a", "d"), edge("d", "c", "message")];

  it("goes up by who started whom, and by nothing else", () => {
    expect([...lineTo(edges, "c")]).toEqual(["prov-b-c-spawn", "prov-a-b-spawn"]);
    expect(lineTo(edges, "a").size).toBe(0);
  });

  it("ends in a log that names two threads as each other's cause", () => {
    expect(lineTo([edge("a", "b"), edge("b", "a")], "a").size).toBe(2);
  });
});

describe("withoutRemovedEdges", () => {
  const [measured] = toFlowEdges(
    [{ from: "w-a", to: "w-b", kind: "spawn", count: 1, lastSeq: 1 } as never],
    { "w-a": "Alpha", "w-b": "Beta" },
  );
  if (!measured) throw new Error("No Measured Edge");
  const manual = { ...measured, id: "manual-w-a-w-b-1", data: { kind: "manual" as const } };
  const other = { ...manual, id: "manual-w-b-w-a-2" };

  it("drops exactly the edges a remove change names and keeps the rest", () => {
    const changes = new EdgeChangeset<typeof manual>([{ type: "remove", id: manual.id }]);

    expect(withoutRemovedEdges([measured, manual, other], changes)).toEqual([measured, other]);
  });

  it("ignores selection changes: nothing is removed", () => {
    const changes = new EdgeChangeset<typeof manual>([
      { type: "select", id: manual.id, selected: true },
    ]);
    const edges = [measured, manual];

    expect(withoutRemovedEdges(edges, changes)).toBe(edges);
  });
});

describe("reduceNodeUi", () => {
  it("keeps a dragged position, measured size and selection per node", () => {
    const ui = reduceNodeUi(new Map(), [
      { type: "position", id: "a", position: { x: 1, y: 2 }, dragging: true },
      { type: "dimensions", id: "a", dimensions: { width: 220, height: 100 } },
      { type: "select", id: "a", selected: true },
    ]);

    expect(ui.get("a")).toEqual({
      position: { x: 1, y: 2 },
      dragging: true,
      measured: { width: 220, height: 100 },
      selected: true,
    });
  });

  it("a remove change forgets the node's UI state and leaves the others", () => {
    const start = reduceNodeUi(new Map(), [
      { type: "select", id: "a", selected: true },
      { type: "select", id: "b", selected: true },
    ]);

    const ended = reduceNodeUi(start, [{ type: "remove", id: "a" }]);

    expect(ended.has("a")).toBe(false);
    expect(ended.get("b")).toEqual({ selected: true });
  });

  it("folds a NodeChangeset, which xyflow 13 passes in place of an array", () => {
    const ui = reduceNodeUi(
      new Map(),
      new NodeChangeset<WorkerFlowNode>([{ type: "select", id: "a", selected: true }]),
    );

    expect(ui.get("a")).toEqual({ selected: true });
  });

  it("a drag end without a position keeps the last one", () => {
    const start = reduceNodeUi(new Map(), [
      { type: "position", id: "a", position: { x: 1, y: 2 } },
    ]);

    const ended = reduceNodeUi(start, [{ type: "position", id: "a", dragging: false }]);

    expect(ended.get("a")?.position).toEqual({ x: 1, y: 2 });
  });
});
