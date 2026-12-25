// WorkerGraph in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's styles: when the view is fitted and refitted,
// that a fitted graph is under no overlay, and the node context menu. For the
// menu the engine owns the top layer, focus and the popover's light dismiss,
// and two request rules are proven. Each right-click is its own request, so
// one at the same point of the same node as the open menu's still mounts a
// fresh menu and moves focus to its first item. A right-press whose gesture
// is cancelled before its release (`openContextMenu` in `#lib/context-menu`)
// leaves no menu mounted.
//
// The first right-click is a real one; the requests after it are
// `contextmenu` events dispatched on the node. The open menu sits below and
// to the right of the point that opened it, covering that pixel, so a real
// second right-click there would land on the menu, not the node; and a
// gesture's `pointercancel` or a window `blur` cannot be raised through
// Playwright's mouse. `buttons` on the dispatched event picks the path: 0 is
// a `contextmenu` delivered on the release (Chromium on Windows), 2 one
// delivered on the press (WebKit, Chromium on Linux; SessionCard's browser
// suite pins which engine does which).
//
// Except in the legend case, the ELK layout runs in the test-only worker fake,
// which places node `i` at ((i + 1) × 100, (i + 1) × 50). `#lib/tauri` is
// mocked in spy mode, as in SessionCard's suite: it sits in an import cycle
// the browser mocker's `importOriginal` never settles on.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { WorkerGraph } from "#components/graph/WorkerGraph";
import { ensureTemporal } from "#lib/polyfills";
import { useProvenanceStore } from "#store/provenance";
import { useWorkerStore } from "#store/workers";
import { MockElkWorker } from "#test/elk-worker-fake";

vi.mock(import("#lib/tauri"), { spy: true });

let root: Root | undefined;
let host: HTMLElement | undefined;

function mount(): void {
  host = document.createElement("div");
  host.style.cssText = "position: fixed; inset: 0; inline-size: 900px; block-size: 600px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<WorkerGraph />));
}

beforeAll(ensureTemporal);

beforeEach(() => {
  MockElkWorker.reset(true);
  vi.stubGlobal("Worker", MockElkWorker);
  useWorkerStore.getState().addWorker({
    id: "w-a",
    name: "Alpha",
    state: "running",
    startedAt: new Date().toISOString(),
  });
});

afterEach(() => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
  for (const id of [...useWorkerStore.getState().workers.keys()]) {
    useWorkerStore.getState().removeWorker(id);
  }
  useProvenanceStore.getState().reset();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

/** The menu, open or not: a closed popover is outside the accessibility tree. */
const menu = () => page.getByRole("menu", { name: "Alpha", includeHidden: true });
const item = (name: string) => page.getByRole("menuitem", { name });

/** Worker A's node once the layout has placed it. */
async function nodeA(): Promise<HTMLElement> {
  await expect
    .poll(() => document.querySelector('.react-flow__node[data-id="w-a"]'))
    .toBeInstanceOf(HTMLElement);
  const node = document.querySelector<HTMLElement>('.react-flow__node[data-id="w-a"]');
  if (node === null) throw new Error("No Node For Worker A");
  return node;
}

/** A `contextmenu` on `node` at a viewport point, with `buttons` held. */
function requestMenu(node: HTMLElement, point: { x: number; y: number }, buttons: number): void {
  node.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: point.x,
      clientY: point.y,
      button: 2,
      buttons,
    }),
  );
}

/** The viewport's pan and zoom as a matrix (engines spell an untouched one differently). */
function viewport(): DOMMatrixReadOnly {
  const element = document.querySelector(".react-flow__viewport");
  if (element === null) throw new Error("No Viewport");
  return new DOMMatrixReadOnly(getComputedStyle(element).transform);
}

describe("WorkerGraph viewport (real browser)", () => {
  it("fits the graph again when the last worker left and a new one arrives", async () => {
    mount();
    await nodeA();
    // The first graph's own fit, or its removal would leave that one pending.
    await expect.poll(() => viewport().isIdentity).toBe(false);
    useWorkerStore.getState().removeWorker("w-a");
    await expect.element(page.getByText("No Workers Running")).toBeInTheDocument();

    useWorkerStore.getState().addWorker({
      id: "w-b",
      name: "Beta",
      state: "running",
      startedAt: new Date().toISOString(),
    });

    await expect.poll(() => document.querySelector('[data-id="w-b"]')).not.toBeNull();
    await expect.poll(() => viewport().isIdentity).toBe(false);
  });
});

describe("WorkerGraph fit and overlays (real browser)", () => {
  const paneWidth = (width: number): void => {
    if (host === undefined) throw new Error("No Host");
    host.style.inlineSize = `${width}px`;
  };

  const paneHeight = (height: number): void => {
    if (host === undefined) throw new Error("No Host");
    host.style.blockSize = `${height}px`;
  };

  /** Every node and overlay as a viewport rectangle. */
  const rects = (selector: string): DOMRect[] =>
    [...document.querySelectorAll(selector)].map((element) => element.getBoundingClientRect());

  const overlap = (a: DOMRect, b: DOMRect): boolean =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  /** What a fitted graph must satisfy: every node inside the pane and under no overlay. */
  const covered = (): boolean => {
    const [pane] = rects(".react-flow");
    const nodes = rects(".react-flow__node");
    if (pane === undefined || nodes.length === 0) return true;
    const overlays = rects(
      '.react-flow__minimap, [aria-label="Graph Controls"], [aria-label="Edge Legend"]',
    );
    return nodes.some(
      (node) =>
        node.left < pane.left ||
        node.right > pane.right ||
        node.top < pane.top ||
        node.bottom > pane.bottom ||
        overlays.some((overlay) => overlap(node, overlay)),
    );
  };

  /**
   * The scale once the layout has landed, the graph has been fitted and 20
   * drawn frames (at 60 Hz longer than the 300 ms pan/zoom animation) have
   * left it alone. It counts frames, not time: WebKit on a runner without a
   * GPU can take 100 ms and more for each one.
   */
  const settled = async (): Promise<number> => {
    const status = () => document.querySelector(".worker-graph [role=status]")?.textContent;
    await expect.poll(status).toBe("");
    await expect.poll(() => viewport().isIdentity).toBe(false);
    let last = Number.NaN;
    for (let now = viewport().a; now !== last; now = viewport().a) {
      last = now;
      for (let i = 0; i < 20; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return last;
  };

  beforeEach(() => {
    for (const [i, id] of ["w-b", "w-c", "w-d", "w-e", "w-f"].entries()) {
      useWorkerStore.getState().addWorker({
        id,
        name: `Worker ${i}`,
        state: "running",
        startedAt: new Date().toISOString(),
      });
    }
  });

  it("keeps the minimap and the buttons apart, and both off the fitted nodes", async () => {
    mount();
    await nodeA();
    await expect.poll(covered).toBe(false);

    const [miniMap] = rects(".react-flow__minimap");
    const [controls] = rects('[aria-label="Graph Controls"]');
    if (!(miniMap && controls)) throw new Error("No Overlays");
    expect(overlap(miniMap, controls)).toBe(false);
  });

  it("refits when the pane narrows, and drops the minimap where there is no room for it", async () => {
    mount();
    await nodeA();
    await expect.poll(covered).toBe(false);

    paneWidth(300);

    await expect.poll(() => document.querySelector(".react-flow__minimap")).toBeNull();
    await expect.poll(covered).toBe(false);
  });

  it("refits when only the pane's height shrinks", async () => {
    mount();
    paneHeight(740);
    await nodeA();
    await expect.poll(covered).toBe(false);
    await settled();

    paneHeight(400);

    await expect.poll(covered).toBe(false);
  });

  it("clears a legend of three measured kinds and an annotation on Fit View", async () => {
    // The real ELK layout stacks the chain, so the fit reaches the pane's top;
    // the fake's diagonal is bound by the width and stays clear of the legend.
    vi.unstubAllGlobals();
    useWorkerStore.getState().removeWorker("w-e");
    useWorkerStore.getState().removeWorker("w-f");
    const { ingestEvent } = useProvenanceStore.getState();
    ingestEvent({
      ts: 0,
      seq: 1,
      type: "worker_spawned",
      originWorker: "w-a",
      payload: { workerId: "w-b" },
    });
    ingestEvent({
      ts: 0,
      seq: 2,
      type: "worker_input",
      originWorker: "w-b",
      payload: { workerId: "w-c" },
    });
    ingestEvent({
      ts: 0,
      seq: 3,
      type: "bus_message",
      originWorker: "w-c",
      payload: { toWorker: "w-d" },
    });
    mount();
    paneWidth(360);
    paneHeight(740);
    const node = await nodeA();
    await settled();
    node.focus();
    await userEvent.keyboard("l");
    document.querySelector<HTMLElement>('.react-flow__node[data-id="w-d"]')?.focus();
    await userEvent.keyboard("{Enter}");
    const legend = page.getByRole("note", { name: "Edge Legend" });
    for (const row of ["Spawn", "Command", "Message", "Manual"]) {
      await expect.element(legend.getByText(row, { exact: true })).toBeVisible();
    }

    await userEvent.click(page.getByRole("button", { name: "Fit View (0)" }));

    await expect.poll(covered).toBe(false);
  });

  it("leaves the view alone after Zoom In, until Fit View hands it back", async () => {
    mount();
    await nodeA();
    await expect.poll(covered).toBe(false);
    const fitted = await settled();
    await userEvent.click(page.getByRole("button", { name: "Zoom In (+)" }));
    const zoomed = await settled();
    expect(zoomed).toBeCloseTo(fitted * 1.2, 2);

    paneWidth(500);
    expect(await settled()).toBe(zoomed);

    await userEvent.click(page.getByRole("button", { name: "Fit View (0)" }));
    await expect.poll(covered).toBe(false);
    paneWidth(300);
    await expect.poll(covered).toBe(false);
  });
});

describe("WorkerGraph state colours (real browser)", () => {
  /** What the engine computes `color` to, to compare with a computed style whatever its serialization. */
  const computed = (color: string): string => {
    const probe = document.createElement("div");
    probe.style.color = color;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  };

  it("draws the border and the minimap block in the state's colour, whatever the spawn index", async () => {
    // Worker 5's own hue is red (25): only its handles may show it while it runs.
    const spawned = ["idle", "paused", "error", "running", "running"] as const;
    for (const [i, state] of spawned.entries()) {
      useWorkerStore.getState().addWorker({
        id: `w-${i + 1}`,
        name: `Worker ${i + 1}`,
        state,
        startedAt: new Date().toISOString(),
      });
    }
    mount();
    await nodeA();
    // xyflow draws a block once its node is measured, in node order.
    await expect.poll(() => document.querySelectorAll(".react-flow__minimap-node")).toHaveLength(6);
    const blocks = document.querySelectorAll(".react-flow__minimap-node");

    for (const [index, token] of [
      [1, "--color-border-3"],
      [2, "--color-amber"],
      [3, "--color-rose"],
      [5, "--color-plasma"],
    ] as const) {
      const node = document.querySelector(`.react-flow__node[data-id="w-${index}"] .worker-node`);
      const block = blocks[index];
      if (!(node && block)) throw new Error(`No Node ${index}`);
      expect(getComputedStyle(node).borderTopColor).toBe(
        computed(`oklch(from var(${token}) l c h / 0.5)`),
      );
      expect(getComputedStyle(block).fill).toBe(computed(`var(${token})`));
    }
  });
});

describe("WorkerGraph node context menu (real browser)", () => {
  for (const held of [false, true]) {
    it(`focuses the first item of a fresh menu on a second request at the same point of the same node${held ? ", with the button held until the release" : ""}`, async () => {
      mount();
      const node = await nodeA();
      let point: { x: number; y: number } | undefined;
      node.addEventListener(
        "contextmenu",
        (event) => {
          point ??= { x: event.clientX, y: event.clientY };
        },
        { once: true },
      );
      await userEvent.click(node, { button: "right", position: { x: 12, y: 8 } });
      await expect.element(item("Pause")).toHaveFocus();
      await userEvent.keyboard("{End}");
      await expect.element(item("Kill")).toHaveFocus();
      const firstMenu = menu().element();
      if (point === undefined) throw new Error("No contextmenu On The Node");

      // A press on the node focuses it, as a real second right-click would.
      node.focus();
      requestMenu(node, point, held ? 2 : 0);
      if (held) {
        // The release comes in a later task, once the fresh menu is mounted and waiting for it.
        await expect.poll(() => document.querySelector(".graph-context-menu")).not.toBe(firstMenu);
        window.dispatchEvent(new PointerEvent("pointerup"));
      }

      await expect.element(item("Pause")).toHaveFocus();
      await expect.element(menu()).toBeVisible();
      expect(menu().element()).not.toBe(firstMenu);
      expect(document.querySelectorAll(".graph-context-menu")).toHaveLength(1);
    });
  }

  for (const ending of ["pointercancel", "blur"] as const) {
    it(`leaves no menu mounted when a ${ending} cancels the right-press before its release`, async () => {
      mount();
      const node = await nodeA();
      const box = node.getBoundingClientRect();
      requestMenu(node, { x: box.x + 12, y: box.y + 8 }, 2);
      await expect.element(menu()).toBeInTheDocument();
      await expect.element(menu()).not.toBeVisible();

      window.dispatchEvent(ending === "blur" ? new FocusEvent("blur") : new PointerEvent(ending));

      await expect.element(menu()).not.toBeInTheDocument();
    });
  }
});
