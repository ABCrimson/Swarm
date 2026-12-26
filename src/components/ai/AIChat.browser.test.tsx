// The real AIChat in Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's stylesheets from `#test/browser-styles`, in a
// 900 px column. The assistant bubble shrinks to fit its content, so an
// opened tool call card is as wide as its longest line up to the bubble's
// 85 % cap, which jsdom cannot lay out. A message row is `content-visibility:
// auto`, so its card is opened, as a user opens it, only once the engine has
// found the row on screen and rendered it. In a 480 px column the empty
// message box stays one row high beside New Chat and Send, its placeholder
// cut on one line with an ellipsis. A marked escape in thinking text is drawn
// in the mono face at the thinking's size, and the line holding it is as tall
// as one without, also when it wraps or holds the mark alone.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AIChat } from "#components/ai/AIChat";
import { hasCapability } from "#lib/tauri";
import { EMPTY_THREAD, useMessageHistoryStore } from "#store/message-history";

vi.mock(import("#lib/tauri"), { spy: true });

const W = "11111111-2222-4333-8444-555555555556";

/** Built from its code point, so no line of this file holds an invisible character raw. */
const RLO = String.fromCodePoint(0x202e);

let root: Root | undefined;
let host: HTMLElement | undefined;

beforeEach(() => {
  // The desktop build: the webview chat is only offered there.
  vi.mocked(hasCapability).mockReturnValue(true);
});

afterEach(() => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
  useMessageHistoryStore.setState({ threads: new Map() });
});

/**
 * Renders the real AIChat in a fixed 900 by 700 px column, its thread one
 * assistant reply holding one `run_command` call that returned `result`, and
 * returns that call's card, opened once its row is rendered. Chromium renders
 * an on-screen `content-visibility: auto` row at its first layout; WebKit
 * skips it until its next rendering update, and a layout forced before then
 * lays the card out in the row's 112 px intrinsic size, a bubble 120 px wide,
 * which no frame ever paints: the first update's ResizeObserver already sees
 * the bubble at its cap. With a 50,000-character result that forced layout
 * took 0.33 to 0.43 s in WebKit on Linux at 4 CPUs and 1.8 s at a quarter of
 * one, and in PR 96's End-to-End job it outlasted the poll's 1 s, so the
 * poll's one read was the 120 px bubble.
 */
async function openedCard(result: string): Promise<HTMLDetailsElement> {
  useMessageHistoryStore.setState({
    threads: new Map([
      [
        W,
        {
          ...EMPTY_THREAD,
          messages: [
            {
              id: "77777777-8888-4999-8aaa-bbbbbbbbbbbd",
              role: "assistant",
              content: "",
              toolCalls: [
                { id: "call-1", name: "run_command", input: { command: "make" }, result },
              ],
              timestamp: "2026-12-02T09:30:00.000Z",
            },
          ],
        },
      ],
    ]),
  });
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 900px; block-size: 700px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<AIChat workerId={W} />));
  const details = host.querySelector("details");
  if (!details) throw new Error("No tool call card rendered");
  await expect.poll(() => details.checkVisibility({ contentVisibilityAuto: true })).toBe(true);
  details.open = true;
  return details;
}

/** The inline size the assistant bubble's `max-w-[85%]` allows in the transcript column around `bubble`. */
function bubbleCap(bubble: HTMLElement): number {
  const column = bubble.parentElement;
  if (!column) throw new Error("The bubble has no column");
  const style = getComputedStyle(column);
  const content =
    column.clientWidth -
    Number.parseFloat(style.paddingLeft) -
    Number.parseFloat(style.paddingRight);
  return content * 0.85;
}

/** Renders the real AIChat in a fixed 480 by 400 px column, its thread one finished exchange, with a turn running when `running`, and returns the message box once the fonts are in. */
async function messageBox(running: boolean): Promise<HTMLTextAreaElement> {
  useMessageHistoryStore.setState({
    threads: new Map([
      [
        W,
        {
          ...EMPTY_THREAD,
          messages: [
            {
              id: "77777777-8888-4999-8aaa-bbbbbbbbbbbe",
              role: "assistant",
              content: "Done.",
              timestamp: "2026-12-02T09:30:00.000Z",
            },
          ],
          live: running
            ? { itemId: "item-1", phase: "streaming", text: "", thinking: "", toolCalls: [] }
            : null,
        },
      ],
    ]),
  });
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 480px; block-size: 400px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<AIChat workerId={W} />));
  await document.fonts.ready;
  const box = host.querySelector("textarea");
  if (!box) throw new Error("No message box rendered");
  return box;
}

/** Renders the real AIChat in a fixed 900 by 700 px column, its thread one assistant reply per entry of `thoughts` holding only that thinking, opens every Thinking disclosure and returns the thinking text blocks in order. */
function thinkingBlocks(thoughts: readonly string[]): [HTMLElement, HTMLElement] {
  useMessageHistoryStore.setState({
    threads: new Map([
      [
        W,
        {
          ...EMPTY_THREAD,
          messages: thoughts.map((thinking, index) => ({
            id: `77777777-8888-4999-8aaa-bbbbbbbbbbc${index}`,
            role: "assistant" as const,
            content: "",
            thinking,
            timestamp: "2026-12-02T09:30:00.000Z",
          })),
        },
      ],
    ]),
  });
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 900px; block-size: 700px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<AIChat workerId={W} />));
  for (const details of host.querySelectorAll("details")) details.open = true;
  const [first, second] = host.querySelectorAll<HTMLElement>("details > div");
  if (!first || !second) throw new Error("No two thinking blocks rendered");
  return [first, second];
}

describe("AIChat in a real engine", () => {
  it.each([
    ["New Chat and Send", false, ["New Chat", "Send"]],
    ["Stop", true, ["Stop"]],
  ] as const)(
    "keeps the empty message box one row high in a 480 px column beside %s",
    async (_, running, buttons) => {
      const box = await messageBox(running);
      const form = box.form;

      expect([...(form?.querySelectorAll("button") ?? [])].map((b) => b.textContent)).toEqual(
        buttons,
      );
      // One 13 px line at leading 1.5 with its py-2.5 and border is under min-h-10.5.
      expect(box.getBoundingClientRect().height).toBe(42);
      // The placeholder neither grows the box nor overflows it into a scrollbar,
      // and its cut end draws an ellipsis.
      expect(box.scrollHeight).toBeLessThanOrEqual(box.clientHeight);
      expect(getComputedStyle(box, "::placeholder").textOverflow).toBe("ellipsis");
    },
  );

  it("opens a tool call card as wide as its result's 66-character line", async () => {
    const details = await openedCard(
      "error: the quick brown fox jumps over the lazy dog, again and again",
    );
    const pres = [...details.querySelectorAll("pre")];

    expect(pres).toHaveLength(2);
    // About 470 px in Chromium and 510 px in WebKit at 12 px JetBrains Mono;
    // a card sized by its summary alone is about 150 px.
    await expect.poll(() => pres[1]?.getBoundingClientRect().width).toBeGreaterThan(400);
  });

  it("opens a tool call card holding a line too long to measure at the bubble's cap", async () => {
    const details = await openedCard(`a${String.fromCodePoint(0)}`.repeat(50_000));
    const expand = [...details.querySelectorAll("button")].find(
      (button) => button.textContent === "Show Full Result",
    );
    if (!expand) throw new Error("No Show Full Result button");
    flushSync(() => expand.click());
    const bubble = details.parentElement;
    if (!bubble) throw new Error("The card has no bubble");

    // Read together: the long result scrolls the column, whose scrollbar
    // narrows it.
    await expect
      .poll(() => bubble.getBoundingClientRect().width - bubbleCap(bubble))
      .toBeCloseTo(0, 0);
  });

  it("draws a mark in thinking text in the mono face, at the thinking's size, without growing the line", async () => {
    await document.fonts.load('italic 12px "DM Sans Variable"', "Think");
    await document.fonts.load('12px "JetBrains Mono Variable"', "u202E");
    const [marked, plain] = thinkingBlocks([`Think ${RLO} hard`, "Think hard"]);
    const run = marked.querySelector<HTMLElement>("[data-escape]");
    if (!run) throw new Error("No marked run in the thinking text");
    const mark = getComputedStyle(run);
    const reference = document.createElement("span");
    reference.className = "font-mono";
    document.body.append(reference);
    const mono = getComputedStyle(reference);

    expect(getComputedStyle(marked).fontFamily).not.toBe(mono.fontFamily);
    expect([mark.fontFamily, mark.fontFeatureSettings]).toStrictEqual([
      mono.fontFamily,
      mono.fontFeatureSettings,
    ]);
    reference.remove();
    expect(mark.fontSize).toBe(getComputedStyle(marked).fontSize);
    // One 12 px line at leading 1.5: 18 px in both engines, with the mark and without.
    await expect.poll(() => plain.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(marked.getBoundingClientRect().height).toBe(plain.getBoundingClientRect().height);
  });

  it.each([
    // About 23 words fit a line, so the mark is inside the second of three
    // lines and the last has room: the mark's own width adds no line.
    [
      "on a line that wraps",
      (run: string) => `${"word ".repeat(35)}${run}${" word".repeat(26)}`,
      3,
    ],
    ["alone on its line", (run: string) => run, 1],
  ] as const)("grows no line of thinking text with a mark %s", async (_, thinking, lines) => {
    await document.fonts.load('italic 12px "DM Sans Variable"', "word");
    await document.fonts.load('12px "JetBrains Mono Variable"', "u202E");
    const [marked, plain] = thinkingBlocks([thinking(RLO), thinking("abcdef")]);
    if (!marked.querySelector("[data-escape]")) throw new Error("No marked run in the thinking");

    // 12 px lines at leading 1.5.
    await expect.poll(() => plain.getBoundingClientRect().height).toBe(lines * 18);
    expect(marked.getBoundingClientRect().height).toBe(plain.getBoundingClientRect().height);
  });
});
