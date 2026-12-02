// CodeText's marked escapes in real Chromium and WebKit (vitest.config.ts,
// project `browser`), with the app's stylesheets from `#test/browser-styles`:
// the computed decoration of a run (amber text, a 1 px dotted amber underline
// 3 px below), a run that takes exactly the cells of its spelling, and what a
// selection over marked text holds (the spelled characters, never the
// invisible one).

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CodeText, paintSpelled } from "#components/ui/CodeText";
import { spellInvisibleInCode } from "#lib/display-escape";

/** Text built from code points, so no line of this file holds an invisible character raw. */
const RLO = String.fromCodePoint(0x202e);
/** The six characters that spell U+202E, its backslash built from a code point too. */
const SPELLED_RLO = `${String.fromCodePoint(0x5c)}u202E`;

let host: HTMLElement | undefined;
let root: Root | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
  getSelection()?.removeAllRanges();
});

/** Renders `ui` into a fixed-size host appended to the body, removed after the test. */
function render(ui: React.ReactNode): HTMLElement {
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 600px";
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

/** The one marked run in `container`. */
function escapeSpan(container: HTMLElement): HTMLElement {
  const span = container.querySelector<HTMLElement>("[data-escape]");
  if (span === null) throw new Error("No [data-escape] span rendered");
  return span;
}

/** The text a selection over all of `node` holds. */
function selectedText(node: Node): string {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  return selection?.toString() ?? "";
}

describe("CodeText in a real engine", () => {
  it("draws a run in amber with a 1px dotted amber underline 3px below, on one line", () => {
    const container = render(
      <pre className="font-mono text-fg">
        <CodeText text={spellInvisibleInCode(`user${RLO} admin`)} />
      </pre>,
    );
    const style = getComputedStyle(escapeSpan(container));
    const amber = tokenColor("--color-amber");

    expect(amber).not.toBe(tokenColor("--color-fg"));
    expect(style.color).toBe(amber);
    expect(style.textDecorationLine).toBe("underline");
    expect(style.textDecorationStyle).toBe("dotted");
    expect(style.textDecorationColor).toBe(amber);
    expect(style.textDecorationThickness).toBe("1px");
    expect(style.textUnderlineOffset).toBe("3px");
    expect(style.getPropertyValue("text-wrap-mode")).toBe("nowrap");
  });

  it("takes exactly the cells of its spelling: no padding, margin or border", async () => {
    await document.fonts.load('16px "JetBrains Mono Variable"', "u202E");
    const container = render(
      <pre className="font-mono text-md">
        <CodeText text={spellInvisibleInCode(RLO)} />
        {"\n"}
        <span data-probe="">abcdef</span>
      </pre>,
    );
    const span = escapeSpan(container);
    const probe = container.querySelector("[data-probe]");
    const style = getComputedStyle(span);

    expect([style.paddingInline, style.marginInline, style.borderInlineWidth]).toStrictEqual([
      "0px",
      "0px",
      "0px",
    ]);
    expect(span.getBoundingClientRect().width).toBeCloseTo(
      probe?.getBoundingClientRect().width ?? 0,
      2,
    );
  });

  it("selects as the spelled text, never the invisible character", () => {
    const spelled = spellInvisibleInCode(`user${RLO} admin`);
    const container = render(
      <pre className="font-mono">
        <CodeText text={spelled} />
      </pre>,
    );

    expect(selectedText(container)).toBe(`user${SPELLED_RLO} admin`);
    expect(selectedText(escapeSpan(container))).toBe(SPELLED_RLO);
  });

  it("selects a painted line as its spelled text, the tokens around the run included", () => {
    const spelled = spellInvisibleInCode(`"a${RLO}b": 42`);
    const container = render(
      <pre className="font-mono">
        {paintSpelled(spelled, [
          { value: `"a${SPELLED_RLO}b"`, className: "text-lime" },
          { value: ": " },
          { value: "42", className: "text-amber" },
        ])}
      </pre>,
    );

    expect(selectedText(container)).toBe(`"a${SPELLED_RLO}b": 42`);
    expect(getComputedStyle(escapeSpan(container)).textDecorationStyle).toBe("dotted");
  });
});
