// Selecting words of an answer in Chromium and WebKit: jsdom lays out no range.

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/rail.css";
import { useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { Quote } from "#components/thread/Quote";
import { useCompose } from "#store/compose";

const onWhy = vi.fn<(seq: number) => void>();

function Tile(): React.ReactElement {
  const ref = useRef<HTMLElement>(null);
  return (
    <main ref={ref} className="tile" data-tile="t1">
      <p className="answer">The tide is six minutes early.</p>
      <div className="answer" data-two="">
        <p className="md" data-seq="41">
          High water was at noon.
        </p>
        <p className="md" data-seq="42">
          I read the gauge twice.
        </p>
      </div>
      <p data-asked="">What the person wrote.</p>
      <textarea aria-label="Message" />
      <Quote thread="t1" tileRef={ref} onWhy={onWhy} />
    </main>
  );
}

let host: HTMLElement;
let root: Root;
const quote = page.getByRole("button", { name: "Quote" });
const why = page.getByRole("button", { name: "Why" });
const select = (selector: string): void => {
  const node = host.querySelector(selector);
  if (node) getSelection()?.selectAllChildren(node);
};

beforeEach(() => {
  localStorage.clear();
  onWhy.mockClear();
  useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(<Tile />));
});
afterEach(() => {
  getSelection()?.empty();
  root.unmount();
  host.remove();
});

it("puts the selected words of an answer under what is typed, and the focus in the box", async () => {
  useCompose.getState().setDraft("thread:t1", "First");
  select(".answer");
  await quote.click();
  expect(useCompose.getState().drafts.get("thread:t1")).toBe(
    "First\n\n> The tide is six minutes early.\n\n",
  );
  await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();
  await expect.element(quote).not.toBeInTheDocument();
});

/** A transcript that scrolls, over a box. */
function LongTile(): React.ReactElement {
  const ref = useRef<HTMLElement>(null);
  return (
    <main ref={ref} className="tile" data-tile="t1" style={{ height: 400, width: 320 }}>
      <div role="log" style={{ flex: "0 0 200px", overflow: "auto" }}>
        <div style={{ padding: "160px 0 700px 250px" }}>
          <p className="answer" data-seq="7">
            Six minutes early at Gull Point.
          </p>
        </div>
      </div>
      <textarea aria-label="Message" />
      <Quote thread="t1" tileRef={ref} onWhy={onWhy} />
    </main>
  );
}

it("stays in sight and off the message box, wherever the transcript is scrolled", async () => {
  flushSync(() => root.render(<LongTile />));
  const log = page.getByRole("log").element();
  const [view, tile] = [log, log.parentElement].map((one) => one?.getBoundingClientRect());
  if (!view || !tile) throw new Error("No tile");
  select(".answer");
  for (const top of [0, 20, 200]) {
    log.scrollTo({ top });
    await expect.element(quote).toBeVisible();
    await new Promise(requestAnimationFrame);
    const box = quote.element().getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(view.top);
    expect(box.bottom).toBeLessThanOrEqual(view.bottom);
    expect(box.right).toBeLessThanOrEqual(tile.right);
    const beside = why.element().getBoundingClientRect();
    expect(beside.left).toBeGreaterThanOrEqual(box.right);
    expect(beside.right).toBeLessThanOrEqual(tile.right);
  }
  log.scrollTo({ top: 600 });
  await expect.element(quote).not.toBeInTheDocument();
});

it("asks why about the words that are selected, and leaves them selected", async () => {
  const box = page.getByRole("textbox", { name: "Message" });
  box.element().focus();
  select('[data-seq="42"]');
  await why.click();
  expect(onWhy).toHaveBeenCalledExactlyOnceWith(42);
  expect(getSelection()?.toString()).toContain("the gauge twice");
  await expect.element(box).toHaveFocus();
});

it("asks nothing about words of two events, which have no one cause", async () => {
  select("[data-two]");
  await expect.element(quote).toBeVisible();
  await expect.element(why).not.toBeInTheDocument();
  getSelection()?.empty();
  await expect.element(quote).not.toBeInTheDocument();
  // From within the one into the other, as a hand selects them.
  const [from, to] = [...host.querySelectorAll("[data-seq]")].map(({ firstChild }) => firstChild);
  if (!from || !to) throw new Error("No words");
  getSelection()?.setBaseAndExtent(from, 5, to, 6);
  await expect.element(quote).toBeVisible();
  await expect.element(why).not.toBeInTheDocument();
});

it("offers nothing for words that are not the agent's", async () => {
  select("[data-asked]");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await expect.element(quote).not.toBeInTheDocument();
});
