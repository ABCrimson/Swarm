// A chat reply's marked escapes in real Chromium and WebKit
// (vitest.config.ts, project `browser`), with the app's stylesheets from
// `#test/browser-styles`: in a code block a number token beside a run keeps
// its own colour and no underline, a string stays lime on both sides of a
// run, and a selection over the block holds the spelled characters, never the
// invisible one; a run in prose is drawn in the mono face at the prose's size
// without growing its line, on one line, on a line that wraps and alone on
// its line, and a run in a code block or inline code keeps the face and size
// its code has and grows no line either.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AIMessageStream } from "#components/ai/AIMessageStream";

/** Text built from code points, so no line of this file holds an invisible character raw. */
const RLO = String.fromCodePoint(0x202e);
/** The six characters that spell U+202E, its backslash built from a code point too. */
const SPELLED_RLO = `${String.fromCodePoint(0x5c)}u202E`;
/** A Markdown code fence. */
const FENCE = "`".repeat(3);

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

/** The family the mono token computes to in this engine, read through `font-mono` on a scratch element. */
function monoFamily(): string {
  const reference = document.createElement("span");
  reference.className = "font-mono";
  document.body.append(reference);
  const family = getComputedStyle(reference).fontFamily;
  reference.remove();
  return family;
}

/** Loads the prose and mono faces, so a line is measured in them and not in a fallback. */
async function loadFaces(): Promise<void> {
  await document.fonts.load('13px "Hanken Grotesk Variable"', "Prose");
  await document.fonts.load('13px "IBM Plex Mono"', "u202E");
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
    expect(getComputedStyle(stringRun).color).toBe(getComputedStyle(code).color);

    const range = document.createRange();
    range.selectNodeContents(code);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    // Chromium leaves the block's last newline out of the selection's text; WebKit keeps it.
    expect(getSelection()?.toString().replace(/\n$/, "")).toBe(
      `const n = 42${SPELLED_RLO};\nconst s = "x${SPELLED_RLO}y";`,
    );
  });

  it("draws a mark in prose in the mono face of a code block's mark, at the prose's size, without growing the line", async () => {
    await loadFaces();
    const container = render(
      <>
        <AIMessageStream content={`Prose ${RLO} here`} isStreaming={false} />
        <AIMessageStream content="Prose here" isStreaming={false} />
        <AIMessageStream content={`${FENCE}\ncode ${RLO}\n${FENCE}`} isStreaming={false} />
      </>,
    );
    const [marked, plain, block] = [...container.children];
    const proseMark = marked?.querySelector<HTMLElement>("[data-escape]");
    const blockMark = block?.querySelector<HTMLElement>("pre [data-escape]");
    const prose = proseMark?.parentElement;
    if (!marked || !plain || !proseMark || !blockMark || !prose) {
      throw new Error("The replies do not hold a marked run in prose and in a code block");
    }
    const mark = getComputedStyle(proseMark);

    expect(getComputedStyle(prose).fontFamily).not.toBe(monoFamily());
    expect(mark.fontFamily).toBe(monoFamily());
    expect(mark.fontFamily).toBe(getComputedStyle(blockMark).fontFamily);
    expect(mark.fontFeatureSettings).toBe(getComputedStyle(blockMark).fontFeatureSettings);
    expect(mark.fontSize).toBe(getComputedStyle(prose).fontSize);
    // One 13 px line at leading 1.7 inside the py-3 and the border: 48.09 px
    // in both engines, with the mark and without.
    expect(marked.getBoundingClientRect().height).toBe(plain.getBoundingClientRect().height);
  });

  it.each([
    // About 17 words fit a line, so the mark is inside the second of three
    // lines and the last is half full: the mark's own width adds no line.
    [
      "on a line that wraps",
      (run: string) => `${"word ".repeat(25)}${run}${" word".repeat(16)}`,
      3,
    ],
    ["alone on its line", (run: string) => run, 1],
  ] as const)("grows no line of prose with a mark %s", async (_, prose, lines) => {
    await loadFaces();
    const container = render(
      <>
        <AIMessageStream content={prose(RLO)} isStreaming={false} />
        <AIMessageStream content={prose("abcdef")} isStreaming={false} />
      </>,
    );
    const [marked, plain] = [...container.children];
    if (!marked?.querySelector("[data-escape]") || !plain) throw new Error("No marked prose");

    // 13 px lines at leading 1.7 inside the 24 px of py-3 and the 2 px of border.
    expect(plain.getBoundingClientRect().height).toBeCloseTo(26 + lines * 22.1, 0);
    expect(marked.getBoundingClientRect().height).toBe(plain.getBoundingClientRect().height);
  });

  it.each([
    ["a code block", `${FENCE}\ncode ${RLO}\n${FENCE}`, `${FENCE}\ncode x\n${FENCE}`, "pre"],
    ["inline code", `\`inline ${RLO}\``, "`inline x`", "code"],
  ] as const)(
    "leaves a mark in %s in the face and size its code already has, without growing the line",
    async (_, withMark, without, surface) => {
      await loadFaces();
      const container = render(
        <>
          <AIMessageStream content={withMark} isStreaming={false} />
          <AIMessageStream content={without} isStreaming={false} />
        </>,
      );
      const [marked, plain] = [...container.children];
      const run = marked?.querySelector<HTMLElement>("[data-escape]");
      const code = run?.closest(surface);
      if (!marked || !plain || !run || !code) throw new Error(`No marked run in ${surface}`);
      const mark = getComputedStyle(run);

      expect([mark.fontFamily, mark.fontSize, mark.fontFeatureSettings]).toStrictEqual([
        getComputedStyle(code).fontFamily,
        getComputedStyle(code).fontSize,
        getComputedStyle(code).fontFeatureSettings,
      ]);
      expect(mark.fontFamily).toBe(monoFamily());
      expect(marked.getBoundingClientRect().height).toBe(plain.getBoundingClientRect().height);
    },
  );
});
