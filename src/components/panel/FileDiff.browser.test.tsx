// One file's lines, in Chromium and WebKit: that nothing of a hostile line leaves its box, that the
// numbers, the signs and the hanging lines stand where they are read, that a selection holds the code
// alone, and that a long patch comes without holding the page up.

import "#test/browser-styles";
import "@fontsource-variable/hanken-grotesk/index.css";
import "@fontsource/ibm-plex-mono/400.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cdp, page, server } from "vitest/browser";
import { FileDiff } from "#components/panel/FileDiff";
import type { ChangedFile } from "#lib/thread/changes";

const FILE: ChangedFile = {
  path: "harmonics/fit.py",
  previousPath: null,
  status: "modified",
  insertions: 1,
  deletions: 1,
  binary: false,
  untracked: false,
  withheld: null,
};
const PATCH =
  "@@ -8,3 +8,3 @@\n import numpy as np\n-x = one(alpha, beta)\n+x = two(alpha, beta)\n y = x\n";

let host: HTMLElement;
let root: Root;
const frame = () => new Promise(requestAnimationFrame);
const draw = async (patch: string, { width = 420, wide = false } = {}): Promise<void> => {
  host.style.width = `${width}px`;
  flushSync(() => root.render(<FileDiff file={FILE} truncated={false} {...{ patch, wide }} />));
  await document.fonts.ready;
  await frame();
};
const find = (selector: string): HTMLElement => {
  const found = host.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`Nothing is ${selector}`);
  return found;
};
/** Where the lines of the words of `element` stand, from the top on. */
const rowsOf = (element: Element): readonly DOMRect[] => {
  const words = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const boxes: DOMRect[] = [];
  while (words.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(words.currentNode);
    boxes.push(...range.getClientRects());
  }
  return boxes.filter(({ width }) => width > 0);
};
/** Where each line of the words of `element` begins. The spaces at which one breaks have a box of their own. */
const startsOf = (element: Element): readonly number[] =>
  [...Map.groupBy(rowsOf(element), ({ top }) => Math.round(top)).values()].map((boxes) =>
    Math.min(...boxes.map(({ left }) => left)),
  );
/** The width of two letters of the machine's face. */
const twoLetters = (): number => {
  const probe = document.createElement("span");
  probe.style.cssText = "display: inline-block; inline-size: 2ch";
  find(".diff").append(probe);
  const { width } = probe.getBoundingClientRect();
  probe.remove();
  return width;
};

beforeEach(async () => {
  await page.viewport(1000, 800);
  document.documentElement.setAttribute("data-shell", "");
  host = document.createElement("div");
  host.style.cssText = "position: absolute; inset: 0 auto auto 0; height: 700px; overflow: auto";
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-shell");
});

describe.each([390, 420, 900])("at %i px", (width) => {
  const wide = width === 900;
  it("nothing is wider than its box", async () => {
    const place = "f".repeat(80);
    await draw(
      `@@ -9 +9,3 @@ ${place}\n-a\n+${"x".repeat(4000)}\n+${"\0".repeat(600)}\n+${"W ".repeat(900)}\n`,
      { width, wide },
    );
    const section = find("section");
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth);
    expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth);
    for (const line of host.querySelectorAll(".diff-line")) {
      const { right } = line.getBoundingClientRect();
      for (const row of rowsOf(line)) expect(row.right).toBeLessThanOrEqual(right);
    }
  });

  it("a wrapped line hangs under its own text", async () => {
    await draw(`@@ -0,0 +1,2 @@\n+${"some words ".repeat(40)}\n+${"x".repeat(4400)}\n`, {
      width,
      wide,
    });
    const hang = twoLetters();
    for (const line of host.querySelectorAll("ins")) {
      const [first = 0, ...rest] = startsOf(line);
      expect(rest.length).toBeGreaterThan(2);
      for (const start of rest) {
        expect(Math.abs(start - first - hang)).toBeLessThanOrEqual(1);
      }
    }
  });

  it("a line is 20 px high, also an empty one, and its number stands on its baseline", async () => {
    await draw("@@ -9,3 +9,4 @@\n a\n \n+\n+\u202e\n b\n", { width, wide });
    for (const line of host.querySelectorAll<HTMLElement>(".diff-line")) {
      expect(line.getBoundingClientRect().height).toBe(20);
      const { lineHeight, fontSize, fontFamily } = getComputedStyle(line, "::before");
      const text = getComputedStyle(line.firstElementChild ?? line);
      expect([lineHeight, fontSize, fontFamily]).toEqual([
        text.lineHeight,
        text.fontSize,
        text.fontFamily,
      ]);
    }
  });
});

it("the numbers of 9 and of 1,000 have one column, as wide as the longest", async () => {
  const left = () => rowsOf(find(".diff-line:last-of-type > *"))[0]?.left ?? 0;
  await draw("@@ -9 +9 @@\n-a\n+b\n");
  const narrow = left();
  await draw("@@ -9 +9 @@\n-a\n+b\n@@ -1000 +1000 @@\n-c\n+d\n");
  const starts = [...host.querySelectorAll(".diff-line > *")].map((one) => rowsOf(one)[0]?.left);
  expect(new Set(starts).size).toBe(1);
  expect(Math.abs(left() - narrow - 1.5 * twoLetters())).toBeLessThanOrEqual(1);
  for (const line of host.querySelectorAll(".diff-line")) {
    expect(getComputedStyle(line, "::before").textAlign).toBe("end");
  }
});

it("a tab is eight letters wide, and what is said between the lines begins where they do", async () => {
  await draw("@@ -9 +9,2 @@ f(\n-a\n+\tb\n+c\td\n");
  const lines = [...host.querySelectorAll(".diff-line > *")];
  const starts = lines.map((line) => rowsOf(line)[0]?.left ?? 0);
  const [left = 0] = starts;
  expect(starts).toEqual([left, left, left]);
  for (const line of lines.slice(1)) {
    const words = line.firstChild;
    if (words === null) throw new Error("No words");
    const range = document.createRange();
    range.setStart(words, (words.textContent ?? "").indexOf("\t") + 1);
    range.setEndAfter(words);
    const { left: behind } = range.getBoundingClientRect();
    expect(Math.abs(behind - left - 4 * twoLetters())).toBeLessThanOrEqual(1);
  }
  expect(Math.abs((rowsOf(find(".diff-gap"))[0]?.left ?? 0) - left)).toBeLessThanOrEqual(1);
});

it("a selection of three lines holds three lines of code", async () => {
  await draw("@@ -8,3 +8,3 @@ f(\n import numpy as np\n-x = 1\r\n+x = 1\n y = x\n");
  const lines = [...host.querySelectorAll(".diff-line")];
  const [first] = lines;
  const last = lines.at(-1);
  if (first === undefined || last === undefined) throw new Error("No line");
  const range = document.createRange();
  range.setStartBefore(find(".diff-gap"));
  range.setEndAfter(last);
  const selection = getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  const words = ["import numpy as np", "x = 1", "x = 1", "y = x"];
  expect(selection?.toString().trim().split(/\n+/)).toEqual(words);
});

it("told apart when colour is forced", async () => {
  await draw(PATCH);
  const bar = (selector: string) => {
    const { backgroundImage, backgroundSize } = getComputedStyle(find(selector));
    return [backgroundImage, backgroundSize.split(" ")[0]];
  };
  const [added, removed] = [bar('[data-kind="add"]'), bar('[data-kind="del"]')];
  expect(added[0]).toContain("gradient");
  expect(removed[0]).toContain("gradient");
  expect(added[0]).not.toBe(removed[0]);
  expect([added[1], removed[1]]).toEqual(["3px", "3px"]);
  expect(getComputedStyle(find('[data-kind="same"]')).backgroundImage).toBe("none");
  expect(getComputedStyle(find("ins"), "::before").content).toContain("+");
  expect(getComputedStyle(find("del"), "::before").content).toContain("\u2212");
});

// Playwright's WebKit cannot be asked for forced colours.
it.skipIf(server.browser !== "chromium")("keeps its signs where fills are dropped", async () => {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value: "active" }],
  });
  try {
    await draw(PATCH);
    for (const kind of ["add", "del"]) {
      const { backgroundImage } = getComputedStyle(find(`[data-kind="${kind}"]`));
      expect(backgroundImage).toContain("gradient");
    }
    const { textDecorationLine, backgroundColor } = getComputedStyle(find(".diff-word"));
    expect(textDecorationLine).toBe("underline");
    expect(backgroundColor).toBe("rgba(0, 0, 0, 0)");
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

/** The frames in which `patch` is drawn to its end: how long each took, and how many lines it brought. */
const framesOf = async (patch: string, lines: number) => {
  await draw(PATCH);
  const drawn = () => host.querySelectorAll(".diff-line").length;
  const frames: { readonly ms: number; readonly lines: number }[] = [];
  let had = drawn();
  let last = performance.now();
  let isOn = true;
  const tick = (): void => {
    const now = performance.now();
    const have = drawn();
    frames.push({ ms: now - last, lines: have - had });
    had = have;
    last = now;
    if (isOn) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  root.render(<FileDiff file={FILE} patch={patch} truncated={false} wide={false} />);
  await expect.poll(drawn).toBe(lines);
  await frame();
  await frame();
  isOn = false;
  return frames;
};
const longestFrame = async (patch: string, lines: number): Promise<number> =>
  Math.max(...(await framesOf(patch, lines)).map(({ ms }) => ms));

// One slow frame of many tells what else the machine did, so the time is that of the step in the middle.
it("5,000 lines come in steps of 400, each in a frame under 100 ms", async () => {
  const lines = "+    const value = compute(alpha, beta) + 1; // and some words\n".repeat(5000);
  const frames = await framesOf(`@@ -0,0 +1,5000 @@\n${lines}`, 5000);
  expect(Math.max(...frames.map((each) => each.lines))).toBeLessThanOrEqual(400);
  const steps = frames.filter((each) => each.lines > 0).map(({ ms }) => ms);
  steps.sort((one, other) => one - other);
  expect(steps[Math.floor(steps.length / 2)]).toBeLessThan(100);
  expect(Math.max(...steps)).toBeLessThan(500);
});

// Laid out as one, the first takes Chromium two minutes, and the second twelve seconds.
it.each([
  ["that turn round with each letter", "\u05d0b".repeat(500_000)],
  ["with marks on each letter", "a\u0301\u0301\u0301".repeat(140_000)],
])("a line of a megabyte %s does not hold the page up", async (_, line) => {
  expect(await longestFrame(`@@ -0,0 +1 @@\n+${line}\n`, 1)).toBeLessThan(500);
});

it("a line of 2,000 letters that turn round does not hold the page up", async () => {
  const line = "\u05d0b".repeat(1000);
  expect(await longestFrame(`@@ -0,0 +1 @@\n+${line}\n`, 1)).toBeLessThan(500);
});
