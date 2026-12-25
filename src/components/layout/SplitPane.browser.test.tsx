// SplitPane in real Chromium and WebKit (vitest.config.ts, project
// `browser`). jsdom has no layout, and its setPointerCapture accepts the call
// but captures nothing, so the unit suite fakes the container's box and
// dispatches lostpointercapture itself. Here the drag is real pointer input:
// the divider captures the pointer on press, so a move that leaves the
// divider still reaches it, and the engine fires lostpointercapture after the
// release, which is the one place a drag persists. SplitPane imports no
// stylesheet and this suite imports no stylesheet, so the grid is a
// plain block and the divider a UA-styled <hr>; the drag maths read only the
// container's measured box, which the fixed host sets.

import { createStore, Provider } from "jotai";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { SplitPane } from "#components/layout/SplitPane";
import { paneSizesAtom } from "#store/ui";

let root: Root | undefined;
let host: HTMLElement | undefined;

function mount() {
  const store = createStore();
  const writes: unknown[] = [];
  store.sub(paneSizesAtom, () => writes.push(store.get(paneSizesAtom)));

  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 40px; inset-inline-start: 60px; inline-size: 800px; block-size: 400px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => {
    mounted.render(
      <Provider store={store}>
        <SplitPane primary={<p>Primary</p>} secondary={<p>Secondary</p>} />
      </Provider>,
    );
  });

  const divider = page.getByRole("separator", { name: "Resize Columns" });
  const container = divider.element().parentElement;
  if (!container) throw new Error("The divider has no container");
  return { store, writes, divider, container };
}

/**
 * A viewport point at `percent` of the container's measured width, on a
 * row below the divider: only pointer capture routes a move there to it.
 */
function pointAt(container: HTMLElement, divider: Element, percent: number) {
  const box = container.getBoundingClientRect();
  const y = divider.getBoundingClientRect().bottom + 24;
  const x = box.left + (box.width * percent) / 100;
  expect(document.elementFromPoint(x, y)).not.toBe(divider);
  return { x, y };
}

/** One CSS pixel of the container's width, in percent: the drag's precision. */
const pixelPercent = (container: HTMLElement): number =>
  100 / container.getBoundingClientRect().width;

afterEach(() => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
});

describe("SplitPane (real browser)", () => {
  it("follows a captured drag and persists it once, when the release ends the capture", async () => {
    const { store, writes, divider, container } = mount();

    await userEvent.pointer({ target: divider, keys: "[MouseLeft>]" });
    await expect.element(divider).toHaveAttribute("data-dragging");
    await userEvent.pointer([
      { coords: pointAt(container, divider.element(), 30) },
      { coords: pointAt(container, divider.element(), 35) },
    ]);

    await expect.element(divider).toHaveAttribute("aria-valuenow", "35");
    expect(writes).toHaveLength(0);

    await userEvent.pointer({ keys: "[/MouseLeft]" });

    await expect.element(divider).not.toHaveAttribute("data-dragging");
    expect(writes).toHaveLength(1);
    const { main, detail } = store.get(paneSizesAtom);
    expect(Math.abs(main - 35)).toBeLessThanOrEqual(pixelPercent(container));
    expect(detail).toBe(100 - main);
    expect(container.style.getPropertyValue("--split-main")).toBe(`${main}%`);
  });

  it("clamps a drag past either end to the 20/80 limits", async () => {
    const { store, writes, divider, container } = mount();

    await userEvent.pointer([
      { target: divider, keys: "[MouseLeft>]" },
      { coords: pointAt(container, divider.element(), 95) },
      { keys: "[/MouseLeft]" },
    ]);
    await expect.element(divider).not.toHaveAttribute("data-dragging");
    expect(store.get(paneSizesAtom)).toEqual({ main: 80, detail: 20 });

    await userEvent.pointer([
      { target: divider, keys: "[MouseLeft>]" },
      { coords: pointAt(container, divider.element(), 5) },
      { keys: "[/MouseLeft]" },
    ]);
    await expect.element(divider).not.toHaveAttribute("data-dragging");
    expect(store.get(paneSizesAtom)).toEqual({ main: 20, detail: 80 });
    expect(writes).toHaveLength(2);
  });
});
