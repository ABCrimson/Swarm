// What a fold does to the lines around it, in Chromium and WebKit: the
// transcript is `column-reverse`, so without help a fold grows upward and
// takes its own line away from under the pointer. And what stands beside a
// turn, which must move none of its lines.

import "#test/browser-styles";
import "#styles/shell.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { Markdown } from "#components/thread/Markdown";
import { ThreadHeader } from "#components/thread/ThreadHeader";
import { Turn } from "#components/thread/Turn";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { THREADS, threadRecording } from "#test/threads-fixture";

const turns = turnsOf(threadRecording(), THREADS.harmonics.id, null);
const row: ThreadRow = {
  id: THREADS.harmonics.id,
  title: "Harmonics",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family: "idle",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: null,
  branch: null,
  baseCommit: null,
  provider: "claude_code",
  model: "claude-opus-5-6",
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};
let host: HTMLElement;
let root: Root;

beforeEach(async () => {
  document.documentElement.setAttribute("data-shell", "");
  host = document.createElement("div");
  host.className = "tile";
  host.style.cssText = "position: fixed; inset: 0; inline-size: 900px; block-size: 420px";
  document.body.append(host);
  root = createRoot(host);
  flushSync(() =>
    root.render(
      <div className="scroller" role="log" aria-label="Transcript">
        <div className="sheet">
          {turns.map((turn) => (
            <Turn
              key={turn.id}
              turn={turn}
              status={null}
              root={null}
              day={null}
              beside={false}
              partial={false}
            />
          ))}
        </div>
      </div>,
    ),
  );
  await document.fonts.ready;
});
afterEach(() => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-shell");
});

it("holds the fold's own line within 1.5 px while it opens and while it closes", async () => {
  const log = page.getByRole("log").element();
  expect(log.scrollHeight).toBeGreaterThan(log.clientHeight + 200);
  const fold = [...log.querySelectorAll<HTMLElement>(".fold[aria-expanded]")].at(-1);
  if (fold === undefined) throw new Error("No fold");
  for (const open of ["true", "false"]) {
    const { top } = fold.getBoundingClientRect();
    fold.click();
    await expect.poll(() => fold.getAttribute("aria-expanded")).toBe(open);
    // Every frame of the 160 ms, and a few after it.
    for (let frame = 0; frame < 20; frame++) {
      await new Promise(requestAnimationFrame);
      expect(Math.abs(fold.getBoundingClientRect().top - top)).toBeLessThanOrEqual(1.5);
    }
  }
});

it("keeps every line of text on a whole pixel", () => {
  const log = page.getByRole("log").element();
  for (const element of log.querySelectorAll(".prompt, .fold, .md p, .at")) {
    const { lineHeight } = getComputedStyle(element);
    expect(Number.parseFloat(lineHeight) % 1).toBe(0);
  }
});

it("says the day beside the column from 1,120 px on, under the request before, and never cuts it", () => {
  const [turn] = turns;
  if (turn === undefined) throw new Error("No turn");
  const at = (width: number, day: string | null, beside = true) => {
    host.style.inlineSize = `${width}px`;
    flushSync(() =>
      root.render(
        <>
          <ThreadHeader thread={row} onBack={() => {}} />
          <div className="scroller">
            <div className="turn-row">
              <Turn {...{ turn, day, beside }} status={null} root={null} partial={false} />
            </div>
          </div>
        </>,
      ),
    );
    const box = (selector: string) => {
      const found = host.querySelector(selector);
      if (found === null) throw new Error(`No ${selector}`);
      return found.getBoundingClientRect();
    };
    const words = day === null ? null : box(".turn-margin p");
    return { words, turn: box(".turn"), prompt: box(".prompt"), below: box(".fold").top, box };
  };

  for (const [width, end] of [
    [1120, 1096],
    [1176, 1152],
    [1656, 1372],
  ] as const) {
    const { words, turn: column, prompt, below, box } = at(width, "Dec 23");
    expect(words?.left).toBe(column.right + 56);
    expect(words?.right).toBe(end);
    // On the first line of the request, and in the row, which cuts what leaves it.
    expect(Math.abs((words?.top ?? 0) - prompt.top)).toBeLessThanOrEqual(4);
    expect(box(".turn-row").right).toBeGreaterThanOrEqual(end);
    expect(box(".tile-runs").left).toBe(words?.left);
    expect(box(".tile-line").right).toBe(end);
    expect(at(width, null).below).toBe(below);
  }
  for (const [width, beside] of [
    [1119, true],
    [390, true],
    [1656, false],
  ] as const) {
    const { words, prompt, below } = at(width, "Dec 23", beside);
    expect(words?.left).toBe(prompt.left);
    expect(words?.top).toBeGreaterThanOrEqual(prompt.bottom);
    expect(words?.bottom).toBeLessThanOrEqual(below);
  }
});

it("scrolls a wide block of code and a wide table inside themselves", () => {
  const wide = "wide_".repeat(80);
  flushSync(() =>
    root.render(
      <div className="answer" style={{ inlineSize: 600 }}>
        <Markdown text={`\`\`\`ts\n${wide}\n\`\`\`\n\n| a |\n| - |\n| ${wide} |\n\n${wide}`} />
      </div>,
    ),
  );
  expect(host.scrollWidth).toBe(host.clientWidth);
  const scrollers = host.querySelectorAll<HTMLElement>("[role='group']");
  expect(scrollers).toHaveLength(2);
  for (const scroller of scrollers) {
    expect(scroller.clientWidth).toBe(600);
    expect(scroller.scrollWidth).toBeGreaterThan(1000);
    scroller.focus();
    expect(document.activeElement).toBe(scroller);
  }
});
