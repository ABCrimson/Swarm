// The way back to the end of a transcript, in Chromium and WebKit with the
// shell's own styles: when it is there, that it lies on nothing that is read
// or pressed, and what a sent message does to a reader who is elsewhere.

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/spine.css";
import { createStore, Provider } from "jotai";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ThreadTile } from "#components/thread/ThreadTile";
import type { PermissionRequest } from "#lib/recorder/recording";
import { agentSendTurn } from "#lib/tauri";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { useAgentSessionStore } from "#store/agent-sessions";
import { useCompose } from "#store/compose";
import { THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({ state: { recording } }),
}));
vi.mock(import("#lib/tauri"), { spy: true });

const thread: ThreadRow = {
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
  inHome: false,
  baseCommit: null,
  provider: "codex",
  model: null,
  tier: null,
  open: true,
  lastSeq: 1,
  lastAt: 0,
  facts: NO_FACTS,
};
const found = recording.requests.get(494_568);
if (found === undefined) throw new Error("The fixture has no request");
const request: PermissionRequest = { ...found, expires: null };
const asks: ThreadRow = {
  ...thread,
  id: request.worker,
  provider: "claude_code",
  family: "needs_you",
  status: { kind: "needs_you", since: request.at, request, deadline: null },
};

let host: HTMLElement;
let root: Root;

async function draw(row: ThreadRow, width: number, height: number): Promise<void> {
  await page.viewport(width, height);
  flushSync(() =>
    root.render(
      <Provider store={createStore()}>
        <div data-frame="threads" data-depth="thread" className="shell">
          <ThreadTile
            panel={{ open: false, tab: "why" }}
            onPanel={() => {}}
            onGo={() => {}}
            thread={row}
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
  // A row off the screen has a guessed height until it was near it once.
  await frames();
}
const frames = async (): Promise<void> => {
  for (let frame = 0; frame < 3; frame += 1) await new Promise(requestAnimationFrame);
};
const log = (): Element => page.getByRole("log").element();
const away = page.getByRole("button", { name: "To The Latest" });
const leaveEnd = (by = 400): void => {
  log().scrollTop = -by;
};

beforeEach(async () => {
  localStorage.clear();
  useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
  document.documentElement.setAttribute("data-theme", "dark");
  vi.mocked(agentSendTurn).mockReset().mockResolvedValue({ requestId: "r", seq: 1 });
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

const crosses = (a: DOMRect, b: DOMRect): boolean =>
  a.left < b.right - 0.5 &&
  b.left < a.right - 0.5 &&
  a.top < b.bottom - 0.5 &&
  b.top < a.bottom - 0.5;

it.each([
  [320, 700],
  [390, 844],
  [640, 800],
  [721, 800],
  [722, 800],
  [1024, 768],
  [1440, 900],
  [1920, 1080],
])("stands clear of every word and control, at %i x %i", async (width, height) => {
  for (const row of [thread, { ...thread, open: false }, asks]) {
    await draw(row, width, height);
    await expect.element(page.getByRole("log")).toBeVisible();
    expect(away.query()).toBeNull();
    // On a large screen a question leaves nothing of a short thread out of sight.
    if (log().scrollHeight - log().clientHeight < 80) continue;
    leaveEnd();
    await expect.element(away).toBeVisible();
    const button = away.element();
    const box = button.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(width);
    expect(box.bottom).toBeLessThanOrEqual(height);
    expect(box.width).toBeGreaterThanOrEqual(width < 760 ? 44 : 28);
    const { left, right, top, bottom } = box;
    expect(button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))).toBe(
      true,
    );
    // Under the button that sends, which a box at rest beside a question does not draw.
    const send = host.querySelector(".send")?.getBoundingClientRect();
    if (send?.width) expect((left + right) / 2).toBeCloseTo((send.left + send.right) / 2, 0);
    // Words are lines of text, not the boxes that hold them.
    const words = document.createRange();
    const texts = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) {
      const text = texts.currentNode;
      if (text.parentElement?.closest(".sr-only, .scroller, .exact")) continue;
      words.selectNodeContents(text);
      for (const line of words.getClientRects()) {
        expect(crosses(box, line), `over "${text.textContent}"`).toBe(false);
      }
    }
    // A turn is seen as far as the transcript's own edge.
    const edge = log().getBoundingClientRect().bottom;
    for (const other of host.querySelectorAll(".ask, .composer, .unsent, .scroller .turn")) {
      const { left, top, width, height } = other.getBoundingClientRect();
      const seen = other.matches(".turn") ? Math.min(height, edge - top) : height;
      if (seen <= 0) continue;
      expect(crosses(box, new DOMRect(left, top, width, seen)), other.className).toBe(false);
    }
    log().scrollTop = 0;
    await expect.poll(() => away.query()).toBeNull();
  }
});

it.each([
  [390, 660],
  [390, 500],
  [640, 480],
  [721, 660],
  [1024, 560],
  [1440, 690],
])(
  "lies on neither the question nor the last line where the cost has no row, at %i x %i",
  async (width, height) => {
    await draw(asks, width, height);
    leaveEnd(90);
    await expect.element(away).toBeVisible();
    const box = away.element().getBoundingClientRect();
    const card = host.querySelector(".ask")?.getBoundingClientRect();
    const last = [...host.querySelectorAll(".turn > *")].at(-1)?.getBoundingClientRect();
    if (!card || !last) throw new Error("No question");
    expect(crosses(box, card)).toBe(false);
    expect(crosses(box, last)).toBe(false);
  },
);

it("goes to the end and gives the focus to the tile, and is not there for a few lines", async () => {
  await draw(thread, 1440, 900);
  leaveEnd(60);
  await frames();
  expect(away.query()).toBeNull();
  leaveEnd();
  await expect.element(away).toBeVisible();
  away.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => away.query()).toBeNull();
  expect(Math.abs(log().scrollTop)).toBeLessThan(1);
  expect(document.activeElement).toBe(page.getByRole("textbox", { name: "Message" }).element());
});

it("brings the turn of a message into sight when it is sent", async () => {
  const { transcripts } = useAgentSessionStore.getState();
  await draw(thread, 1440, 900);
  leaveEnd(300);
  await expect.element(away).toBeVisible();
  await userEvent.fill(page.getByRole("textbox", { name: "Message" }), "And The Moon?");
  expect(log().scrollTop).toBeLessThan(-200);
  await userEvent.keyboard("{Enter}");
  const asked = page.getByRole("heading", { level: 2, name: "And The Moon?" });
  await expect.element(asked).toBeInViewport();
  await expect.poll(() => away.query()).toBeNull();
  expect(Math.abs(log().scrollTop)).toBeLessThan(1);
  useAgentSessionStore.setState({ transcripts });
});
