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
// mocked in spy mode: every export keeps its real implementation until a case
// stubs it.

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/rail.css";
import "#styles/view.css";
import { Activity } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { KIND_STYLE } from "#components/graph/ProvenanceEdge";
import { type GraphThreads, WorkerGraph } from "#components/graph/WorkerGraph";
import { ensureTemporal } from "#lib/polyfills";
import { useProvenanceStore } from "#store/provenance";
import { useThreadFacts } from "#store/thread-facts";
import { useWorkerStore } from "#store/workers";
import { ratio, token } from "#test/contrast";
import { MockElkWorker } from "#test/elk-worker-fake";
import { threadRow } from "#test/thread-row";

vi.mock(import("#lib/tauri"), { spy: true });

let root: Root | undefined;
let host: HTMLElement | undefined;

function mount(element: React.ReactElement = <WorkerGraph />): void {
  host = document.createElement("div");
  host.style.cssText = "position: fixed; inset: 0; inline-size: 900px; block-size: 600px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(element));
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
  useThreadFacts.setState({ facts: new Map() });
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
    for (const row of ["Started", "Sent A Command", "Sent A Message", "Note"]) {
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
  it("draws the border and the minimap block in the state's colour, whatever the spawn index", async () => {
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

    for (const [index, name] of [
      [1, "border-control"],
      [2, "amber"],
      [3, "rose"],
      [5, "fg-bright"],
    ] as const) {
      const node = document.querySelector(`.react-flow__node[data-id="w-${index}"] .worker-node`);
      const block = blocks[index];
      if (!(node && block)) throw new Error(`No Node ${index}`);
      expect(getComputedStyle(node).borderTopColor).toBe(token(name));
      expect(getComputedStyle(block).stroke).toBe(token(name));
      // The one that failed is an outline: it is told from the one that waits without its hue.
      const { fill } = getComputedStyle(block);
      if (name === "rose") expect(ratio(fill, [token("void")])).toBe(1);
      else expect(fill).toBe(token(name));
    }
  });
});

describe("WorkerGraph node context menu (real browser)", () => {
  for (const held of [false, true]) {
    it(`focuses the first item of a fresh menu on a second request at the same point of the same node${held ? ", with the button held until the release" : ""}`, async () => {
      mount();
      const node = await nodeA();
      // The first fit moves the node, and a press during it can meet the empty canvas.
      await settled();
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

/** A graph that can be hidden, as behind another page, and something beside it. */
function Beside({
  mode,
  threads,
}: {
  readonly mode: "visible" | "hidden";
  readonly threads: GraphThreads | undefined;
}): React.ReactElement {
  return (
    <>
      <button type="button">Elsewhere</button>
      <Activity mode={mode}>
        <div style={{ blockSize: 500 }}>
          <WorkerGraph threads={threads} />
        </div>
      </Activity>
    </>
  );
}

describe("WorkerGraph beside the threads", () => {
  const started = (from: string, to: string, seq: number) =>
    useProvenanceStore.getState().ingestEvent({
      ts: 0,
      seq,
      type: "worker_spawned",
      originWorker: from,
      payload: { workerId: to },
    });
  afterEach(() => useWorkerStore.setState({ listed: false }));
  beforeEach(() => {
    useWorkerStore.setState({ listed: true });
    useWorkerStore.getState().addWorker({
      id: "w-b",
      name: "Beta",
      state: "running",
      startedAt: new Date().toISOString(),
    });
    started("w-a", "w-b", 41);
  });

  const drawn = (over: Partial<GraphThreads> = {}): GraphThreads => ({
    status: "ready",
    error: null,
    retry: vi.fn(),
    whole: true,
    rows: new Map([
      ["w-a", threadRow("w-a", "Dock")],
      ["w-b", threadRow("w-b", "Harbor")],
    ]),
    onAct: vi.fn(),
    onOpen: vi.fn(),
    onStep: vi.fn(),
    ...over,
  });

  it("opens a thread from its node, and the started thread at the event of a line", async () => {
    const threads = drawn();
    mount(<WorkerGraph threads={threads} />);
    const node = await nodeA();
    // A node takes no focus before xyflow has measured it.
    await settled();
    node.focus();
    await userEvent.keyboard("{Enter}");
    expect(threads.onOpen).toHaveBeenCalledExactlyOnceWith("w-a");
    const line = document.querySelector<SVGGElement>(".react-flow__edge");
    line?.focus();
    await userEvent.keyboard("{Enter}");
    expect(threads.onStep).toHaveBeenCalledExactlyOnceWith("w-b", 41);
  });

  it("draws who started whom after a reload, when only the log still knows it", async () => {
    useProvenanceStore.getState().reset();
    const threads = drawn({
      rows: new Map([
        ["w-a", threadRow("w-a", "Dock")],
        ["w-b", threadRow("w-b", "Harbor", { parent: "w-a" })],
      ]),
    });
    mount(<WorkerGraph threads={threads} />);
    await nodeA();
    const lines = () => document.querySelectorAll<SVGGElement>(".react-flow__edge");
    await expect.poll(() => lines().length).toBe(1);
    lines()[0]?.focus();
    await userEvent.keyboard("{Enter}");
    expect(threads.onOpen).toHaveBeenCalledExactlyOnceWith("w-b");
    expect(threads.onStep).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: "loading", whole: false }, "Links Are Not Known Until The Log Is Read"],
    [{ status: "ready", whole: false }, "No Links In What Was Read"],
    [
      { status: "ready", whole: true },
      "No Links Recorded. A Line Is Drawn Only Where The Log Names A Cause",
    ],
  ] as const)("says of links that are not there only what was read: %j", async (read, words) => {
    useProvenanceStore.getState().reset();
    mount(<WorkerGraph threads={drawn(read)} />);
    await nodeA();
    await expect.element(page.getByText(words)).toBeVisible();
  });

  it("does not call nothing what it was not told yet", async () => {
    for (const id of ["w-a", "w-b"]) useWorkerStore.getState().removeWorker(id);
    useWorkerStore.setState({ listed: false });
    mount(<WorkerGraph threads={drawn({ rows: new Map() })} />);
    await expect.element(page.getByText("What Runs Is Not Known Yet")).toBeVisible();
    expect(document.body.textContent).not.toContain("No Threads Are Running");
  });

  it("changes a title in its node, from the menu", async () => {
    mount(<WorkerGraph threads={drawn()} />);
    const node = await nodeA();
    await settled();
    node.focus();
    const { x, y } = node.getBoundingClientRect();
    requestMenu(node, { x: x + 4, y: y + 4 }, 0);
    await userEvent.click(page.getByRole("menuitem", { name: "Rename" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Title" }), "Pier");
    await userEvent.keyboard("{Enter}");
    expect(useThreadFacts.getState().facts.get("w-a")?.title).toBe("Pier");
    await expect.poll(() => document.activeElement).toBe(node);
  });

  /** The menu of a thread, from which its title is changed in its node. */
  const renameA = async (): Promise<HTMLElement> => {
    const node = await nodeA();
    await settled();
    node.focus();
    const { x, y } = node.getBoundingClientRect();
    requestMenu(node, { x: x + 4, y: y + 4 }, 0);
    await userEvent.click(page.getByRole("menuitem", { name: "Rename" }));
    await expect.element(page.getByRole("textbox", { name: "Title" })).toHaveFocus();
    return node;
  };

  it("does not open the thread with the Enter that kept its title and is still down", async () => {
    const threads = drawn();
    mount(<WorkerGraph threads={threads} />);
    const node = await renameA();
    await userEvent.keyboard("{Enter>4/}");
    await expect.poll(() => document.activeElement).toBe(node);
    expect(threads.onOpen).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(threads.onOpen).toHaveBeenCalledExactlyOnceWith("w-a");
  });

  it("leaves a right press in the field of a title to the engine", async () => {
    mount(<WorkerGraph threads={drawn()} />);
    await renameA();
    const field = page.getByRole("textbox", { name: "Title" }).element();
    const press = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    field.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  });

  it("leaves a thread that is selected where it is when an arrow key leads on", async () => {
    mount(<WorkerGraph threads={drawn()} />);
    const node = await nodeA();
    await settled();
    await userEvent.click(node);
    await expect.poll(() => node.classList.contains("selected")).toBe(true);
    node.focus();
    const { transform } = node.style;
    await userEvent.keyboard("{ArrowRight}{ArrowUp}");
    await settled();
    expect(node.style.transform).toBe(transform);
  });

  it("shares no id with another graph of the document, by which its arrows are found", async () => {
    mount(
      <>
        <div style={{ blockSize: 300 }}>
          <WorkerGraph />
        </div>
        <div style={{ blockSize: 300 }}>
          <WorkerGraph threads={drawn()} />
        </div>
      </>,
    );
    await expect
      .poll(() => document.querySelectorAll(".react-flow__edge path[marker-end]").length)
      .toBe(2);
    const ids = [...document.querySelectorAll("[id]")].map(({ id }) => id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  const add = (id: string) =>
    useWorkerStore
      .getState()
      .addWorker({ id, name: id, state: "running", startedAt: new Date().toISOString() });
  const box = (selector: string): DOMRect | undefined =>
    document.querySelector(selector)?.getBoundingClientRect();
  const isApart = (a: DOMRect, b: DOMRect): boolean =>
    a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;

  // The pane beside the list, in windows of 390, 800 by 500, 1024, 1440 and 1440 at 200 percent.
  it.each([
    [390, 796],
    [520, 452],
    [720, 402],
    [744, 720],
    [1160, 852],
  ])(
    "lays nothing over the threads or over its words but the map, %i by %i px",
    async (width, height) => {
      await page.viewport(width < 500 ? width : width + 280, height + 48);
      // The real layout, with more threads than have room, linked and not.
      vi.unstubAllGlobals();
      for (let i = 0; i < 18; i++) add(`w-${i}`);
      const inPage = (threads: GraphThreads) => (
        <main className="view" style={{ inlineSize: width, blockSize: height }}>
          <WorkerGraph threads={threads} />
        </main>
      );
      mount(inPage(drawn()));
      await nodeA();
      await settled();
      const check = (words: string): void => {
        const said = box(words);
        const controls = box(".graph-controls");
        const pane = box(".react-flow");
        if (!(said && controls && pane)) throw new Error("No Bar");
        expect(isApart(said, controls)).toBe(true);
        // What the canvas cuts off is drawn nowhere, so what is not on it covers no thread.
        for (const part of [said, controls]) {
          expect(part.width).toBeGreaterThan(0);
          expect(isApart(part, pane)).toBe(true);
        }
        expect(said.left).toBeGreaterThanOrEqual(0);
        expect(controls.right).toBeLessThanOrEqual(width);
        expect(pane.height).toBeGreaterThan(height / 2);
      };
      check(".graph-legend");
      useProvenanceStore.getState().reset();
      await expect.element(page.getByText(/^No Links Recorded/)).toBeVisible();
      await settled();
      check(".graph-why");
      const pane = box(".react-flow") as DOMRect;
      const isWhole = [...document.querySelectorAll(".react-flow__node")].every((node) => {
        const { left, right, top, bottom } = node.getBoundingClientRect();
        return left >= pane.left && right <= pane.right && top >= pane.top && bottom <= pane.bottom;
      });
      expect(box(".react-flow__minimap") !== undefined).toBe(width >= 640 && !isWhole);
    },
  );

  it("has a map only while a part of a thread is out of sight", async () => {
    for (const id of ["w-c", "w-d", "w-e"]) add(id);
    mount(<WorkerGraph threads={drawn()} />);
    await nodeA();
    await settled();
    const map = () => document.querySelector(".react-flow__minimap");
    expect(map()).toBeNull();
    await expect
      .poll(async () => {
        await userEvent.click(page.getByRole("button", { name: /^Zoom In/ }));
        return map();
      })
      .not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: /^Fit View/ }));
    await expect.poll(map).toBeNull();
  });

  it("draws no line under the two threads it joins, nor under one between them", async () => {
    // The real layout puts the three that one thread started side by side.
    vi.unstubAllGlobals();
    for (const id of ["w-c", "w-d"]) add(id);
    started("w-a", "w-c", 42);
    started("w-a", "w-d", 43);
    useProvenanceStore.getState().ingestEvent({
      ts: 0,
      seq: 44,
      type: "bus_message",
      originWorker: "w-a",
      payload: { toWorker: "w-c" },
    });
    const ids = ["w-b", "w-c", "w-d"];
    mount(<WorkerGraph threads={drawn()} />);
    await nodeA();
    await settled();
    // Notes move no node: the three stay side by side, and one leads up.
    const at = (id: string) =>
      document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
    for (const [from, to] of [
      ["w-b", "w-c"],
      ["w-c", "w-d"],
      ["w-d", "w-b"],
      ["w-c", "w-a"],
    ] as const) {
      at(from)?.focus();
      await userEvent.keyboard("l");
      at(to)?.focus();
      await userEvent.keyboard("{Enter}");
    }
    await expect.poll(() => document.querySelectorAll(".provenance-edge__path").length).toBe(8);
    await settled();
    const tops = ids.map((id) => box(`.react-flow__node[data-id="${id}"]`)?.top);
    expect(new Set(tops).size).toBe(1);
    const cards = [...document.querySelectorAll(".react-flow__node")].map((node) =>
      node.getBoundingClientRect(),
    );
    const paths = [...document.querySelectorAll<SVGPathElement>(".provenance-edge__path")];
    expect(paths).toHaveLength(8);
    for (const path of paths) {
      const matrix = path.getScreenCTM();
      if (matrix === null) throw new Error("No Matrix");
      const length = path.getTotalLength();
      for (let at = 0; at <= 1; at += 0.05) {
        const { x, y } = path.getPointAtLength(length * at).matrixTransform(matrix);
        // It begins and ends at the border.
        const under = cards.some(
          (card) =>
            x > card.left + 1 && x < card.right - 1 && y > card.top + 1 && y < card.bottom - 1,
        );
        expect(under, `${path.getAttribute("d")} at ${at}`).toBe(false);
      }
    }
    // Two lines of the same two threads are two.
    expect(new Set(paths.map((path) => path.getAttribute("d"))).size).toBe(8);
  });

  it.each([
    ["beside the threads", true],
    ["on the classic page", false],
  ])(
    "has a place of its own to press for every line, both ways and over a rank, %s",
    async (_where, isBeside) => {
      vi.unstubAllGlobals();
      add("w-c");
      started("w-b", "w-c", 42);
      let seq = 43;
      const sent = (from: string, to: string, times: number, type = "bus_message") => {
        for (let i = 0; i < times; i++) {
          const payload = type === "bus_message" ? { toWorker: to } : { workerId: to };
          useProvenanceStore
            .getState()
            .ingestEvent({ ts: 0, seq: seq++, type, originWorker: from, payload });
        }
      };
      sent("w-a", "w-b", 12);
      sent("w-b", "w-a", 3);
      sent("w-a", "w-b", 2, "worker_input");
      sent("w-b", "w-a", 4, "worker_input");
      // Over the rank between, and back.
      sent("w-a", "w-c", 2);
      sent("w-c", "w-a", 7);
      sent("w-c", "w-c", 2);
      mount(<WorkerGraph threads={isBeside ? drawn() : undefined} />);
      await nodeA();
      await settled();
      const rects = (selector: string) =>
        [...document.querySelectorAll(selector)].map((one) => one.getBoundingClientRect());
      const cards = rects(".react-flow__node");
      const tops = cards.map(({ top }) => top);
      expect(new Set(tops).size).toBe(3);

      const lines = [...document.querySelectorAll(".react-flow__edge")];
      expect(lines).toHaveLength(9);
      for (const one of lines) {
        const name = one.getAttribute("aria-label") ?? "";
        const path = one.querySelector<SVGPathElement>(".provenance-edge__path");
        const matrix = path?.getScreenCTM();
        if (!(path && matrix)) throw new Error("No Line");
        const length = path.getTotalLength();
        let own = 0;
        for (let at = 0; at <= length; at++) {
          const { x, y } = path.getPointAtLength(at).matrixTransform(matrix);
          const under = cards.some(
            (card) =>
              x > card.left + 1 && x < card.right - 1 && y > card.top + 1 && y < card.bottom - 1,
          );
          expect(under, `${name} at ${at}`).toBe(false);
          if (document.elementFromPoint(x, y)?.closest(".react-flow__edge") === one) own++;
        }
        // What a pointer hits on it is that line, for no less than a target's 24 px.
        expect(own, name).toBeGreaterThan(24);
      }
      const counts = rects(".provenance-edge__count");
      expect(counts).toHaveLength(7);
      for (const [i, count] of counts.entries()) {
        for (const other of [...counts.slice(i + 1), ...cards])
          expect(isApart(count, other)).toBe(true);
      }
    },
  );

  describe.each([
    ["beside the threads", true],
    ["on the classic page", false],
  ])("a link that is begun %s", (_where, isBeside) => {
    const told = () => document.querySelector(".worker-graph [role=status]")?.textContent;
    const b = () => document.querySelector<HTMLElement>('.react-flow__node[data-id="w-b"]');
    const lines = () => document.querySelectorAll(".provenance-edge__path").length;
    const isShown = () => document.querySelector(".worker-graph")?.checkVisibility();
    let threads: GraphThreads;
    const elsewhere = () =>
      page.getByRole("button", { name: "Elsewhere" }).element() as HTMLButtonElement;
    const zoom = () => page.getByRole("button", { name: /^Zoom In/ }).element() as HTMLElement;
    beforeEach(async () => {
      threads = drawn();
      mount(<Beside mode="visible" threads={isBeside ? threads : undefined} />);
      const node = await nodeA();
      await settled();
      node.focus();
      await userEvent.keyboard("l");
      await expect.poll(told).toMatch(/^Linking From/);
    });

    /** Enter on another node opens it, as it does where L was never pressed. */
    const isGivenUp = async (): Promise<void> => {
      await expect.poll(told).toBe("");
      b()?.focus();
      await userEvent.keyboard("{Enter}");
      expect(lines()).toBe(1);
      if (isBeside) expect(threads.onOpen).toHaveBeenCalledExactlyOnceWith("w-b");
    };

    it("stays for as long as the focus is in the graph or on its buttons", async () => {
      zoom().focus();
      expect(told()).toMatch(/^Linking From/);
      b()?.focus();
      await userEvent.keyboard("{Enter}");
      await expect.poll(lines).toBe(2);
      expect(told()).toBe("");
    });

    it("is given up when the focus goes elsewhere from a button of the graph", async () => {
      zoom().focus();
      elsewhere().focus();
      await isGivenUp();
    });

    it("is given up when the focus goes from a button to nothing", async () => {
      zoom().focus();
      zoom().blur();
      await isGivenUp();
    });

    it("is given up when what has the focus is taken away, and the focus is caught elsewhere", async () => {
      const button = document.createElement("button");
      document.querySelector(".graph-controls")?.append(button);
      button.focus();
      button.remove();
      elsewhere().focus();
      await isGivenUp();
    });

    it("is given up when the graph is hidden", async () => {
      root?.render(<Beside mode="hidden" threads={isBeside ? threads : undefined} />);
      await expect.poll(() => isShown()).toBe(false);
      root?.render(<Beside mode="visible" threads={isBeside ? threads : undefined} />);
      await expect.poll(() => isShown()).toBe(true);
      await settled();
      await isGivenUp();
    });

    describe("and became a note", () => {
      const note = () =>
        document.querySelector<SVGGElement>('.react-flow__edge[data-id^="manual-"]');
      beforeEach(async () => {
        b()?.focus();
        await userEvent.keyboard("{Enter}");
        await expect.poll(lines).toBe(2);
      });

      it.each([
        [
          "the button of the bar",
          () => userEvent.click(page.getByRole("button", { name: "Delete Selected Edge" })),
        ],
        ["Backspace", () => userEvent.keyboard("{Backspace}")],
        ["Delete", () => userEvent.keyboard("{Delete}")],
      ])("leaves the focus with its thread when %s deletes it", async (_what, erase) => {
        note()?.focus();
        await userEvent.keyboard("{Enter}");
        await expect.poll(() => note()?.classList.contains("selected")).toBe(true);
        await erase();
        await expect.poll(lines).toBe(1);
        expect(document.activeElement).toBe(await nodeA());
      });

      it("leaves it there where a press chose the note", async () => {
        const path = note()?.querySelector<SVGPathElement>(".provenance-edge__path");
        const matrix = path?.getScreenCTM();
        if (!(path && matrix)) throw new Error("No Line");
        const { x, y } = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(matrix);
        const { left, top } = document.body.getBoundingClientRect();
        await userEvent.click(document.body, { position: { x: x - left, y: y - top } });
        await expect.poll(() => note()?.classList.contains("selected")).toBe(true);
        await userEvent.keyboard("{Backspace}");
        await expect.poll(lines).toBe(1);
        expect(document.activeElement).toBe(await nodeA());
      });

      it("takes it from nothing that stays", async () => {
        note()?.focus();
        await userEvent.keyboard("{Enter}");
        b()?.focus();
        await userEvent.keyboard("{Backspace}");
        await expect.poll(lines).toBe(1);
        expect(document.activeElement).toBe(b());
      });
    });
  });

  it("names the one that started a thread where that one is gone", async () => {
    useWorkerStore.getState().removeWorker("w-b");
    const rows = new Map([
      ["w-a", threadRow("w-a", "Dock", { parent: "w-gone" })],
      ["w-gone", threadRow("w-gone", "Harbor", { open: false })],
    ]);
    mount(<WorkerGraph threads={drawn({ rows })} />);
    expect((await nodeA()).textContent).toContain("Started By Harbor, Which Ended");
  });

  it("never fits a word under 11 px", async () => {
    for (let i = 0; i < 24; i++) {
      useWorkerStore.getState().addWorker({
        id: `w-${i}`,
        name: `Worker ${i}`,
        state: "running",
        startedAt: new Date().toISOString(),
      });
    }
    mount(<WorkerGraph threads={drawn()} />);
    const node = await nodeA();
    await settled();
    const zoom = viewport().a;
    expect(zoom).toBeGreaterThanOrEqual(0.92);
    for (const word of node.querySelectorAll("*")) {
      const size = Number.parseFloat(getComputedStyle(word).fontSize) * zoom;
      expect(size, word.outerHTML).toBeGreaterThanOrEqual(11);
    }
  });

  it("keeps every line apart from the ground in both themes, and its kind without a colour", async () => {
    mount(<WorkerGraph threads={drawn()} />);
    await nodeA();
    await settled();
    for (const theme of ["dark", "light"]) {
      document.documentElement.setAttribute("data-theme", theme);
      const path = document.querySelector(".provenance-edge__path");
      if (path === null) throw new Error("No Line");
      expect(ratio(getComputedStyle(path).stroke, [token("void")])).toBeGreaterThanOrEqual(3);
    }
    document.documentElement.removeAttribute("data-theme");
    const dashes = Object.values(KIND_STYLE).map(({ dash }) => dash);
    // Long, short, long and short, long and two short: no two have the same number of strokes and
    // nearly the same length, which "3 3" and "1.5 3" had.
    expect(dashes).toEqual([undefined, "6 4 2 4", "10 4", "2 4", "10 3 2 3 2 3"]);
  });

  it("shows the way that led to the thread with the focus, and an arrow key leads on", async () => {
    useWorkerStore.getState().addWorker({
      id: "w-c",
      name: "Gamma",
      state: "running",
      startedAt: new Date().toISOString(),
    });
    started("w-b", "w-c", 42);
    useProvenanceStore.getState().ingestEvent({
      ts: 0,
      seq: 43,
      type: "bus_message",
      originWorker: "w-a",
      payload: { toWorker: "w-c" },
    });
    mount(<WorkerGraph threads={drawn()} />);
    const node = await nodeA();
    await settled();
    const at = (id: string) => document.querySelector(`.react-flow__node[data-id="${id}"]`);
    const standing = () =>
      [...document.querySelectorAll(".provenance-edge__path")].map((path) =>
        path.getAttribute("data-standing"),
      );
    expect(standing()).toEqual([null, null, null]);
    node.focus();
    // Nobody started the first one: no line to it, and none steps back.
    expect(standing()).toEqual([null, null, null]);
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(at("w-b"));
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(at("w-c"));
    await expect.poll(standing).toEqual(["line", "line", "back"]);
    const widths = [...document.querySelectorAll(".provenance-edge__path")].map(
      (path) => getComputedStyle(path).strokeWidth,
    );
    expect(widths).toEqual(["2.5px", "2.5px", "1.5px"]);
  });

  it("begins at the thread that waits, where not all of them have room", async () => {
    const rows = new Map(drawn().rows);
    for (let i = 0; i < 24; i++) {
      const id = `w-${i}`;
      useWorkerStore.getState().addWorker({
        id,
        name: `Worker ${i}`,
        state: "running",
        startedAt: new Date().toISOString(),
      });
      const status = { kind: "stopped", since: 0, by: null } as const;
      rows.set(id, threadRow(id, `Thread ${i}`, i === 12 ? { status } : {}));
    }
    mount(<WorkerGraph threads={drawn({ rows })} />);
    await nodeA();
    await settled();
    const pane = document.querySelector(".react-flow")?.getBoundingClientRect();
    const first = document.querySelector('[data-id="w-12"]')?.getBoundingClientRect();
    if (!(pane && first)) throw new Error("No Node");
    expect(first.left).toBeGreaterThan(pane.left);
    expect(first.right).toBeLessThan(pane.right);
    expect(first.top).toBeGreaterThan(pane.top);
    expect(first.bottom).toBeLessThan(pane.bottom);
    expect(document.querySelector(".react-flow__minimap")).not.toBeNull();
  });

  it("says of a thread that only the log knows that it is not read yet", async () => {
    const rows = new Map([
      ["w-a", threadRow("w-a", "Dock", { lastSeq: 0, status: { kind: "new", since: 0 } })],
      ["w-b", threadRow("w-b", "Harbor", { unheard: true })],
    ]);
    mount(<WorkerGraph threads={drawn({ status: "loading", whole: false, rows })} />);
    expect((await nodeA()).getAttribute("aria-label")).toBe("Dock, Not Read Yet");
    const other = document.querySelector('.react-flow__node[data-id="w-b"]');
    expect(other?.getAttribute("aria-label")).toBe("Harbor, Not Read");
    expect(document.querySelector(".react-flow__node .mark")).toBeNull();
  });

  it("looks at the thread that waits once the log is read and its lines moved the nodes", async () => {
    // The real ELK layout: the fake one does not move a node for a line.
    vi.unstubAllGlobals();
    useProvenanceStore.getState().reset();
    const ids = ["w-a", "w-b", "w-c", "w-d", "w-e", "w-f", "w-g"];
    for (const id of ids.slice(2)) {
      useWorkerStore
        .getState()
        .addWorker({ id, name: id, state: "running", startedAt: new Date().toISOString() });
    }
    const rowsWith = (isRead: boolean) =>
      new Map(
        ids.map((id, i) => {
          const waits = { status: { kind: "stopped", since: 0, by: null } } as const;
          const parent = ids[i - 1] ?? null;
          return [id, threadRow(id, id, isRead ? { parent, ...(id === "w-g" && waits) } : {})];
        }),
      );
    const loading = drawn({ status: "loading", whole: false, rows: rowsWith(false) });
    mount(<WorkerGraph threads={loading} />);
    await nodeA();
    await settled();
    root?.render(<WorkerGraph threads={drawn({ rows: rowsWith(true) })} />);
    await expect.poll(() => document.querySelectorAll(".react-flow__edge").length).toBe(6);
    await settled();
    const pane = document.querySelector(".react-flow")?.getBoundingClientRect();
    const last = document.querySelector('[data-id="w-g"]')?.getBoundingClientRect();
    if (!(pane && last)) throw new Error("No Node");
    expect(last.top).toBeGreaterThan(pane.top);
    expect(last.bottom).toBeLessThan(pane.bottom);
  });
});
