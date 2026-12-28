// The panel beside a thread, in Chromium and WebKit: that no line of the thread
// moves when it opens or closes, that it lies over no question, and that the
// focus goes into it where it covers the thread, and back where it came from.

import "#test/browser-styles";
import "@fontsource-variable/hanken-grotesk/index.css";
import "@fontsource/ibm-plex-mono/400.css";
import "#styles/shell.css";
import "#styles/rail.css";
import "#styles/spine.css";
import { createStore, Provider } from "jotai";
import { useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { loadPanel } from "#components/panel/PanelPart";
import { ThreadTile } from "#components/thread/ThreadTile";
import { usePanel } from "#hooks/usePanel";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import type { ChangedFile } from "#lib/thread/changes";
import { type ThreadRow, threadsOf } from "#lib/thread/threads";
import { frameAtom } from "#store/places";
import { useThreadFacts } from "#store/thread-facts";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  loadEarlier: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
const PATCH = `@@ -1,60 +1,60 @@\n${Array.from({ length: 60 }, (_, i) => ` line ${i}\n`).join("")}`;
const file = (path: string): ChangedFile => ({
  path,
  previousPath: null,
  status: "modified",
  insertions: 15,
  deletions: 6,
  binary: false,
  untracked: false,
  withheld: null,
});
const FILES = [file("harmonics/fit.py"), file("harmonics/nodal.py"), file("tests/test_fit.py")];
vi.mock(import("#lib/thread/changes"), async (original) => ({
  ...(await original()),
  workerChanges: async () => ({
    baseCommit: "0",
    headCommit: "1",
    files: FILES,
    notCompared: [],
    truncated: false,
    whyTruncated: null,
  }),
  workerFileDiff: async () => ({ patch: PATCH, truncated: false }),
}));

const { id } = THREADS.harmonics;
const asking = THREADS.backfill.id;
const rows = threadsOf({
  recording,
  workers: new Map(
    [id, asking].map((one) => [
      one,
      { id: one, state: "running", startedAt: "2026-12-24T12:00:00Z" },
    ]),
  ),
  listed: true,
  sessions: new Map(),
  sessionsListed: false,
  facts: new Map(),
  begun: new Map(),
  queued: new Map(),
  running: new Map(),
  streamedAt: new Map(),
  answered: new Map(),
  openInChats: new Set(),
  now: NOW,
});

let host: HTMLElement;
let root: Root;
function Open({ thread }: { readonly thread: ThreadRow }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [panel, onPanel] = usePanel(frameRef);
  return (
    <div ref={frameRef} data-frame="threads" data-depth="thread" className="shell">
      <ThreadTile
        {...{ thread, rows, panel, onPanel }}
        onGo={() => {}}
        onBack={() => {}}
        onWorkers={() => {}}
        onAct={() => {}}
        onGoOn={() => {}}
      />
    </div>
  );
}
const frames = async (count: number, each: () => void = () => {}) => {
  for (let frame = 0; frame < count; frame++) {
    await new Promise(requestAnimationFrame);
    each();
  }
};
const tile = () => page.getByRole("main").element() as HTMLElement;
const log = () => page.getByRole("log").element() as HTMLElement;
const find = (selector: string): HTMLElement => {
  const found = tile().querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`Nothing is ${selector}`);
  return found;
};
const panelIsOpen = (): boolean => tile().querySelector(".panel") !== null;
/** Whether a press on the middle of `element` hits it. */
const isFree = (element: Element): boolean => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  const over = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
  return over !== null && element.contains(over);
};

let store: ReturnType<typeof createStore>;
/** Draws the thread `of` in the tile that is there; `more` is what it is besides. */
const redraw = (of: string, more: Partial<ThreadRow> = {}): void => {
  const row = rows.get(of);
  if (row === undefined) throw new Error("No row");
  flushSync(() =>
    root.render(
      <Provider key={drawn} store={store}>
        <Open thread={{ ...row, ...more }} />
      </Provider>,
    ),
  );
};
let drawn = 0;
/** Draws it as if it had just been opened. */
const open = async (of: string): Promise<void> => {
  drawn += 1;
  store = createStore();
  store.set(frameAtom, (was) => ({ ...was, panel: { open: false, tab: "why" } }));
  redraw(of);
  await document.fonts.ready;
  await frames(4);
};

beforeAll(loadPanel);
beforeEach(async () => {
  localStorage.clear();
  await page.viewport(1440, 900);
  document.documentElement.setAttribute("data-shell", "");
  feed.state = {
    status: "ready",
    error: null,
    recording,
    earlier: null,
    loadingEarlier: false,
    earlierError: null,
  };
  useThreadFacts.setState({ status: "ready", facts: new Map() });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await open(id);
});
afterEach(() => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-shell");
});

/** Where every line of the thread begins, by what it is. */
const lines = (): ReadonlyMap<string, number> =>
  new Map(
    [...log().querySelectorAll(".at, .prompt, .fold, .step-line, .says, .md, .ending, .now")].map(
      (line, index) => [`${index} ${line.className}`, line.getBoundingClientRect().top],
    ),
  );

it.each([
  [1800, "backfill"],
  [1440, "backfill"],
  [1440, "harmonics"],
  [1180, "harmonics"],
  [1100, "backfill"],
  [800, "harmonics"],
] as const)(
  "moves no line of the thread when it opens and closes, at %i px in %s",
  async (width, name) => {
    await page.viewport(width, 900);
    await open(THREADS[name].id);
    const before = lines();
    expect(before.size).toBeGreaterThan(4);
    const columns = find(".prompt").getBoundingClientRect();
    for (const press of ["Panel", "Close The Panel"]) {
      await page.getByRole("button", { name: press, exact: true }).click();
      await frames(8, () => {
        for (const [line, top] of lines()) {
          expect(Math.abs(top - (before.get(line) ?? 0)), line).toBeLessThan(0.1);
        }
      });
      const { left, width: wide } = find(".prompt").getBoundingClientRect();
      expect([left, wide]).toEqual([columns.left, columns.width]);
    }
  },
);

/** What stands in the margin takes room under the request while the panel is open. */
const takeRoom = (): void => {
  const style = document.createElement("style");
  style.textContent = '.turn-margin[data-beside="false"] { position: static !important }';
  host.append(style);
};

/** Two turns, of yesterday and of today: the day of the second one stands in its margin. */
const readTwoDays = (said: string): void => {
  const of = (turnId: string, ...rows: readonly (readonly [string, object])[]) =>
    rows.map(([type, payload]) => [type, { workerId: id, turnId, ...payload }] as const);
  const say = (text: string) =>
    ["agent_block", { blockIndex: 0, kind: "text", content: { type: "text", text } }] as const;
  const call = { toolUseId: "c", name: "Bash", input: { command: "make" } };
  const settled = ["agent_turn_settled", { status: "ok", durationMs: 1000 }] as const;
  const first = of(
    "a",
    ["agent_tool_call", call],
    ["agent_tool_result", { toolUseId: "c", isError: false, content: "ok" }],
    say(said),
    settled,
  );
  const events = [...first, ...of("b", say("Done."), settled)].map(([type, payload], index) => ({
    seq: index + 1,
    ts: index < first.length ? NOW - 86_400_000 : NOW - 1000,
    type,
    payload,
  }));
  feed.state = feed.state && { ...feed.state, recording: foldLog(events, NOW) };
};

// C2 of the design: the reader asks why about a line, and the line is still there.
it("does not move the row that is asked about when Why opens and closes", async () => {
  readTwoDays("The gauge reads six minutes early.");
  await page.viewport(1440, 420);
  await open(id);
  takeRoom();
  find("button.fold").click();
  await frames(20);
  const step = find(".step .step-line");
  const view = log().getBoundingClientRect();
  log().scrollTop += step.getBoundingClientRect().top - view.top - 20;
  await frames(4);
  step.focus({ preventScroll: true });
  const { top } = step.getBoundingClientRect();
  const stands = () =>
    expect(Math.abs(step.getBoundingClientRect().top - top)).toBeLessThanOrEqual(1.5);
  await userEvent.keyboard("w");
  await frames(20, stands);
  expect(panelIsOpen()).toBe(true);
  // The day under the second request, which is in sight, has pushed it away.
  const day = [...tile().querySelectorAll(".turn-margin")].at(-1)?.getBoundingClientRect();
  expect(day?.height).toBeGreaterThan(0);
  expect(day?.top).toBeLessThan(view.bottom);
  await page.getByRole("button", { name: "Close The Panel" }).click();
  await frames(20, stands);
});

it("does not move the words that are read in the middle of a long answer", async () => {
  readTwoDays("The gauge reads six minutes early. ".repeat(60));
  await page.viewport(1440, 500);
  await open(id);
  takeRoom();
  const answer = find(".answer > .md");
  const view = log().getBoundingClientRect();
  // Its first line has left, and the next turn is in sight.
  log().scrollTop += answer.getBoundingClientRect().bottom - view.bottom + 150;
  await frames(4);
  const { top } = answer.getBoundingClientRect();
  expect(top).toBeLessThan(view.top);
  for (const name of ["Panel", "Close The Panel"]) {
    await page.getByRole("button", { name, exact: true }).click();
    await frames(20, () => {
      expect(Math.abs(answer.getBoundingClientRect().top - top)).toBeLessThanOrEqual(1.5);
    });
  }
});

it.each([
  [1440, 900],
  [1016, 700],
  [1015, 700],
  [800, 500],
  [760, 600],
  [759, 600],
  [390, 844],
  [320, 568],
])(
  "keeps an open question free of the panel, and the way out of it, at %i x %i",
  async (width, height) => {
    await page.viewport(width, height);
    await open(asking);
    await page.getByRole("button", { name: "Panel", exact: true }).click();
    await frames(4);
    for (const answer of tile().querySelectorAll("[data-ask] [data-answer]")) {
      expect(isFree(answer), answer.textContent ?? "").toBe(true);
    }
    const panel = find(".panel").getBoundingClientRect();
    const ask = find("[data-ask]").getBoundingClientRect();
    expect(panel.bottom <= ask.top || panel.left >= ask.right).toBe(true);
    expect(panel.top).toBe(tile().getBoundingClientRect().top);
    const out = page.getByRole("button", { name: /^(Close The Panel|Back To The Thread)$/ });
    expect(isFree(out.element())).toBe(true);
    // It is said, though the panel hides the rest of a phone's tile.
    expect(getComputedStyle(find('[role="status"]')).visibility).toBe("visible");
  },
);

it("leaves the way back to the threads over the spine, on a phone", async () => {
  await page.viewport(390, 844);
  await frames(4);
  const over = document.elementFromPoint(6, 24);
  expect(over?.closest("button")).toHaveAccessibleName("Back To Threads");
});

const tab = page.getByRole("tab", { selected: true });

/** Whether a control has a ground of its own, which none of the words at rest in a head has. */
/** The button of the panel: the last of the head, after the counts and the ship. */
const PANEL = ".tile-head > .button:last-child";
const isFilled = (part: Element): boolean => {
  const { backgroundColor } = getComputedStyle(part);
  return !/^(transparent|rgba\(0, 0, 0, 0\)|.*\/ 0\))$/.test(backgroundColor);
};

it("fills the selected tab and nothing else at the head of a thread", async () => {
  await page.viewport(1440, 900);
  const button = find(PANEL);
  await userEvent.unhover(button);
  const { color: closed } = getComputedStyle(button);
  expect(isFilled(button)).toBe(false);
  flushSync(() => button.click());
  await expect.element(tab).toBeInTheDocument();
  await frames(20);
  expect(button).toHaveAttribute("aria-expanded", "true");
  expect(isFilled(button)).toBe(false);
  expect(getComputedStyle(button).color).not.toBe(closed);
  expect([...document.querySelectorAll('[role="tab"]')].filter(isFilled)).toEqual([tab.element()]);
  // Nor are the counts, which open one tab of it.
  const counts = find(".tile-counts");
  flushSync(() => counts.click());
  await userEvent.unhover(counts);
  await frames(20);
  expect(counts).toHaveAttribute("aria-expanded", "true");
  expect(isFilled(counts)).toBe(false);
});

it.each([390, 1440])("keeps the ring of an entry clear of its words, at %i px", async (width) => {
  await page.viewport(width, 844);
  find("button.fold").click();
  await frames(20);
  find(".step .step-line").click();
  await frames(3);
  if (!panelIsOpen()) flushSync(() => find(PANEL).click());
  await expect.element(tab).toBeInTheDocument();
  const [entry] = document.querySelectorAll(".panel button.chain");
  if (entry === undefined) throw new Error("Why has no entry");
  const ring = entry.getBoundingClientRect();
  const words = entry.querySelector(".chain-head")?.getBoundingClientRect() ?? new DOMRect();
  expect(ring.right - words.right).toBeGreaterThanOrEqual(8);
  expect(ring.left).toBeGreaterThanOrEqual(find(".panel-body").getBoundingClientRect().left);
});

it("takes the focus on a phone, whose thread it covers, and gives it back to the row", async () => {
  await page.viewport(390, 844);
  find("button.fold").click();
  await frames(20);
  const step = find(".step .step-line");
  step.focus();
  await userEvent.keyboard("w");
  await expect.element(tab).toHaveFocus();
  await expect.element(tab).toHaveTextContent("Why");
  await userEvent.keyboard("{ArrowDown}");
  await page.getByRole("button", { name: "Back To The Thread" }).click();
  expect(panelIsOpen()).toBe(false);
  expect(document.activeElement).toBe(step);
});

it("takes the focus of a button that it lies over, and gives it back", async () => {
  await page.viewport(1000, 900);
  await expect.element(page.getByRole("button", { name: /^Changes: 3 Files/ })).toBeVisible();
  for (const selector of [".tile-counts", PANEL]) {
    const button = find(selector);
    button.focus();
    flushSync(() => button.click());
    await expect.element(tab).toHaveFocus();
    expect(isFree(button)).toBe(false);
    await page.getByRole("button", { name: "Close The Panel" }).click();
    expect(document.activeElement).toBe(button);
  }
});

it("takes no focus from a question, and none beside a thread that is in sight", async () => {
  await page.viewport(390, 844);
  await open(asking);
  const command = find("[data-ask] .exact");
  expect(document.activeElement).toBe(command);
  flushSync(() => find(PANEL).click());
  expect(panelIsOpen()).toBe(true);
  expect(document.activeElement).toBe(command);
  await page.viewport(1440, 900);
  await open(id);
  const box = find("textarea");
  box.focus();
  flushSync(() => find(PANEL).click());
  expect(panelIsOpen()).toBe(true);
  expect(document.activeElement).toBe(box);
});

it("goes with a phone's question that is over, whose dock it covers then", async () => {
  await page.viewport(390, 844);
  await open(asking);
  await page.getByRole("button", { name: "Panel", exact: true }).click();
  await expect.element(tab).toHaveFocus();
  const box = find(".composer textarea");
  box.focus();
  const over = rows.get(id)?.status;
  if (over === undefined) throw new Error("No row");
  redraw(asking, { status: over });
  await expect.element(tab).toHaveFocus();
  expect(getComputedStyle(box).visibility).toBe("hidden");
});

/** The threads of a family in the little room that a question leaves on a phone. */
const familyOverQuestion = async (): Promise<HTMLElement> => {
  await page.viewport(390, 844);
  await open(asking);
  await page.getByRole("button", { name: "Panel", exact: true }).click();
  await page.getByRole("tab", { name: "Family" }).click();
  const body = find('.panel-body[data-tab="family"]');
  expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
  return body;
};

it("stays where it is read over a question while something in the thread changes", async () => {
  const body = await familyOverQuestion();
  body.scrollTop = 40;
  await frames(3);
  tile().setAttribute("data-changed", "");
  find(".panel").style.color = "canvastext";
  await frames(3);
  expect(body.scrollTop).toBe(40);
});

it("tells another event from its beginning, wherever the one before was read", async () => {
  await page.viewport(1440, 240);
  find("button.fold").click();
  await frames(20);
  const steps = tile().querySelectorAll<HTMLElement>(".step .step-line");
  flushSync(() => steps[0]?.click());
  flushSync(() => find(PANEL).click());
  await expect.element(tab).toBeInTheDocument();
  const body = find('.panel-body[data-tab="why"]');
  body.scrollTop = 40;
  expect(body.scrollTop).toBeGreaterThan(0);
  flushSync(() => steps[1]?.click());
  expect(body.scrollTop).toBe(0);
});

it("fades what goes on below its edge, until its end is reached", async () => {
  const body = await familyOverQuestion();
  const faded = () => Number.parseFloat(getComputedStyle(body).getPropertyValue("--rail-more"));
  await expect.poll(faded).toBe(16);
  expect(getComputedStyle(body).maskImage).toContain("linear-gradient");
  body.scrollTop = body.scrollHeight;
  await expect.poll(faded).toBe(0);
  // The ring of the focus would fade too.
  body.focus();
  if (body.matches(":focus-visible")) expect(getComputedStyle(body).maskImage).toBe("none");
});

const press = (name: string) => page.getByRole("button", { name, exact: true }).click();
const choose = (name: string) => page.getByRole("tab", { name, exact: true }).click();
/** Opens the panel on what the thread changed. */
const openChanges = async (): Promise<void> => {
  await press("Panel");
  await choose("Changes");
  await expect.element(page.getByText("Whole Thread")).toBeVisible();
};
const box = (selector: string): DOMRect => find(selector).getBoundingClientRect();
/** The row of the first file, which opens and closes it. */
const ROW = 'button.changed[aria-label^="fit.py"]';

it("lies wider over the thread, stays so in another tab, and moves no line of it", async () => {
  await openChanges();
  const before = lines();
  const narrow = box(".panel");
  expect(narrow.width).toBe(480);
  await press("Wider");
  expect(document.activeElement).toBe(find(".panel-wide"));
  expect([box(".panel").width, box(".panel").right]).toEqual([960, narrow.right]);
  expect(getComputedStyle(find(".panel")).boxShadow).not.toBe("none");
  await choose("Why");
  expect(box(".panel").width).toBe(960);
  // It opens again as it was closed.
  await press("Close The Panel");
  await press("Panel");
  expect(box(".panel").width).toBe(960);
  await press("Narrower");
  expect(box(".panel")).toEqual(narrow);
  expect(lines()).toEqual(before);
});

it("lies over no question while it is wide", async () => {
  await open(asking);
  await press("Panel");
  await press("Wider");
  await frames(2);
  expect(box(".panel").bottom).toBeLessThanOrEqual(box(".dock").top + 1);
});

it.each([1015, 760])("has room for lines of code at %i px, where it lies over", async (at) => {
  await page.viewport(at, 844);
  await press("Panel");
  expect(box(".panel").width).toBe(480);
});

it.each([1000, 390])(
  "has no way to be wider at %i px, where it lies over the thread",
  async (at) => {
    await page.viewport(at, 844);
    await press("Panel");
    expect(find(".panel-wide").checkVisibility()).toBe(false);
  },
);

it("keeps the head of an open file over its lines, and brings its row back when it closes", async () => {
  await openChanges();
  find(ROW).click();
  await expect
    .element(page.getByRole("region", { name: "Changes Of harmonics/fit.py" }))
    .toBeVisible();
  const body = find(".panel-body:has(.changed-list)");
  const top = body.getBoundingClientRect().top;
  body.scrollTop = 600;
  await frames(2);
  expect(Math.abs(box(ROW).top - top)).toBeLessThanOrEqual(1);
  expect(isFree(find(ROW))).toBe(true);
  // The ground of the lines, and that of the head over them, reach both edges.
  const panel = box(".panel");
  for (const selector of [ROW, ".file-diff"]) {
    expect(box(selector).left).toBeCloseTo(panel.left, 0);
    expect(box(selector).right).toBeCloseTo(panel.left + body.clientWidth, 0);
  }
  find(ROW).focus();
  await userEvent.keyboard("{Enter}");
  await frames(2);
  expect(document.activeElement).toBe(find(ROW));
  expect(isFree(find(ROW))).toBe(true);
});

it("has rows of 44 px for a finger", async () => {
  await page.viewport(390, 844);
  await openChanges();
  find(ROW).click();
  await expect.element(page.getByRole("button", { name: /^Edited 2 Times/ })).toBeVisible();
  await choose("Files");
  await page.getByRole("button", { name: /^fit\.py In harmonics/ }).click();
  await frames(2);
  const drawn = [...tile().querySelectorAll(".changed, .changed-edits > button, .touched-way")];
  const seen = drawn.filter((one) => one.checkVisibility());
  expect(seen.length).toBeGreaterThan(5);
  for (const one of seen) expect(one.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await choose("Changes");
  expect(box(ROW).height).toBe(44);
  expect(box(".file-diff ~ .changed-edits, .changed-edits > button").height).toBe(44);
});

it("cuts the front of a long folder first, and leaves the name and the counts", async () => {
  await openChanges();
  const long = `${"packages/".repeat(12)}tides/fit.py`;
  FILES.push(file(long));
  await choose("Why");
  await open(id);
  await openChanges();
  FILES.pop();
  const row = find(".changed-list > :last-child > button");
  const [front, folder, name] = row.querySelectorAll<HTMLElement>(".changed-path > *");
  if (!(front && folder && name)) throw new Error("No path");
  expect(front.scrollWidth).toBeGreaterThan(front.clientWidth);
  // A hair too little room already draws the dots over the last letter.
  for (const one of [folder, name]) {
    const words = document.createRange();
    words.selectNodeContents(one);
    const room = one.getBoundingClientRect().width;
    expect(words.getBoundingClientRect().width).toBeLessThanOrEqual(room + 0.001);
  }
  expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
});

it("cuts the folder before the name, and never a part to nothing", async () => {
  await openChanges();
  for (const path of ["harmonics/nodal_factors.py", "docs/figures/gull-point.png"]) {
    FILES.push(file(path));
    await choose("Why");
    await open(id);
    await openChanges();
    FILES.pop();
    const way = find(".changed-list > :last-child .changed-path");
    const parts = [...way.querySelectorAll<HTMLElement>(":scope > *")];
    const name = parts.at(-1);
    if (!name) throw new Error("No name");
    const whole = parts.map((part) => part.scrollWidth);
    way.style.flex = "none";
    // Room for the name and four letters more.
    way.style.width = `${name.scrollWidth + 30}px`;
    await frames(1);
    const words = document.createRange();
    words.selectNodeContents(name);
    expect(words.getBoundingClientRect().width).toBeLessThanOrEqual(
      name.getBoundingClientRect().width + 0.001,
    );
    // A letter and the dots.
    for (const [at, part] of parts.entries())
      if (whole[at] !== 0) expect(part.clientWidth).toBeGreaterThanOrEqual(14);
  }
});

it("shows at which edge its row of tabs goes on, and turns with the wheel", async () => {
  await press("Panel");
  const list = find('.panel [role="tablist"]');
  const fades = () =>
    ["--tabs-past", "--rail-more"].map((one) => getComputedStyle(list).getPropertyValue(one));
  await frames(2);
  expect(fades()).toEqual(["0px", "0px"]);
  list.style.width = "120px";
  await frames(2);
  expect(fades()).toEqual(["0px", "16px"]);
  list.dispatchEvent(new WheelEvent("wheel", { deltaY: 60, bubbles: true }));
  await frames(2);
  expect(list.scrollLeft).toBe(60);
  expect(fades()).toEqual(["16px", "16px"]);
  list.scrollLeft = list.scrollWidth;
  await frames(2);
  expect(fades()).toEqual(["16px", "0px"]);
});

it("scrolls the row of tabs where it is too narrow for them, and cuts no ring of the focus", async () => {
  await press("Panel");
  const list = find('.panel [role="tablist"]');
  list.style.width = "120px";
  await choose("Family");
  await frames(2);
  const [row, tab] = [list, find('[role="tab"][aria-selected="true"]')].map((one) =>
    one.getBoundingClientRect(),
  );
  if (!(row && tab)) throw new Error("No tab");
  expect(tab.right).toBeLessThanOrEqual(row.right - 2);
  expect(tab.top).toBeGreaterThanOrEqual(row.top + 3);
  expect(isFree(find(".panel-close"))).toBe(true);
});

it.each([1440, 390])("leads from an open file of Files to its lines, at %i px", async (at) => {
  await page.viewport(at, 844);
  await press("Panel");
  await choose("Files");
  const row = page.getByRole("button", { name: /^nodal\.py In harmonics, Edited Once/ });
  await row.click();
  await frames(2);
  const way = page.getByRole("button", { name: "Changes Of harmonics/nodal.py" });
  expect(isFree(way.element())).toBe(true);
  // The words of the row end before it.
  const words = row.element().querySelector(".changed-word")?.getBoundingClientRect();
  expect(words?.right).toBeLessThanOrEqual(way.element().getBoundingClientRect().left);
  await way.click();
  const lines = page.getByRole("region", { name: "Changes Of harmonics/nodal.py" });
  await expect.element(lines).toBeVisible();
  const [tab] = tile().querySelectorAll('[role="tab"][aria-selected="true"]');
  expect(tab?.textContent).toBe("Changes");
  expect(document.activeElement).toBe(tab);
});

it.each([1440, 390])("keeps the end of a long command in its row, at %i px", async (at) => {
  await page.viewport(at, 844);
  await press("Panel");
  await choose("Commands");
  await expect.element(page.getByText("Commands In This Thread")).toBeVisible();
  let cut = 0;
  for (const line of tile().querySelectorAll<HTMLElement>(".ran-line")) {
    const [head, tail] = line.children;
    if (!(head && tail)) throw new Error("No parts");
    if (head.scrollWidth > head.clientWidth) cut += 1;
    const end = tail.getBoundingClientRect().right;
    expect(end).toBeLessThanOrEqual(line.getBoundingClientRect().right + 0.5);
    const row = line.closest("button");
    expect(row?.scrollWidth).toBeLessThanOrEqual(row?.clientWidth ?? 0);
  }
  expect(cut).toBeGreaterThan(0);
});
