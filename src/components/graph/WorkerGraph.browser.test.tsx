// WorkerGraph's node context menu in real Chromium and WebKit (vitest.config.ts,
// project `browser`): the engine owns the top layer, focus and the popover's
// light dismiss. Two request rules are proven here. Each right-click is its
// own request, so one at the same point of the same node as the open menu's
// still mounts a fresh menu and moves focus to its first item. A right-press
// whose gesture is cancelled before its release (`openContextMenu` in
// `#lib/context-menu`) leaves no menu mounted.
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
// The ELK layout runs in the test-only worker fake, which places node `i` at
// ((i + 1) × 100, (i + 1) × 50). `#lib/tauri` is mocked in spy mode, as in
// SessionCard's suite: it sits in an import cycle the browser mocker's
// `importOriginal` never settles on.

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { WorkerGraph } from "#components/graph/WorkerGraph";
import { ensureTemporal } from "#lib/polyfills";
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
  for (const id of ["w-a", "w-b"]) useWorkerStore.getState().removeWorker(id);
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

describe("WorkerGraph viewport (real browser)", () => {
  /** The viewport's pan and zoom as a matrix (engines spell an untouched one differently). */
  const viewport = (): DOMMatrixReadOnly => {
    const element = document.querySelector(".react-flow__viewport");
    if (element === null) throw new Error("No Viewport");
    return new DOMMatrixReadOnly(getComputedStyle(element).transform);
  };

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
