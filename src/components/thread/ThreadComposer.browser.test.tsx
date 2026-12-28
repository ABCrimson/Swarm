// The message box in Chromium and WebKit, with the shell's own styles: how
// high it stands beside a question, and where a press beside its text goes.

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/spine.css";
import "#styles/rail.css";
import { createStore, Provider } from "jotai";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ThreadTile } from "#components/thread/ThreadTile";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { useCompose } from "#store/compose";
import { threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({ state: { recording } }),
}));

const found = recording.requests.get(494_568);
if (found === undefined) throw new Error("The fixture has no request");
/** Without its deadline: the fixture's day is not today. */
const request = { ...found, expires: null };
const asks: ThreadRow = {
  id: request.worker,
  title: "Backfill",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "needs_you", since: request.at, request, deadline: null },
  unheard: false,
  family: "needs_you",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: "/home/dev/w",
  branch: null,
  inHome: false,
  baseCommit: null,
  provider: "claude_code",
  model: null,
  tier: null,
  open: true,
  lastSeq: request.seq,
  lastAt: request.at,
  facts: NO_FACTS,
};

let host: HTMLElement;
let root: Root;

/** Draws the thread with nothing typed yet. */
async function draw(thread: ThreadRow, width: number, height: number): Promise<void> {
  await page.viewport(width, height);
  localStorage.clear();
  useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
  flushSync(() =>
    root.render(
      <Provider store={createStore()}>
        <div data-frame="threads" data-depth="thread" className="shell">
          <ThreadTile
            panel={{ open: false, tab: "why" }}
            onPanel={() => {}}
            onGo={() => {}}
            thread={thread}
            rows={new Map()}
            onBack={() => {}}
            onAct={() => {}}
            onGoOn={() => {}}
            onWorkers={() => {}}
          />
        </div>
      </Provider>,
    ),
  );
}

beforeEach(async () => {
  document.documentElement.setAttribute("data-theme", "dark");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  window.focus();
  await document.fonts.ready;
});
afterEach(async () => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-theme");
  await page.viewport(1280, 800);
});

const text = page.getByRole("textbox", { name: "Message" });
const composer = (): HTMLElement => {
  const box = text.element().parentElement;
  if (box === null) throw new Error("No box");
  return box;
};
const height = (): number => composer().getBoundingClientRect().height;
const focus = (element: Element): void => {
  if (element instanceof HTMLElement) element.focus();
};

it("rests at one line beside a question on a phone, and grows for whoever writes", async () => {
  await draw(asks, 390, 844);
  await expect.poll(height).toBe(48);
  focus(text.element());
  await expect.poll(height).toBe(80);
  // To the question and between its parts: what is about to be pressed must not move.
  focus(page.getByRole("button", { name: "Allow Once" }).element());
  focus(page.getByRole("region", { name: /^The Exact Command/ }).element());
  await new Promise(requestAnimationFrame);
  expect(height()).toBe(80);
  focus(page.getByRole("log").element());
  await expect.poll(height).toBe(48);
  // The question alone does not make it grow.
  focus(page.getByRole("button", { name: "Allow Once" }).element());
  await new Promise(requestAnimationFrame);
  expect(height()).toBe(48);
  // What is typed has its button.
  await userEvent.fill(text, "Draft");
  focus(page.getByRole("log").element());
  await new Promise(requestAnimationFrame);
  expect(height()).toBe(80);
});

it("has its buttons at once in a wider window, and without a question", async () => {
  await draw(asks, 1000, 800);
  await expect.poll(height).toBe(80);
  await draw({ ...asks, status: { kind: "idle", since: 0 } }, 390, 844);
  await expect.poll(height).toBe(80);
});

it("grows by whole lines to two fifths of the window, and scrolls inside", async () => {
  await draw({ ...asks, status: { kind: "idle", since: 0 } }, 1000, 800);
  await userEvent.fill(text, "One\nTwo\nThree");
  await expect.poll(() => text.element().clientHeight).toBe(72);
  await userEvent.fill(text, "Line\n".repeat(60));
  await expect.poll(() => text.element().clientHeight).toBe(312);
  expect(text.element().scrollHeight).toBeGreaterThan(1000);
});

it.each([
  [320, 568],
  [390, 844],
  [760, 500],
  [1280, 800],
])(
  "keeps the box, the way on and every message in reach over a long queue, at %s x %s",
  async (width, high) => {
    await draw({ ...asks, status: { kind: "idle", since: 0 } }, width, high);
    const messages = Array.from({ length: 12 }, (_, at) => ({
      ...{ id: `${at}`, text: `${at} ${"w".repeat(400)}`, at, sending: at === 0, now: false },
    }));
    const queue = { messages, held: "failed", why: "The Queue Is Full", sender: "gone" } as const;
    flushSync(() => useCompose.setState({ queues: new Map([[asks.id, queue]]) }));
    const region = page.getByRole("region", { name: "Queued Messages" }).element();
    const list = region.querySelector("ol");
    const inside = (element: Element | null, frame: DOMRect): boolean => {
      const { top, bottom, left, right } = element?.getBoundingClientRect() ?? new DOMRect();
      return (
        top >= frame.top - 1 && bottom <= frame.bottom + 1 && left >= 0 && right <= frame.right
      );
    };
    const whole = new DOMRect(0, 0, width, high);
    for (const part of [composer(), region.querySelector(".queue-note"), list]) {
      expect(inside(part, whole)).toBe(true);
    }
    expect(document.documentElement.scrollWidth).toBe(width);
    const least = width < 760 ? 44 : 24;
    const buttons = [...region.querySelectorAll("button")];
    expect(buttons.map(({ textContent }) => textContent)).toHaveLength(2 + 11 * 3);
    for (const button of buttons) {
      button.focus();
      // WebKit scrolls to it with one of the next frames.
      await expect.poll(() => inside(button, list?.getBoundingClientRect() ?? whole)).toBe(true);
      const { height: tall, width: wide } = button.getBoundingClientRect();
      expect(Math.min(tall, wide)).toBeGreaterThanOrEqual(least);
    }
    // The text is cut after two lines, and its row is no higher.
    const words = region.querySelector(".queued-text")?.getBoundingClientRect().height;
    expect(words).toBe(40);
    // Changed, the field has all the width, and the box stays where it is.
    await page.getByRole("button", { name: "Edit" }).last().click();
    await expect.element(page.getByRole("textbox", { name: "Change The Message" })).toHaveFocus();
    expect(inside(composer(), whole)).toBe(true);
  },
);

it.each([390, 1280])("draws the whole ring of a focused send button, at %s", async (width) => {
  await draw({ ...asks, status: { kind: "idle", since: 0 }, family: "idle" }, width, 844);
  const send = page.getByRole("button", { name: "Send" }).element();
  if (!(send instanceof HTMLElement)) throw new Error("No button");
  send.focus({ focusVisible: true } as FocusOptions);
  const style = getComputedStyle(send);
  expect(style.outlineStyle).toBe("solid");
  const ring = Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth);
  const { left, right, top, bottom } = send.getBoundingClientRect();
  const clip = send.closest(".dock")?.getBoundingClientRect();
  if (clip === undefined) throw new Error("No dock");
  expect(right + ring).toBeLessThanOrEqual(clip.right);
  expect(bottom + ring).toBeLessThanOrEqual(clip.bottom);
  expect(left - ring).toBeGreaterThanOrEqual(clip.left);
  expect(top - ring).toBeGreaterThanOrEqual(clip.top);
});

it("draws no frame around the transcript when the thread ends after a key, and says where the focus is", async () => {
  const log = page.getByRole("log");
  for (const [width, height] of [
    [390, 844],
    [1440, 900],
  ] as const) {
    await draw({ ...asks, status: { kind: "idle", since: 0 }, family: "idle" }, width, height);
    focus(text.element());
    await userEvent.keyboard("a");
    await draw(
      { ...asks, open: false, status: { kind: "idle", since: 0 }, family: "idle" },
      width,
      height,
    );
    // The keys still scroll the transcript.
    await expect.element(log).toHaveFocus();
    expect(log.element().matches(":focus-visible")).toBe(true);
    const { outlineColor, outlineStyle, boxShadow } = getComputedStyle(log.element());
    // A forced palette draws no shadow, and paints every outline that there is.
    expect(outlineStyle).toBe("solid");
    expect(outlineColor).toMatch(/\/ 0\)$|^rgba\(0, 0, 0, 0\)$/);
    expect(boxShadow).toMatch(/ 2px 0px 0px 0px inset$/);
  }
});

it("takes the focus of a press beside its text", async () => {
  await draw({ ...asks, status: { kind: "idle", since: 0 } }, 1000, 800);
  focus(page.getByRole("log").element());
  await page.elementLocator(composer()).click({ position: { x: 4, y: 70 } });
  expect(document.activeElement).toBe(text.element());
});
