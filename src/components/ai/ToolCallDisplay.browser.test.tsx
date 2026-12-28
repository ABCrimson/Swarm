// The tool call card in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's stylesheets from `#test/browser-styles`: the
// hover state of the summary reaches the card's border (`:has()` on the
// details element), a marked escape in the input keeps the string's
// computed colour on both sides of it, which jsdom cannot compute, and a full
// result dense in invisible characters marks no more than `MAX_MARKED_RUNS`
// of them, which WebKit's layout of one long line depends on, and a pre with
// a line longer than 1,000 characters computes `contain: inline-size`, so no
// container measures that line's intrinsic width, while a shorter one does not,
// and a collapsed result's preview is clipped between two lines, not through one,
// its sixth line ending in the engine's ellipsis when more follows and a mark
// on that line painting exactly as one on the first (read from a screenshot),
// while a preview of six lines or fewer shows its typed ellipsis once.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ToolCallDisplay } from "#components/ai/ToolCallDisplay";
import { MAX_MARKED_RUNS } from "#components/ui/CodeText";
import { spellInvisibleInCode } from "#lib/display-escape";

/** Built from its code point, so no line of this file holds an invisible character raw. */
const RLO = String.fromCodePoint(0x202e);

let host: HTMLElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  await userEvent.unhover(document.body);
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
});

/** Renders `ui` into a 400 px host appended to the body, removed after the test. */
function render(ui: React.ReactNode): HTMLElement {
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 40px; inset-inline-start: 40px; inline-size: 400px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(ui));
  return host;
}

/** The engine's computed serialization of a colour token, read through `color` on a scratch element. */
function tokenColor(token: string): string {
  const reference = document.createElement("span");
  reference.style.color = `var(${token})`;
  document.body.append(reference);
  const color = getComputedStyle(reference).color;
  reference.remove();
  return color;
}

/** The card and its summary in `container`. */
function card(container: HTMLElement): { details: HTMLDetailsElement; summary: HTMLElement } {
  const details = container.querySelector("details");
  const summary = details?.querySelector("summary");
  if (!details || !summary) throw new Error("No tool call card rendered");
  return { details, summary };
}

/** A collapsed `run_command` result's preview pre, its card open in the 400 px host, once the fonts are in, the opening transitions (the content's 200 ms fade among them) have finished and two frames have painted it. */
async function collapsedPreview(result: string): Promise<HTMLElement> {
  const { details } = card(
    render(
      <ToolCallDisplay
        name="run_command"
        input={{ command: "cargo test" }}
        status="complete"
        result={result}
      />,
    ),
  );
  details.open = true;
  await document.fonts.ready;
  for (let frame = 0; frame < 2; frame++) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  await Promise.all(
    details.getAnimations({ subtree: true }).map((animation) => animation.finished),
  );
  for (let frame = 0; frame < 2; frame++) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  const pre = [...details.querySelectorAll("pre")][1];
  if (!pre) throw new Error("No collapsed preview rendered");
  return pre;
}

/** The preview's clip: the bottom of the box inside the pre that hides its overflow. */
function previewClip(pre: HTMLElement): number {
  const clip = pre.firstElementChild;
  if (!clip) throw new Error("The preview has no clip box");
  return clip.getBoundingClientRect().bottom;
}

/** The rect of the typed ellipsis that ends the preview's text. */
function typedEllipsis(pre: HTMLElement): DOMRect {
  const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  let last: Text | undefined;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof Text) last = node;
  }
  if (!last?.data.endsWith("…")) throw new Error("The preview does not end in a typed ellipsis");
  const range = document.createRange();
  range.setStart(last, last.length - 1);
  range.setEnd(last, last.length);
  return range.getBoundingClientRect();
}

/** A pre read back from a screenshot at device scale 1, as ink: a pixel further than antialiasing from the ground at its top left corner. */
interface Ink {
  readonly at: (x: number, y: number) => boolean;
  /** The pixels of row `y` from `from` to `to` (exclusive), as `#` for ink and `.` for ground. */
  readonly row: (y: number, from: number, to: number) => string;
  readonly width: number;
}

async function inkOf(pre: HTMLElement): Promise<Ink> {
  const image = new Image();
  image.src = `data:image/png;base64,${await page.screenshot({ element: pre, save: false })}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No 2D context");
  context.drawImage(image, 0, 0);
  const data = context.getImageData(0, 0, image.width, image.height).data;
  const channel = (x: number, y: number, c: number): number =>
    data[(y * image.width + x) * 4 + c] ?? 0;
  const at = (x: number, y: number): boolean =>
    Math.abs(channel(x, y, 0) - channel(1, 1, 0)) +
      Math.abs(channel(x, y, 1) - channel(1, 1, 1)) +
      Math.abs(channel(x, y, 2) - channel(1, 1, 2)) >
    150;
  const row = (y: number, from: number, to: number): string =>
    Array.from({ length: to - from }, (_, i) => (at(from + i, y) ? "#" : ".")).join("");
  return { at, row, width: image.width };
}

/** The 12 px IBM Plex Mono advance, 0.6 em, rounded down to whole pixels. */
const CELL = 7;

/**
 * Whether the glyph cell whose ink ends at column `right` in the line box
 * from `top` to `bottom` holds an ellipsis: ink in at most three rows, all in
 * the lower half of the line, spread over at least four columns. A letter
 * has ink above that half, and a full stop is one dot wide.
 */
function isEllipsis(ink: Ink, top: number, bottom: number, right: number): boolean {
  const rows: number[] = [];
  const columns: number[] = [];
  for (let y = top; y < bottom; y++) {
    for (let x = right - CELL + 1; x <= right; x++) {
      if (!ink.at(x, y)) continue;
      rows.push(y);
      columns.push(x);
    }
  }
  if (rows.length === 0) return false;
  const rowSpan = Math.max(...rows) - Math.min(...rows) + 1;
  const columnSpan = Math.max(...columns) - Math.min(...columns) + 1;
  return rowSpan <= 3 && Math.min(...rows) > (top + bottom) / 2 && columnSpan >= 4;
}

/** The rightmost column with ink in the line box from `top` to `bottom`. */
function lastInk(ink: Ink, top: number, bottom: number): number {
  for (let x = ink.width - 1; x >= 0; x--) {
    for (let y = top; y < bottom; y++) if (ink.at(x, y)) return x;
  }
  throw new Error("The line has no ink");
}

describe("ToolCallDisplay in a real engine", () => {
  it.each([
    ["closed", false],
    ["open", true],
  ] as const)("hovering the %s summary draws the card's border in border-3", async (_, open) => {
    const { details, summary } = card(
      render(<ToolCallDisplay name="run_command" input={{ command: "ls" }} status="complete" />),
    );
    details.open = open;
    const rest = tokenColor(open ? "--color-border-2" : "--color-border");
    const hover = tokenColor("--color-border-3");
    expect(hover).not.toBe(rest);
    await expect.poll(() => getComputedStyle(details).borderTopColor).toBe(rest);

    await userEvent.hover(summary);

    await expect.poll(() => getComputedStyle(details).borderTopColor).toBe(hover);
    await expect
      .poll(() => getComputedStyle(summary).backgroundColor)
      .toBe(tokenColor("--color-surface-2"));
  });

  it("draws an input string in one ink on both sides of a marked escape, which is dotted and has no colour of its own", () => {
    const rlo = String.fromCodePoint(0x202e);
    const { details } = card(
      render(
        <ToolCallDisplay
          name="run_command"
          input={{ command: `user${rlo} admin`, n: 42 }}
          status="complete"
        />,
      ),
    );
    details.open = true;
    const run = details.querySelector<HTMLElement>("[data-escape]");
    const before = run?.previousElementSibling;
    const after = run?.nextElementSibling;
    if (!run || !before || !after) throw new Error("No marked escape between two pieces");
    const quiet = tokenColor("--color-fg");
    const bright = tokenColor("--color-fg-bright");

    expect([before.textContent, getComputedStyle(before).color]).toEqual(['"user', quiet]);
    expect([after.textContent, getComputedStyle(after).color]).toEqual([' admin"', quiet]);
    const well = run.closest("pre");
    expect(getComputedStyle(run).color).toBe(well && getComputedStyle(well).color);
    expect(getComputedStyle(run).textDecorationStyle).toBe("dotted");
    const number = [...details.querySelectorAll("pre span")].find(
      (span) => span.textContent === "42",
    );
    expect(number && getComputedStyle(number).color).toBe(bright);
    expect(number && getComputedStyle(number).textDecorationLine).toBe("none");
  });

  it("marks at most MAX_MARKED_RUNS escapes in a full result of 50,000 invisible characters on one line, and lays it out", async () => {
    const result = `a${String.fromCodePoint(0)}`.repeat(50_000);
    const { details } = card(
      render(
        <ToolCallDisplay
          name="run_command"
          input={{ command: "cat dump" }}
          status="complete"
          result={result}
        />,
      ),
    );
    details.open = true;
    const expand = [...details.querySelectorAll("button")].find(
      (button) => button.textContent === "Show Full Result",
    );
    if (!expand) throw new Error("No Show Full Result button");

    await userEvent.click(expand);

    const pre = details.querySelector("pre:has([data-escape])");
    if (!(pre instanceof HTMLElement)) throw new Error("No full result rendered");
    expect(pre.querySelectorAll("[data-escape]")).toHaveLength(MAX_MARKED_RUNS);
    expect(pre.textContent).toBe(spellInvisibleInCode(result).text);
    expect(pre.getBoundingClientRect().height).toBeGreaterThan(0);
    // Measuring the whole line's intrinsic width took WebKit about 1 ms per
    // mark; only the pre with the long line is kept out of that measure.
    const [input, full] = [...details.querySelectorAll("pre")];
    expect(input && getComputedStyle(input).contain).toBe("none");
    expect(full && getComputedStyle(full).contain).toBe("inline-size");
  });

  it("clips a collapsed result's preview between two lines, never through one", async () => {
    const bom = String.fromCodePoint(0xfeff);
    const result = Array.from(
      { length: 40 },
      (_, i) => `${bom}test reap_${String(i).padStart(2, "0")} ... ok`,
    ).join("\n");
    const { details } = card(
      render(
        <ToolCallDisplay
          name="run_command"
          input={{ command: "cargo test" }}
          status="complete"
          result={result}
        />,
      ),
    );
    details.open = true;
    await document.fonts.ready;
    const pre = [...details.querySelectorAll("pre")][1];
    if (!pre) throw new Error("No collapsed preview rendered");

    // The lowest clip between the preview's text and its pre, at its padding box's bottom.
    let clip = Number.POSITIVE_INFINITY;
    for (const el of [pre, ...pre.querySelectorAll("*")]) {
      if (getComputedStyle(el).overflowY === "visible") continue;
      clip = Math.min(clip, el.getBoundingClientRect().top + el.clientTop + el.clientHeight);
    }
    const range = document.createRange();
    range.selectNodeContents(pre);
    const lines = [...range.getClientRects()].filter((rect) => rect.height > 0);
    const cut = lines.filter((rect) => rect.top < clip - 0.5 && rect.bottom > clip + 0.5);
    // The boxes on one line start within a pixel or two of each other; lines are 19.2 px apart.
    const tops = lines
      .filter((rect) => rect.bottom <= clip + 0.5)
      .map((rect) => rect.top)
      .toSorted((a, b) => a - b);
    const whole = tops.filter((top, i) => i === 0 || top - (tops[i - 1] ?? top) > 4);

    expect(cut).toEqual([]);
    expect(whole).toHaveLength(6);
  });

  it("ends the sixth line of a preview that runs past it in the engine's ellipsis, and draws a mark on that line whole", async () => {
    const result = Array.from(
      { length: 40 },
      (_, i) => `${RLO}line ${String(i).padStart(2, "0")} abcdef ghij`,
    ).join("\n");
    const pre = await collapsedPreview(result);
    const box = pre.getBoundingClientRect();
    const clip = previewClip(pre);
    const marks = [...pre.querySelectorAll<HTMLElement>("[data-escape]")];
    const first = marks[0]?.getBoundingClientRect();
    const sixth = marks[5]?.getBoundingClientRect();
    if (!first || !sixth) throw new Error("The preview does not mark six lines");
    // Five 19.2 px lines: the sixth starts 96 px under the first (95.94 in layout units), so its pixels sit on the same rows.
    expect(sixth.top - first.top).toBeCloseTo(96, 0);
    expect(sixth.bottom).toBeLessThanOrEqual(clip + 0.5);
    // The typed ellipsis falls on a hidden line; what ends line six is drawn by the engine.
    expect(typedEllipsis(pre).top).toBeGreaterThanOrEqual(clip - 0.5);

    const ink = await inkOf(pre);
    const top = Math.round(sixth.top - box.top);
    const bottom = Math.floor(clip - box.top);
    expect(isEllipsis(ink, top, bottom, lastInk(ink, top, bottom))).toBe(true);
    // The mark on line six, its dotted underline included, paints exactly as the one on line one.
    const from = Math.ceil(first.left - box.left) + 1;
    const to = Math.floor(first.right - box.left) - 1;
    const firstTop = Math.round(first.top - box.top);
    const markRows = (lineTop: number): string[] =>
      Array.from({ length: bottom - top }, (_, i) => ink.row(lineTop + i, from, to));
    expect(markRows(top)).toStrictEqual(markRows(firstTop));
    expect(markRows(top).some((line) => line.includes("#"))).toBe(true);
  });

  it("shows the typed ellipsis of a preview of six lines or fewer, once", async () => {
    const result = `${"w".repeat(30)}\n${"v".repeat(30)}\n${RLO}tail\n`.padEnd(600, "q");
    const pre = await collapsedPreview(result);
    const box = pre.getBoundingClientRect();
    const typed = typedEllipsis(pre);
    expect(typed.bottom).toBeLessThanOrEqual(previewClip(pre) + 0.5);
    expect(pre.textContent?.split("…")).toHaveLength(2);

    const ink = await inkOf(pre);
    const top = Math.round(typed.top - box.top);
    const bottom = Math.floor(typed.bottom - box.top);
    const right = lastInk(ink, top, bottom);
    expect(right).toBeLessThanOrEqual(Math.ceil(typed.right - box.left));
    expect(isEllipsis(ink, top, bottom, right)).toBe(true);
    expect(isEllipsis(ink, top, bottom, right - CELL)).toBe(false);
  });

  it.each([
    [1_000, "none"],
    [1_001, "inline-size"],
  ])("gives a result whose longest line is %i characters contain: %s", async (length, contain) => {
    const { details } = card(
      render(
        <ToolCallDisplay
          name="run_command"
          input={{ command: "cat dump" }}
          status="complete"
          result={["ok", "x".repeat(length), "ok"].join("\n")}
        />,
      ),
    );
    details.open = true;
    const expand = [...details.querySelectorAll("button")].find(
      (button) => button.textContent === "Show Full Result",
    );
    if (!expand) throw new Error("No Show Full Result button");

    await userEvent.click(expand);

    const [input, full] = [...details.querySelectorAll("pre")];
    expect(input && getComputedStyle(input).contain).toBe("none");
    expect(full && getComputedStyle(full).contain).toBe(contain);
  });
});
