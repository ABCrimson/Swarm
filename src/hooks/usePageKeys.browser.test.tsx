// Focus and scroll on a page, in Chromium and WebKit: which element an engine
// gives the focus of a press, from where it scrolls, and what becomes of the
// focus of a control that is taken away, jsdom cannot tell. Every page of the
// app is asked the same in e2e/focus.spec.ts.

import "#test/browser-styles";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { usePageKeys } from "#hooks/usePageKeys";

const LONG = { height: 200, overflow: "auto" } as const;

/** A button that its own press takes away, `after` so many milliseconds. */
function Passing({ name, after }: { readonly name: string; readonly after: number }) {
  const [gone, setGone] = useState(false);
  return gone ? null : (
    <button
      type="button"
      onClick={() => {
        if (after === 0) setGone(true);
        else setTimeout(() => setGone(true), after);
      }}
    >
      {name}
    </button>
  );
}

/** A page beside the threads, or that of the classic frame, with two boxes that scroll and a head that does not. */
function Page({ classic }: { readonly classic: boolean }): React.ReactElement {
  usePageKeys();
  return (
    <>
      <p style={{ margin: 0 }}>Beside The Page</p>
      <main
        {...(classic ? { id: "main-content" } : { className: "view" })}
        aria-label="Page"
        tabIndex={-1}
      >
        <h1 tabIndex={-1}>Tools</h1>
        <input aria-label="Filter" />
        <button type="button">Refresh</button>
        <div data-testid="first" style={LONG}>
          <p>Words To Read</p>
          <input aria-label="Name" />
          <button type="button">Save</button>
          <Passing name="Goes" after={0} />
          <Passing name="Goes Later" after={150} />
          <label>
            <input type="radio" /> Dark
          </label>
          <select aria-label="Source">
            <option>All</option>
          </select>
          <div style={{ height: 2000 }} />
        </div>
        <div data-testid="second" style={LONG}>
          <p>Other Words</p>
          <div style={{ height: 2000 }} />
        </div>
        {/* The graph and the strip hear every press on them. */}
        <div className="react-flow" style={{ height: 60 }} />
      </main>
    </>
  );
}

let host: HTMLElement;
let root: Root;
const at = () => document.activeElement;
const first = page.getByTestId("first");
const second = page.getByTestId("second");
const main = page.getByRole("main");
const name = page.getByRole("textbox", { name: "Name" });
const title = page.getByRole("heading", { name: "Tools" });
const top = (box: typeof first): number => box.element().scrollTop;
/** Where `box` comes to rest: an engine moves it over some frames. */
async function rest(box: typeof first): Promise<number> {
  for (let still = 0, last = top(box); still < 6; last = top(box)) {
    await new Promise(requestAnimationFrame);
    still = top(box) === last ? still + 1 : 0;
  }
  return top(box);
}
const hasRing = (): boolean =>
  at() !== null && getComputedStyle(at() as Element).outlineStyle !== "none";

async function show(classic = false): Promise<void> {
  await page.viewport(900, 700);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(<Page classic={classic} />));
}
afterEach(() => {
  root.unmount();
  host.remove();
});

describe.each([
  ["beside the threads", false],
  ["of the classic frame", true],
])("a page %s", (_where, classic) => {
  beforeEach(() => show(classic));

  it("scrolls the box that was pressed, and draws no ring round it", async () => {
    for (const [box, other, words] of [
      [second, first, "Other Words"],
      [first, second, "Words To Read"],
    ] as const) {
      for (const press of [
        () => box.click({ position: { x: 700, y: 180 } }),
        () => page.getByText(words).click({ position: { x: 4, y: 4 } }),
      ]) {
        const others = await rest(other);
        await press();
        expect(at()).not.toBe(document.body);
        await userEvent.keyboard("{PageDown}");
        await expect.poll(() => top(box)).toBeGreaterThan(0);
        await rest(box);
        expect(top(other)).toBe(others);
        expect(hasRing()).toBe(false);
        box.element().scrollTop = 0;
      }
    }
  });

  it("scrolls the first box that has more to show before any press", async () => {
    (title.element() as HTMLElement).focus();
    await userEvent.keyboard("{End}");
    await expect.poll(() => top(first)).toBeGreaterThan(1000);
    expect(top(second)).toBe(0);
    // The box is a stop of Tab as little as it was.
    await userEvent.keyboard("{Tab}");
    expect(first.element().hasAttribute("tabindex")).toBe(false);
  });

  it.each([
    ["Goes", 0],
    ["Goes Later", 0],
    ["Goes", 1],
    ["Goes Later", 1],
  ])("catches the focus of %j, which its press takes away (by a key: %i)", async (gone, byKey) => {
    const button = page.getByRole("button", { name: gone, exact: true });
    if (byKey === 1) {
      (button.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
    } else await button.click();
    await expect.element(button).not.toBeInTheDocument();
    await expect.poll(at).toBe(main.element());
    expect(hasRing()).toBe(false);
    await userEvent.keyboard(" ");
    await expect.poll(() => top(first)).toBeGreaterThan(0);
  });

  it("gives a press beside the page to the page, whose keys go on", async () => {
    await page.getByText("Beside The Page").click();
    if (classic) expect(at()).toBe(main.element());
    await userEvent.keyboard("{PageDown}");
    await expect.poll(() => top(first)).toBeGreaterThan(0);
  });

  it("leaves a key to the field it is typed in", async () => {
    await name.click();
    await userEvent.keyboard("a b{Home}c{End}d");
    await expect.element(name).toHaveValue("ca bd");
    await expect.element(name).toHaveFocus();
    expect(top(first)).toBe(0);
  });

  it("gives the focus to what is pressed, whose keys are heard from there", async () => {
    const save = page.getByRole("button", { name: "Save" });
    await save.click();
    await expect.element(save).toHaveFocus();
    expect(save.element().matches(":focus-visible")).toBe(false);
    const dark = page.getByRole("radio", { name: "Dark" });
    await dark.click();
    await expect.element(dark).toHaveFocus();
    await save.click();
    await page.getByText("Dark").click();
    await expect.element(dark).toHaveFocus();
    // A press that is prevented opens no list of a select.
    const pressed: boolean[] = [];
    const source = page.getByRole("combobox", { name: "Source" }).element();
    source.addEventListener("mousedown", (event) => {
      pressed.push(event.defaultPrevented);
      event.preventDefault();
    });
    await userEvent.click(source);
    expect(pressed).toEqual([false]);
  });

  it("takes the focus from a button for a press on nothing: Space scrolls, and presses it no more", async () => {
    const save = page.getByRole("button", { name: "Save" });
    let count = 0;
    save.element().addEventListener("click", () => count++);
    await save.click();
    await first.click({ position: { x: 700, y: 180 } });
    await userEvent.keyboard(" ");
    await expect.poll(() => top(first)).toBeGreaterThan(0);
    expect(count).toBe(1);
  });

  it("takes it from a field too, where a key typed after the press would go", async () => {
    await name.click();
    await userEvent.keyboard("a");
    await first.click({ position: { x: 700, y: 180 } });
    for (const key of [" ", "{ArrowDown}", "{End}"]) {
      const was = await rest(first);
      await userEvent.keyboard(key);
      await expect.poll(() => top(first)).toBeGreaterThan(was);
    }
    await expect.element(name).toHaveValue("a");
  });

  it("lets a press select words, and a key that scrolls leaves them selected", async () => {
    await page.getByText("Words To Read").dblClick({ position: { x: 4, y: 4 } });
    const chosen = () => getSelection()?.toString().trim();
    expect(chosen()).toBe("Words");
    await userEvent.keyboard("{PageDown}");
    await expect.poll(() => top(first)).toBeGreaterThan(0);
    expect(chosen()).toBe("Words");
  });

  it("goes on in its box after a dialog, and scrolls nothing under it", async () => {
    await page.getByText("Words To Read").click({ position: { x: 4, y: 4 } });
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => top(first)).toBeGreaterThan(0);
    const dialog = document.createElement("dialog");
    dialog.innerHTML = "<p>Sure?</p>";
    host.append(dialog);
    dialog.showModal();
    const was = await rest(first);
    await userEvent.keyboard("{PageDown}");
    expect(await rest(first)).toBe(was);
    await userEvent.keyboard("{Escape}");
    await expect.poll(at).not.toBe(document.body);
    await userEvent.keyboard("{PageDown}");
    await expect.poll(() => top(first)).toBeGreaterThan(was);
    expect(hasRing()).toBe(false);
  });

  it("scrolls nothing under a dialog that a press beside it left without the focus", async () => {
    const dialog = document.createElement("dialog");
    dialog.innerHTML = "<p>Sure?</p>";
    host.append(dialog);
    dialog.showModal();
    dialog.blur();
    expect(at()).toBe(document.body);
    await userEvent.keyboard("{PageDown}");
    expect(await rest(first)).toBe(0);
    // It cannot have the focus there, and so is lent no place for it.
    expect(first.element().hasAttribute("tabindex")).toBe(false);
  });

  it("leaves its keys to a field of the head, and Space alone to a button of it", async () => {
    const filter = page.getByRole("textbox", { name: "Filter" });
    await filter.click();
    await userEvent.keyboard("b{Home}a {End}c{ArrowDown}");
    await expect.element(filter).toHaveValue("a bc");
    await expect.element(filter).toHaveFocus();
    expect(await rest(first)).toBe(0);
    const refresh = page.getByRole("button", { name: "Refresh" });
    let count = 0;
    refresh.element().addEventListener("click", () => count++);
    await refresh.click();
    await userEvent.keyboard(" ");
    expect(count).toBe(2);
    expect(await rest(first)).toBe(0);
    await userEvent.keyboard("{PageDown}");
    await expect.poll(() => top(first)).toBeGreaterThan(0);
  });

  it("draws no ring round a title that was pressed, whatever key follows", async () => {
    await title.click({ position: { x: 4, y: 4 } });
    await expect.element(title).toHaveFocus();
    await userEvent.keyboard("j");
    expect(hasRing()).toBe(false);
    // Whoever gives it the focus by a key sees where it is.
    (title.element() as HTMLElement).blur();
    (title.element() as HTMLElement).focus();
    expect(title.element().hasAttribute("data-box")).toBe(false);
  });

  it("hears a press on a canvas, which is not prevented", async () => {
    await name.click();
    const canvas = document.querySelector(".react-flow") as Element;
    const prevented: boolean[] = [];
    canvas.addEventListener("mousedown", (event) => prevented.push(event.defaultPrevented));
    await userEvent.click(canvas);
    expect(prevented).toEqual([false]);
    await expect.element(main).toHaveFocus();
  });
});
