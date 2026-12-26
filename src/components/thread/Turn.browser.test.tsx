// What a fold does to the lines around it, in Chromium and WebKit: the
// transcript is `column-reverse`, so without help a fold grows upward and
// takes its own line away from under the pointer.

import "#test/browser-styles";
import "#styles/shell.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { Markdown } from "#components/thread/Markdown";
import { Turn } from "#components/thread/Turn";
import { turnsOf } from "#lib/thread/turns";
import { THREADS, threadRecording } from "#test/threads-fixture";

const turns = turnsOf(threadRecording(), THREADS.harmonics.id, null);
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

it("scrolls a wide block of code and a wide table inside themselves", () => {
  const wide = "wide_".repeat(80);
  flushSync(() =>
    root.render(
      <div className="answer" style={{ inlineSize: 600 }}>
        <Markdown text={`\`\`\`\n${wide}\n\`\`\`\n\n| a |\n| - |\n| ${wide} |\n\n${wide}`} />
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
