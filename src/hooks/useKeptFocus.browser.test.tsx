// The focus through a narrower window and through presses on nothing, in
// Chromium and WebKit: what an engine does with the focus of a part that is no
// longer drawn, and of a press, is what jsdom cannot tell.

import { useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { useKeptFocus } from "#hooks/useKeptFocus";

/** The frame's parts and its one rule for a narrow window, with a thread open. */
function Frame(): React.ReactElement {
  const frame = useRef<HTMLDivElement>(null);
  useKeptFocus(frame);
  return (
    <div ref={frame}>
      <style>{"@media (width < 760px) { .rail { display: none } }"}</style>
      <nav className="rail">
        <h2>Working</h2>
        <button type="button">Row</button>
      </nav>
      <main data-tile="a">
        <header className="tile-head">
          <h1>Title</h1>
        </header>
        <div role="log" tabIndex={-1}>
          Words
        </div>
        <textarea aria-label="Message" />
        <p className="under">$0.20 So Far</p>
      </main>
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

it("brings no focus into the frame that it did not have", async () => {
  await page.viewport(390, 844);
  await page.viewport(1440, 900);
  expect(document.activeElement).toBe(document.body);
});

it("stays where it is when a press hits nothing in the rail, the header or under the box", async () => {
  await box.click();
  for (const blank of ["Working", "Title", "$0.20 So Far"]) {
    await page.getByText(blank).click();
    await expect.element(box).toHaveFocus();
  }
});
