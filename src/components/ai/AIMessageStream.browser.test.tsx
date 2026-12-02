// A chat code block's marked escapes in real Chromium and WebKit
// (vitest.config.ts, project `browser`), with the app's stylesheets from
// `#test/browser-styles`: a number token beside a run keeps its own colour
// and no underline, a string stays lime on both sides of a run, and a
// selection over the block holds the spelled characters, never the invisible
// one.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AIMessageStream } from "#components/ai/AIMessageStream";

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

/** Renders `ui` into a 600 px host appended to the body, removed after the test. */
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

describe("AIMessageStream code in a real engine", () => {
  it("keeps a number's and a string's colours beside a marked escape, and selects as the spelled text", () => {
    const container = render(
      <AIMessageStream
        content={`\`\`\`ts\nconst n = 42${RLO};\nconst s = "x${RLO}y";\n\`\`\``}
        isStreaming={false}
      />,
    );
    const code = container.querySelector("pre code");
    const [numberRun, stringRun] =
      container.querySelectorAll<HTMLElement>("pre code [data-escape]");
    const number = numberRun?.previousElementSibling;
    const stringBefore = stringRun?.previousElementSibling;
    const stringAfter = stringRun?.nextElementSibling;
    if (!code || !numberRun || !stringRun || !number || !stringBefore || !stringAfter) {
      throw new Error("The code block does not hold two marked runs between tokens");
    }
    const amber = tokenColor("--color-amber");
    const lime = tokenColor("--color-lime");

    expect([number.textContent, getComputedStyle(number).color]).toEqual(["42", amber]);
    expect(getComputedStyle(number).textDecorationLine).toBe("none");
    expect(getComputedStyle(numberRun).textDecorationStyle).toBe("dotted");
    expect([stringBefore.textContent, getComputedStyle(stringBefore).color]).toEqual(['"x', lime]);
    expect([stringAfter.textContent, getComputedStyle(stringAfter).color]).toEqual(['y"', lime]);
    expect(getComputedStyle(stringRun).color).toBe(amber);

    const range = document.createRange();
    range.selectNodeContents(code);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    // Chromium leaves the block's last newline out of the selection's text; WebKit keeps it.
    expect(getSelection()?.toString().replace(/\n$/, "")).toBe(
      `const n = 42${SPELLED_RLO};\nconst s = "x${SPELLED_RLO}y";`,
    );
  });
});
