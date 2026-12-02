// The tool call card in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's stylesheets from `#test/browser-styles`: the
// hover state of the summary reaches the card's border (`:has()` on the
// details element), a marked escape in the input keeps the string's
// computed colour on both sides of it, which jsdom cannot compute, and a full
// result dense in invisible characters marks no more than `MAX_MARKED_RUNS`
// of them, which WebKit's layout of one long line depends on, and a pre with
// a line longer than 1,000 characters computes `contain: inline-size`, so no
// container measures that line's intrinsic width, while a shorter one does not,
// and a collapsed result's preview is clipped between two lines, not through one.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { ToolCallDisplay } from "#components/ai/ToolCallDisplay";
import { MAX_MARKED_RUNS } from "#components/ui/CodeText";
import { spellInvisibleInCode } from "#lib/display-escape";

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

  it("draws an input string lime on both sides of a marked escape, which is amber and dotted", () => {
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
    const lime = tokenColor("--color-lime");
    const amber = tokenColor("--color-amber");

    expect([before.textContent, getComputedStyle(before).color]).toEqual(['"user', lime]);
    expect([after.textContent, getComputedStyle(after).color]).toEqual([' admin"', lime]);
    expect(getComputedStyle(run).color).toBe(amber);
    expect(getComputedStyle(run).textDecorationStyle).toBe("dotted");
    const number = [...details.querySelectorAll("pre span")].find(
      (span) => span.textContent === "42",
    );
    expect(number && getComputedStyle(number).color).toBe(amber);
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
