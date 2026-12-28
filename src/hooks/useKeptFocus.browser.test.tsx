// The focus through a narrower window and through presses on nothing, in
// Chromium and WebKit: what an engine does with the focus of a part that is no
// longer drawn, and of a press, is what jsdom cannot tell.

import { useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { useKeptFocus } from "#hooks/useKeptFocus";

/** The frame's parts and its one rule for a narrow window, with a thread open whose tile has room beside its words, or with a page in its place. */
function Frame({ view = false }: { readonly view?: boolean }): React.ReactElement {
  const frame = useRef<HTMLDivElement>(null);
  useKeptFocus(frame);
  return (
    <div ref={frame}>
      <style>{"@media (width < 760px) { .rail { display: none } }"}</style>
      <nav className="rail">
        <h2>Working</h2>
        <button type="button">Row</button>
      </nav>
      {view ? (
        <>
          {/* One that was visited before, as a hidden `<Activity>` leaves it. */}
          <main className="view" data-view="swarm" style={{ display: "none" }}>
            <h1 tabIndex={-1}>Swarm</h1>
          </main>
          <main className="view" data-view="tools" tabIndex={-1}>
            <h1 tabIndex={-1}>Tools</h1>
          </main>
        </>
      ) : (
        <main className="tile" data-tile="a" tabIndex={-1} style={{ paddingInline: 200 }}>
          <header className="tile-head">
            <h1>Title</h1>
          </header>
          <div role="log" tabIndex={-1}>
            Words
          </div>
          <p>Words To Select</p>
          <textarea aria-label="Message" />
          <p className="under">$0.20 So Far</p>
        </main>
      )}
    </div>
  );
}

let host: HTMLElement;
let root: Root;
const row = page.getByRole("button", { name: "Row" });
const box = page.getByRole("textbox", { name: "Message" });

beforeEach(async () => {
  await page.viewport(1440, 900);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(<Frame />));
});
afterEach(() => {
  root.unmount();
  host.remove();
});

it("goes to the part that is left when the window gets narrow, and back when it is wide again", async () => {
  await row.click();
  row.element().focus();
  for (const width of [1000, 700, 390]) await page.viewport(width, 844);
  await expect.element(box).toHaveFocus();
  for (const width of [700, 1000, 1440]) await page.viewport(width, 900);
  await expect.element(row).toHaveFocus();
});

it("goes into an open panel that covers the tile in a narrow window, and back to the message box", async () => {
  const cover = document.createElement("style");
  cover.textContent =
    "@media (width < 760px) { .tile:has(.panel) > :not(.panel) { visibility: hidden } }";
  const panel = document.createElement("aside");
  panel.className = "panel";
  panel.innerHTML = '<button type="button" role="tab" aria-selected="true">Why</button>';
  host.append(cover);
  page.getByRole("main").element().append(panel);
  await box.click();
  await page.viewport(700, 900);
  await expect.element(page.getByRole("tab", { name: "Why" })).toHaveFocus();
  await page.viewport(1024, 900);
  await expect.element(box).toHaveFocus();
});

it("goes to the title of the page that is left when the window gets narrow, and back", async () => {
  flushSync(() => root.render(<Frame view />));
  const title = page.getByRole("heading", { name: "Tools" });
  row.element().focus();
  await page.viewport(700, 900);
  await expect.element(title).toHaveFocus();
  await page.viewport(1440, 900);
  await expect.element(row).toHaveFocus();
});

it("brings no focus into the frame that it did not have", async () => {
  await page.viewport(390, 844);
  await page.viewport(1440, 900);
  expect(document.activeElement).toBe(document.body);
});

it("stays where it is when a press hits the empty part of a tile", async () => {
  await box.click();
  const tile = page.getByRole("main");
  const { width, height } = tile.element().getBoundingClientRect();
  for (const x of [20, width - 20]) {
    await tile.click({ position: { x, y: height / 2 } });
    await expect.element(box).toHaveFocus();
  }
});

it("lets a press select words of a tile, and drops no focus to the page", async () => {
  await box.click();
  const words = page.getByText("Words To Select");
  await words.dblClick({ position: { x: 4, y: 4 } });
  expect(getSelection()?.toString().trim()).toBe("Words");
  await expect.element(page.getByRole("main")).toHaveFocus();
  // Beside the words of the same line there is nothing to select.
  await box.click();
  await words.click({ position: { x: words.element().clientWidth - 4, y: 4 } });
  await expect.element(box).toHaveFocus();
});

it("stays where it is when a press hits nothing in the rail, the header or under the box", async () => {
  await box.click();
  for (const blank of ["Working", "Title", "$0.20 So Far"]) {
    await page.getByText(blank).click();
    await expect.element(box).toHaveFocus();
  }
});

it("gives the focus to a button of the rail that is pressed, without a ring", async () => {
  await box.click();
  await row.click();
  await expect.element(row).toHaveFocus();
  expect(row.element().matches(":focus-visible")).toBe(false);
});
